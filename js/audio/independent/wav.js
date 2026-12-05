const ascii = (b, p) => String.fromCharCode(...b.subarray(p, p + 4));
const textEncoder = new TextEncoder();
const id = (bytes, offset, value) => {
  for (let i = 0; i < 4; i++) bytes[offset + i] = value.charCodeAt(i);
};

export function writeWav(audioMeta, pcm) {
  const { channels, sample_rate: rate, format, extra = {} } = audioMeta;
  const frameBytes = channels * 2;
  if (![1, 2].includes(channels) || !Number.isSafeInteger(rate) || rate < 1 || rate > 768000 ||
      format !== 's16' || !(pcm instanceof Uint8Array) || !pcm.length || pcm.length % frameBytes)
    throw new Error('Invalid s16 WAV parameters.');
  const { midi_root_note: root, loop_start: start, loop_end: end, bpm } = extra;
  const loop = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start;
  const hasBpm = Number.isFinite(bpm) && bpm > 0;
  const json = typeof extra.json === 'string' && extra.json ? textEncoder.encode(extra.json) : null;
  const jsonBytes = json ? Math.ceil((json.length + 1) / 4) * 4 : 0;
  const rootNote = Number.isSafeInteger(root) && root >= 0 && root <= 0xffffffff ? root : 0;
  const smplBytes = loop ? 60 : rootNote ? 36 : 0;
  const total = 12 + 24 + (smplBytes ? 8 + smplBytes : 0) + (hasBpm ? 32 : 0) +
    (json ? 20 + jsonBytes : 0) + 8 + pcm.length;
  if (total - 8 > 0xffffffff) throw new Error('WAV exceeds RIFF size limit.');
  const bytes = new Uint8Array(total);
  const v = new DataView(bytes.buffer);
  const uint = (p, value) => v.setUint32(p, value, true);
  const short = (p, value) => v.setUint16(p, value, true);
  id(bytes, 0, 'RIFF'); uint(4, total - 8); id(bytes, 8, 'WAVE');
  let offset = 12;
  const chunk = (name, size) => {
    id(bytes, offset, name); uint(offset + 4, size);
    const data = offset + 8;
    offset = data + size;
    return data;
  };
  let p = chunk('fmt ', 16);
  short(p, 1); short(p + 2, channels); uint(p + 4, rate); uint(p + 8, rate * frameBytes);
  short(p + 12, frameBytes); short(p + 14, 16);
  if (smplBytes) {
    p = chunk('smpl', smplBytes);
    uint(p + 12, rootNote);
    if (loop) { uint(p + 28, 1); uint(p + 36, 1); uint(p + 44, start); uint(p + 48, end); }
  }
  if (hasBpm) v.setFloat32(chunk('acid', 24) + 20, bpm, true);
  if (json) {
    p = chunk('LIST', 12 + jsonBytes);
    id(bytes, p, 'INFO'); id(bytes, p + 4, 'TNGE'); uint(p + 8, jsonBytes); bytes.set(json, p + 12);
  }
  bytes.set(pcm, chunk('data', pcm.length));
  return bytes;
}

// Call after the shared RIFF parser has validated chunk boundaries and padding.
export function readWavSamplerMetadata(bytes, tagged) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const extra = { json: tagged ? JSON.stringify(tagged) : '' };
  for (let p = 12; p < bytes.length;) {
    const name = ascii(bytes, p), length = v.getUint32(p + 4, true), start = p + 8;
    if (name === 'smpl' && length >= 36) {
      extra.midi_root_note = v.getUint32(start + 12, true);
      if (length >= 60 && v.getUint32(start + 28, true)) {
        extra.loop_start = v.getUint32(start + 44, true);
        extra.loop_end = v.getUint32(start + 48, true);
      }
    }
    if (name === 'acid' && length >= 24) extra.bpm = v.getFloat32(start + 20, true);
    p = start + length + (length & 1);
  }
  return extra;
}
