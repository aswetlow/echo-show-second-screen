// Video mode (--codec h264): a real video codec instead of one JPEG per frame. Much less data,
// and the Echo decodes it in hardware (WebCodecs). Frames go to the viewer over the WebSocket.
//
//   h264  libx264 (CPU) by default, --encoder h264_nvenc / h264_qsv / h264_amf for the GPU.
//         ffmpeg writes FLV: every frame arrives as one tag with its exact size and a keyframe flag,
//         and the decoder setup (SPS/PPS) comes as its own tag.
//   vp8   only for testing in browsers without H.264 (e.g. the open-source Chromium). IVF container.
//
// Message format on the WebSocket: text {t:'cfg', codec, desc} once per client (and when it changes),
// then binary messages: 1 byte (1 = keyframe, 0 = delta) + the encoded frame.

function outputArgs(codec, fps, opt) {
  // Two keyframes per second: new viewers start fast, and a viewer that had to skip frames
  // (it waits for the next keyframe) freezes for at most half a second
  const g = String(Math.max(1, Math.round(fps / 2)));
  const br = opt('bitrate', '6M');
  if (codec === 'vp8') {
    return ['-pix_fmt', 'yuv420p', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-lag-in-frames', '0',
      '-error-resilient', '1', '-g', g, '-b:v', br, '-flush_packets', '1', '-f', 'ivf', 'pipe:1'];
  }
  const enc = opt('encoder', 'libx264');
  const common = ['-pix_fmt', 'yuv420p', '-g', g, '-bf', '0', '-profile:v', 'baseline'];
  let e;
  if (enc === 'libx264') e = ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-level', '4.0',
    '-b:v', br, '-maxrate', br, '-bufsize', br, '-x264-params', `keyint=${g}:min-keyint=${g}:scenecut=0`];
  else if (enc === 'h264_nvenc') e = ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1',
    '-rc', 'cbr', '-b:v', br, '-level', '4.0'];
  else e = ['-c:v', enc, '-b:v', br];               // h264_qsv, h264_amf: defaults
  return [...common, ...e, '-an', '-flush_packets', '1', '-f', 'flv', 'pipe:1'];
}

// Splits ffmpeg's FLV (h264) or IVF (vp8) output into frames.
// onConfig({codec, desc}) and onFrame(key, data) are called as frames arrive.
function createParser(codec, onConfig, onFrame) {
  let buf = Buffer.alloc(0);
  let headerDone = false;
  return function push(chunk) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    if (codec === 'vp8') {
      if (!headerDone) {
        if (buf.length < 32) return;
        onConfig({ codec: 'vp8', width: buf.readUInt16LE(12), height: buf.readUInt16LE(14) });
        buf = buf.subarray(32); headerDone = true;
      }
      while (buf.length >= 12) {
        const size = buf.readUInt32LE(0);
        if (buf.length < 12 + size) break;
        const data = Buffer.from(buf.subarray(12, 12 + size));
        buf = buf.subarray(12 + size);
        onFrame(!(data[0] & 1), data);              // VP8: bit 0 of the first byte is 0 on keyframes
      }
      return;
    }
    // FLV: 9-byte header + 4-byte PreviousTagSize0, then tags of 11-byte header + data + 4-byte size
    if (!headerDone) {
      if (buf.length < 13) return;
      buf = buf.subarray(buf.readUInt32BE(5) + 4); headerDone = true;
    }
    while (buf.length >= 11) {
      const type = buf[0], size = buf.readUIntBE(1, 3);
      if (buf.length < 11 + size + 4) break;
      const d = buf.subarray(11, 11 + size);
      buf = buf.subarray(11 + size + 4);
      if (type !== 9 || d.length < 5 || (d[0] & 0x0f) !== 7) continue;   // only AVC video tags
      const key = (d[0] >> 4) === 1, pkt = d[1], payload = Buffer.from(d.subarray(5));
      if (pkt === 0) {
        // AVCDecoderConfigurationRecord: bytes 1-3 are profile, compatibility and level -> codec string
        const hex = (n) => n.toString(16).padStart(2, '0');
        onConfig({ codec: `avc1.${hex(payload[1])}${hex(payload[2])}${hex(payload[3])}`, desc: payload.toString('base64') });
      } else if (pkt === 1) onFrame(key, payload);
    }
  };
}

module.exports = { outputArgs, createParser };
