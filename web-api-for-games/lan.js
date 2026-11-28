// LAN mode: the Echo loads the picture straight from your PC inside your home network, without the
// detour through Cloudflare. The skill endpoint (/alexa) still goes through the tunnel, because Alexa
// calls it from Amazon's cloud.
//
// How it works: a hostname on your Cloudflare domain (e.g. lan.example.com) gets a DNS record that
// points to your PC's LAN IP. A Let's Encrypt certificate for it comes from "lego" via a Cloudflare
// DNS challenge, so the PC never has to be reachable from the internet. The server then also serves
// HTTPS on port 443, and the skill opens https://lan.example.com/ instead of the tunnel URL.
//
// One-time setup (PowerShell):
//   $env:CLOUDFLARE_DNS_API_TOKEN = "<token with Zone > DNS > Edit for your domain>"
//   node server.js --setup-lan lan.example.com --email you@example.com
//
// No npm dependencies. Needs Node >= 18 (fetch) and lego (https://github.com/go-acme/lego/releases).

const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const dns = require('dns');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const LAN_FILE = path.join(__dirname, 'lan.json');
const LEGO_DIR = path.join(__dirname, '.lego');

function token() { return process.env.CLOUDFLARE_DNS_API_TOKEN || process.env.CF_DNS_API_TOKEN || ''; }

// The LAN IP the PC uses towards the internet (skips VirtualBox, WSL and other virtual adapters).
// UDP "connect" sends no packet, it only picks the route.
function lanIp() {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.on('error', () => { s.close(); resolve(''); });
    s.connect(53, '1.1.1.1', () => { const a = s.address().address; s.close(); resolve(a); });
  });
}

