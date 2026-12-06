const text = (b, p, n = 4) => String.fromCharCode(...b.subarray(p, p + n));
const view = b => new DataView(b.buffer, b.byteOffset, b.byteLength);
const validChannels = channels => channels === 1 || channels === 2;
const IMA_STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
  34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
  157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544,
  598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707,
  1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289,
  16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
];
const IMA_INDEX = [-1, -1, -1, -1, 2, 4, 6, 8];
const IMA_PACKET_BYTES = 34;
const IMA_PACKET_FRAMES = 64;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function decodeImaPackets(v, start, { frames, channels }, output) {
  for (let first = 0; first < frames; first += IMA_PACKET_FRAMES) {
    for (let channel = 0; channel < channels; channel++, start += IMA_PACKET_BYTES) {
      const header = v.getInt16(start);
      let stepIndex = header & 127;
      if (stepIndex > 88) throw new Error('Invalid AIFF IMA step index.');
      let predictor = header & ~127;
      for (let i = 0; i < IMA_PACKET_FRAMES; i++) {
        const code = v.getUint8(start + 2 + (i >> 1)) >> ((i & 1) * 4) & 15;
        const step = IMA_STEPS[stepIndex];
        const delta = (step >> 3) + (code & 4 ? step : 0) +
          (code & 2 ? step >> 1 : 0) + (code & 1 ? step >> 2 : 0);
        predictor = clamp(predictor + (code & 8 ? -delta : delta), -32768, 32767);
        stepIndex = clamp(stepIndex + IMA_INDEX[code & 7], 0, 88);
        output[(first + i) * channels + channel] = predictor / 32768;
      }
    }
  }
}

function readCompandedSample(byte, codec) {
  if (codec === 'ulaw') {
    const code = byte ^ 255;
    const magnitude = ((8 * (code & 15) + 132) << (code >> 4 & 7)) - 132;
    return (code & 128 ? -magnitude : magnitude) / 32768;
  }
  const code = byte ^ 85, segment = code >> 4 & 7;
  const magnitude = segment ? ((code & 15) * 16 + 264) << (segment - 1) : (code & 15) * 16 + 8;
  return (code & 128 ? magnitude : -magnitude) / 32768;
}

export function readAiff(bytes, { decode = false } = {}) {
  if (bytes.length < 12 || text(bytes, 0) !== 'FORM') return null;
  const kind = text(bytes, 8);
  if (kind !== 'AIFF' && kind !== 'AIFC') return null;
  const v = view(bytes);
  if (v.getUint32(4) + 8 !== bytes.length) throw new Error('Invalid AIFF size.');
  let format, sound;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) throw new Error('Truncated AIFF chunk.');
    const id = text(bytes, offset), length = v.getUint32(offset + 4), start = offset + 8;
    offset = start + length + (length & 1);
    if (offset > bytes.length) throw new Error('Truncated AIFF chunk.');
    if (id === 'COMM') {
      if (format || length < (kind === 'AIFC' ? 22 : 18)) throw new Error('Invalid AIFF COMM.');
      const channels = v.getUint16(start), frames = v.getUint32(start + 2), bits = v.getUint16(start + 6);
      const exponent = v.getUint16(start + 8), mantissa = v.getBigUint64(start + 10);
      const rate = Number(mantissa) * 2 ** (exponent - 16383 - 63);
      const codec = kind === 'AIFF' ? 'NONE' : text(bytes, start + 18);
      const floating = ['fl32', 'FL32', 'fl64', 'FL64'].includes(codec);
      const pcm = ['NONE', 'twos', 'sowt', 'in24', 'in32'].includes(codec);
      const companded = ['alaw', 'ulaw'].includes(codec.toLowerCase());
      const ima = codec === 'ima4';
      const supportedSize = floating ? bits === Number(codec.slice(2)) :
        (pcm && bits >= 1 && bits <= 32) || (companded && [8, 16].includes(bits)) ||
        (codec === 'raw ' && bits === 8) || (ima && bits === 4);
      if (!validChannels(channels) || !frames || (exponent & 0x8000) || !(mantissa >> 63n) ||
          !Number.isInteger(rate) || rate < 3000 || rate > 768000 ||
          !supportedSize)
        throw new Error('Unsupported AIFF encoding.');
      // AIFF stores integer samples left-justified in complete bytes.
      const width = companded ? 1 : Math.ceil(bits / 8);
      format = { channels, frames: ima ? frames * IMA_PACKET_FRAMES : frames, rate,
        floating, littleEndian: codec === 'sowt', codec, companded, ima, bits, width,
        dataBytes: frames * channels * (ima ? IMA_PACKET_BYTES : width) };
    } else if (id === 'SSND') {
      if (sound || length < 8) throw new Error('Invalid AIFF SSND.');
      const dataStart = start + 8 + v.getUint32(start);
      if (dataStart > start + length) throw new Error('Unsupported AIFF SSND layout.');
      sound = { dataStart, end: start + length };
    }
  }
  if (!format || !sound || format.dataBytes !== sound.end - sound.dataStart)
    throw new Error('Invalid AIFF frame count.');
  if (!decode) return format;
  const { frames, channels, bits, width, littleEndian, floating, companded, codec, ima } = format;
  const output = new Float32Array(frames * channels);
  if (ima) {
    decodeImaPackets(v, sound.dataStart, format, output);
    return { ...format, output };
  }
  for (let index = 0, p = sound.dataStart; index < output.length; index++, p += width) {
    let sample;
    if (companded) sample = readCompandedSample(v.getUint8(p), codec.toLowerCase());
    else if (codec === 'raw ') sample = (v.getUint8(p) - 128) / 128;
    else if (floating) sample = bits === 32 ? v.getFloat32(p, littleEndian) : v.getFloat64(p, littleEndian);
    else if (width === 1) sample = v.getInt8(p) / 128;
    else if (width === 2) sample = v.getInt16(p, littleEndian) / 32768;
    else if (width === 4) sample = v.getInt32(p, littleEndian) / 2147483648;
    else {
      const value = littleEndian ? v.getUint8(p + 2) << 16 | v.getUint16(p, true) : v.getUint8(p) << 16 | v.getUint16(p + 1);
      sample = (value << 8 >> 8) / 8388608;
    }
    if (!Number.isFinite(sample)) throw new Error('Invalid AIFF sample.');
    output[index] = sample;
  }
  return { ...format, output };
}

