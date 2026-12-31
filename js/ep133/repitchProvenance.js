import {parseWavAudioMeta,parseKo2Metadata,prepareTeenageMetadata} from './audio.js?v=20261001-1';
import {readWavSamplerMetadata} from '../audio/independent/wav.js?v=20261204-1';

/**
 * K.O. Tool private RIFF chunk. This records content integrity and conversion
 * provenance for our own exports; it is not a cryptographic proof of origin.
 * Unknown RIFF chunks must be tolerated by standards-compliant WAV readers.
 */
const CHUNK_ID = 'KORP';
const MARKER_VERSION = 1;
const MAX_MARKER_BYTES = 512;
const textDecoder = new TextDecoder('utf-8', {fatal: true});
const textEncoder = new TextEncoder();

function ascii(bytes, offset, length) {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}
function setAscii(bytes, offset, string) {
  for (let i = 0; i < string.length; i++) bytes[offset + i] = string.charCodeAt(i);
}
function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new TypeError('A WAV Uint8Array or ArrayBuffer is required.');
}
function strictJson(bytes, kind) {
  try {
    const value = JSON.parse(textDecoder.decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected JSON object');
    return value;
  } catch (error) {
    throw new Error('Invalid ' + kind + ': ' + String(error?.message || error));
  }
}
function scanWav(bytes) {
  const wav = parseWavAudioMeta(bytes);
  if (!wav) throw new Error('Expected a valid RIFF/WAVE file.');
  const fmt = {format: wav.format, channels: wav.channels, sampleRate: wav.rate, bits: wav.bits, frameSize: wav.frameSize};
  const data = {start: wav.dataOffset, length: wav.dataSize};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The direct import and REPITCH preflight must agree on every INFO
  // subentry, not just a TNGE tag that happens to be the first entry.
  const metadata = parseKo2Metadata(bytes,{strictRepitch:true});
  let marker = null, hasStandardLoop = false;
  for (let offset = 12; offset < bytes.length;) {
    const id = ascii(bytes, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8, end = start + length, next = end + (length & 1);
    // Declared loop boundaries are not safe to silently discard, including
    // incomplete/unsupported sampler loops whose coordinates cannot be read.
    if (id === 'smpl' && length >= 36 && view.getUint32(start + 28, true) > 0)
      hasStandardLoop = true;
    if (id === CHUNK_ID) {
      if (marker || length > MAX_MARKER_BYTES || length === 0)
        throw new Error('Invalid or duplicate K.O. Tool REPITCH provenance.');
      marker = strictJson(bytes.subarray(start, end), 'K.O. Tool REPITCH provenance');
    }
    offset = next;
  }
  return {bytes, fmt, data, metadata, marker, hasStandardLoop};
}
async function sha256(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Secure SHA-256 is unavailable; REPITCH provenance cannot be verified.');
  const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
  return Array.from(digest, v => v.toString(16).padStart(2, '0')).join('');
}

/** Attach a versioned marker without touching PCM, TE metadata or other chunks. */
export async function markSpeedUppercutWav(blob) {
  if (!blob || typeof blob.arrayBuffer !== 'function') throw new TypeError('WAV Blob required.');
  const parsed = scanWav(new Uint8Array(await blob.arrayBuffer()));
  const {bytes, fmt, data, metadata, marker} = parsed;
  if (marker) throw new Error('The WAV already contains REPITCH provenance.');
  if (fmt.format !== 1 || fmt.bits !== 16 || ![1, 2].includes(fmt.channels) ||
      metadata?.['sound.pitch'] !== -12)
    throw new Error('Only actual SpeedUpperCut ×2/−12 PCM WAV exports can be marked.');
  const record = {
    version: MARKER_VERSION, processor: 'speeduppercut-x2-reference', speed: 2, pitch: -12,
    channels: fmt.channels, sampleRate: fmt.sampleRate, dataBytes: data.length,
    dataSha256: await sha256(bytes.subarray(data.start, data.start + data.length))
  };
  const encoded = textEncoder.encode(JSON.stringify(record));
  if (encoded.length > MAX_MARKER_BYTES) throw new Error('REPITCH marker is unexpectedly large.');
  const padding = encoded.length & 1;
  const size = bytes.length + 8 + encoded.length + padding;
  if (size > 0xffffffff) throw new Error('WAV exceeds the RIFF size limit.');
  const result = new Uint8Array(size);
  result.set(bytes);
  const v = new DataView(result.buffer);
  v.setUint32(4, size - 8, true);
  setAscii(result, bytes.length, CHUNK_ID);
  v.setUint32(bytes.length + 4, encoded.length, true);
  result.set(encoded, bytes.length + 8);
  return new Blob([result], {type: 'audio/wav'});
}

/**
 * trusted: matched conversion marker+SHA256+TE metadata.
 * ambiguous: legacy -12 metadata without content-bound provenance.
 * raw: ordinary unprepared audio, including non-WAV.
 * Invalid/mismatched provenance and corrupt TNGE cause a hard error.
 */
export async function classifyRepitchInput(value, {filename = ''} = {}) {
  const bytes = asBytes(value);
  const isWavHeader = bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF';
  if (!isWavHeader && !/\.wav$/i.test(filename)) return {kind: 'raw'};
  const parsed = scanWav(bytes);
  const {fmt, data, metadata, marker, hasStandardLoop} = parsed;
  // Invalid pitch values must not turn a previously modified WAV into an
  // apparently unprepared input and trigger a second x2 operation.
  if(metadata && Object.hasOwn(metadata,'sound.pitch') &&
     (typeof metadata['sound.pitch']!=='number' ||
      !Number.isFinite(metadata['sound.pitch']) ||
      metadata['sound.pitch'] < -12 || metadata['sound.pitch'] > 12))
    throw new Error('Invalid Teenage Engineering sound.pitch metadata.');
  const sourceFrames = fmt.frameSize ? data.length / fmt.frameSize : null;
  if (marker) {
    if (fmt.format !== 1 || fmt.bits !== 16 || ![1, 2].includes(fmt.channels) ||
      metadata?.['sound.pitch'] !== -12 || marker.version !== MARKER_VERSION ||
      marker.processor !== 'speeduppercut-x2-reference' || marker.speed !== 2 ||
      marker.pitch !== -12 || marker.channels !== fmt.channels ||
      marker.sampleRate !== fmt.sampleRate || marker.dataBytes !== data.length ||
      !/^[a-f0-9]{64}$/.test(marker.dataSha256 || ''))
      throw new Error('K.O. Tool REPITCH provenance does not match the WAV.');
    const currentHash = await sha256(parsed.bytes.subarray(data.start, data.start + data.length));
    if (currentHash !== marker.dataSha256)
      throw new Error('WAV PCM changed after REPITCH preparation; automatic upload denied.');
    return {kind: 'trusted', metadata, sourceFrames};
  }
  if(metadata?.['sound.pitch'] === -12)
    return {kind: 'ambiguous', metadata, sourceFrames};
  // Keep the existing TNGE precedence for authored fields. Eligible standard
  // sampler fields supplement tags that do not specify them. Do not treat
  // an unmarked WAV with sampler metadata as already processed.
  const standard=prepareTeenageMetadata({
    sample_rate:fmt.sampleRate,extra:readWavSamplerMetadata(bytes,null)
  },fmt.sampleRate);
  return {kind:'raw',metadata:{...standard,...metadata},sourceFrames,hasStandardLoop};
}