async function cf(method, url, body) {
  const r = await fetch('https://api.cloudflare.com/client/v4' + url, {
    method, headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  if (!j.success) throw new Error(`Cloudflare API ${method} ${url}: ${JSON.stringify(j.errors)}`);
  return j.result;
}

// Create or update the A record host -> ip. "DNS only" (not proxied): a private IP can't be proxied.
async function setRecord(host, ip, zoneName) {
  const zone = zoneName || host.split('.').slice(-2).join('.');
  const zones = await cf('GET', `/zones?name=${encodeURIComponent(zone)}`);
  if (!zones.length) throw new Error(`zone ${zone} not found for this token (other zone: --zone example.co.uk)`);
  const zid = zones[0].id;
  const recs = await cf('GET', `/zones/${zid}/dns_records?type=A&name=${encodeURIComponent(host)}`);
  const rec = { type: 'A', name: host, content: ip, ttl: 1, proxied: false, comment: 'echo-show-second-screen LAN mode' };
  if (recs.length) await cf('PUT', `/zones/${zid}/dns_records/${recs[0].id}`, rec);
  else await cf('POST', `/zones/${zid}/dns_records`, rec);
}

// lego 4 keeps certificates in .lego/certificates/<host>.crt; search the folder so other layouts work too.
function certPaths(host) {
  const name = host.replace(/\*/g, '_');
  const found = [];
  (function walk(dir, depth) {
    let list = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const d of list) {
      const p = path.join(dir, d.name);
      if (d.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (d.name === name + '.crt' && fs.existsSync(p.slice(0, -4) + '.key')) found.push(p);
    }
  })(LEGO_DIR, 0);
  const cert = found[0] || path.join(LEGO_DIR, 'certificates', name + '.crt');
  return { cert, key: cert.slice(0, -4) + '.key' };
}

// lego 4: global flags before the command, "renew" to renew.
// lego 5: flags belong to the command, and "run" both gets and renews.
function legoMajor(bin) {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  if (r.status === null) return 0;
  const m = /(\d+)\.\d+\.\d+/.exec((r.stdout || '') + (r.stderr || ''));
  return m ? +m[1] : 5;
}
function lego(cfg, cmd) {
  const bin = cfg.lego || 'lego';
  const major = legoMajor(bin);
  if (!major) return null;
  const common = ['--accept-tos', '--email', cfg.email, '--dns', 'cloudflare', '--domains', cfg.host, '--path', LEGO_DIR];
  const a = major >= 5 ? ['run', ...common] : [...common, cmd, ...(cmd === 'renew' ? ['--days', '30'] : [])];
  return spawnSync(bin, a, { stdio: 'inherit', env: { ...process.env, CLOUDFLARE_DNS_API_TOKEN: token() } }).status;
}

function opt(args, name, def) {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
}

async function setup(args) {
  const host = opt(args, 'setup-lan', '').replace(/^https?:\/\//, '').replace(/[/:].*$/, '');
  const email = opt(args, 'email', '');
  if (!host.includes('.') || !email.includes('@')) {
    console.error('Usage: node server.js --setup-lan lan.example.com --email you@example.com');
    console.error('       (with $env:CLOUDFLARE_DNS_API_TOKEN set: Cloudflare token with Zone > DNS > Edit)');
    process.exit(1);
  }
  if (!token()) { console.error('[lan] Set $env:CLOUDFLARE_DNS_API_TOKEN first (Cloudflare > My Profile > API Tokens > "Edit zone DNS").'); process.exit(1); }
  const ip = opt(args, 'lan-ip', '') || await lanIp();
  if (!ip) { console.error('[lan] Could not find the LAN IP. Pass it with --lan-ip 192.168.x.y'); process.exit(1); }
  const cfg = { host, email, ip, port: parseInt(opt(args, 'lan-port', '443'), 10), zone: opt(args, 'zone', ''), lego: opt(args, 'lego', '') };

  console.log(`[lan] 1/2 DNS: ${host} -> ${ip} (DNS only)`);
  await setRecord(host, ip, cfg.zone);
  console.log('[lan] 2/2 Certificate from Let\'s Encrypt via lego (DNS challenge, takes up to a minute) ...');
  const st = lego(cfg, 'run');
  if (st === null) { console.error('[lan] lego not found. Download it from https://github.com/go-acme/lego/releases and put lego.exe in PATH (or pass --lego C:\\path\\lego.exe).'); process.exit(1); }
  if (st !== 0) { console.error('[lan] lego failed, see above'); process.exit(1); }
  fs.writeFileSync(LAN_FILE, JSON.stringify(cfg, null, 2));
  console.log(`\n[lan] Done, saved in lan.json. Next start serves https://${host}${cfg.port === 443 ? '' : ':' + cfg.port}/ in your LAN`);
  console.log('[lan] and the skill opens that address. FritzBox: allow the name under Heimnetz > Netzwerk >');
  console.log(`[lan] Netzwerkeinstellungen > DNS-Rebind-Schutz (add ${host}), otherwise the router blocks it.`);
}

// At start: load lan.json, renew the certificate if needed, check IP and DNS. Returns null if off.
function prepare(args) {
  if (args.includes('--no-lan')) return null;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(LAN_FILE, 'utf8')); } catch (e) { return null; }
  const p = certPaths(cfg.host);
  try {
    const x = new crypto.X509Certificate(fs.readFileSync(p.cert));
    const days = (new Date(x.validTo) - Date.now()) / 86400000;
    if (days < 30) {
      if (token()) { console.log(`[lan] certificate expires in ${Math.floor(days)} days, renewing ...`); lego(cfg, 'renew'); }
      else console.error(`[lan] \x1b[33mcertificate expires in ${Math.floor(days)} days\x1b[0m. Set $env:CLOUDFLARE_DNS_API_TOKEN once, the next start renews it.`);
    }
  } catch (e) { console.error(`[lan] no certificate at ${p.cert}. Run --setup-lan again.`); return null; }
  const url = `https://${cfg.host}${cfg.port === 443 ? '' : ':' + cfg.port}`;

  // Async checks, they only print warnings
  lanIp().then(async (ip) => {
    if (ip && ip !== cfg.ip) {
      if (token()) {
        try { await setRecord(cfg.host, ip, cfg.zone); cfg.ip = ip; fs.writeFileSync(LAN_FILE, JSON.stringify(cfg, null, 2)); console.log(`[lan] LAN IP changed, DNS updated: ${cfg.host} -> ${ip}`); }
        catch (e) { console.error('[lan] DNS update failed:', e.message); }
      } else console.error(`[lan] \x1b[33mLAN IP changed to ${ip}\x1b[0m, DNS still says ${cfg.ip}. Set $env:CLOUDFLARE_DNS_API_TOKEN and restart, or fix the record.`);
    }
    dns.lookup(cfg.host, { family: 4 }, (err, addr) => {
      const want = ip || cfg.ip;
      if (err || addr !== want) {
        console.error(`[lan] \x1b[33m${cfg.host} doesn't resolve to ${want} here\x1b[0m (${err ? err.code : addr}).`);
        console.error('[lan] FritzBox: add it under Heimnetz > Netzwerk > Netzwerkeinstellungen > DNS-Rebind-Schutz. New records can also take a minute.');
      }
    });
  });
  return { url, port: cfg.port, cert: fs.readFileSync(p.cert), key: fs.readFileSync(p.key), host: cfg.host };
}

module.exports = { setup, prepare };