function readMp4Rate(bytes, v, start, end, parent = '') {
  const descendants = { '': 'moov', moov: 'trak', trak: 'mdia', mdia: 'minf', minf: 'stbl', stbl: 'stsd' };
  for (let p = start; p + 8 <= end;) {
    const id = text(bytes, p + 4);
    let length = v.getUint32(p), header = 8;
    if (length === 1 && p + 16 <= end) { length = Number(v.getBigUint64(p + 8)); header = 16; }
    if (length === 0) length = end - p;
    if (!Number.isSafeInteger(length) || length < header || length > end - p) break;
    const offset = p + header, next = p + length;
    if (parent === 'stsd' && ['mp4a', 'alac', 'enca', 'ac-3', 'ec-3', 'Opus', 'fLaC'].includes(id) && offset + 28 <= next)
      return v.getUint32(offset + 24) / 65536;
    if (id === descendants[parent]) {
      const rate = readMp4Rate(bytes, v, offset + (id === 'stsd' ? 8 : 0), next, id);
      if (rate) return rate;
    }
    p = next;
  }
  return null;
}

function startAfterId3(bytes) {
  if (bytes.length < 10 || text(bytes, 0, 3) !== 'ID3') return 0;
  const size = (bytes[6] & 127) * 2097152 + (bytes[7] & 127) * 16384 +
    (bytes[8] & 127) * 128 + (bytes[9] & 127);
  return 10 + size + (bytes[5] & 16 ? 10 : 0);
}

export function readFlacStreamInfo(bytes, start = startAfterId3(bytes)) {
  if (start + 42 > bytes.length || text(bytes, start) !== 'fLaC' ||
      (bytes[start + 4] & 127) !== 0) return null;
  const v = view(bytes);
  if ((v.getUint32(start + 4) & 0xffffff) !== 34) return null;
  const layout = v.getUint32(start + 18);
  return {rate: layout >>> 12, channels: ((layout >>> 9) & 7) + 1,
    frames: (layout & 15) * 0x100000000 + v.getUint32(start + 22)};
}

export function readCompressedRate(bytes) {
  const v = view(bytes);
  if (bytes.length >= 28 && text(bytes, 0) === 'OggS') {
    const p = 27 + bytes[26];
    if (p + 16 <= bytes.length && text(bytes, p, 7) === '\x01vorbis') return v.getUint32(p + 12, true);
    if (text(bytes, p, 8) === 'OpusHead') return 48000;
  }
  if (bytes.length >= 8 && ['ftyp', 'free'].includes(text(bytes, 4)))
    return readMp4Rate(bytes, v, 0, bytes.length);
  const start = startAfterId3(bytes);
  const flac = readFlacStreamInfo(bytes, start);
  if (flac) return flac.rate;
  if (start + 7 <= bytes.length && bytes[start] === 0xff && (bytes[start + 1] & 0xf6) === 0xf0) {
    const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    return rates[bytes[start + 2] >> 2 & 15] ?? null;
  }
  const header = readMpegHeader(bytes, start);
  if (header) return header.rate;
  // Some MP3s have a preamble before the first frame. Search a bounded
  // prefix and require a second header at the computed frame boundary.
  const end = Math.min(bytes.length - 4, start + 64 * 1024);
  for (let offset = start + 1; offset <= end; offset++) {
    const first = readMpegHeader(bytes, offset);
    if (first?.layer !== 1) continue;
    const kbps = (first.version === 3 ? MPEG1_LAYER3_KBPS : MPEG2_LAYER3_KBPS)[first.bitrate];
    if (!kbps) continue;
    const length = Math.floor((first.version === 3 ? 144000 : 72000) * kbps / first.rate) + first.padding;
    const second = readMpegHeader(bytes, offset + length);
    if (second?.layer === 1 && second.rate === first.rate && second.bitrate > 0 && second.bitrate < 15)
      return first.rate;
  }
  return null;
}

const MPEG_RATES = [44100, 48000, 32000];
const MPEG1_LAYER3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_LAYER3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function readMpegHeader(bytes, offset) {
  if (offset + 4 > bytes.length || bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0)
    return null;
  const version = bytes[offset + 1] >> 3 & 3, layer = bytes[offset + 1] >> 1 & 3;
  const baseRate = MPEG_RATES[bytes[offset + 2] >> 2 & 3];
  const bitrate = bytes[offset + 2] >> 4;
  if (version === 1 || !layer || !baseRate || bitrate === 15) return null;
  return { version, layer, bitrate, padding: bytes[offset + 2] >> 1 & 1,
    rate: baseRate / (version === 3 ? 1 : version === 2 ? 2 : 4) };
}
