let instancePromise;
const MAX_TRANSFER_BYTES = 256 * 1024 * 1024;

function loadSrc() {
  instancePromise ??= (async () => {
    const url = new URL('./src.wasm', import.meta.url);
    url.search = new URL(import.meta.url).search;
    const response = await fetch(url);
    if (!response.ok) throw new Error('Could not load the audio resampler.');
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
    return instance.exports;
  })().catch(error => { instancePromise = undefined; throw error; });
  return instancePromise;
}

export async function resampleS16(input, channels, sourceRate, targetRate) {
  const ratio = targetRate / sourceRate;
  if (!(input instanceof Float32Array) || ![1, 2].includes(channels) ||
      !input.length || input.length % channels || !Number.isFinite(ratio) || ratio < 1 / 256 || ratio > 256)
    throw new Error('Invalid audio resampler input.');
  const frames = input.length / channels;
  const capacity = Math.ceil(frames * ratio) + 2;
  const samples = capacity * channels;
  if (input.byteLength + samples * 6 > MAX_TRANSFER_BYTES)
    throw new Error('Audio exceeds the resampler memory limit.');
  const wasm = await loadSrc();
  const inputPtr = wasm.malloc(input.byteLength);
  const outputPtr = wasm.malloc(samples * 4);
  const pcmPtr = wasm.malloc(samples * 2);
  try {
    if (!inputPtr || !outputPtr || !pcmPtr) throw new Error('Could not allocate audio memory.');
    new Float32Array(wasm.memory.buffer, inputPtr, input.length).set(input);
    const count = wasm.resample(inputPtr, frames, channels, ratio, outputPtr, capacity);
    if (count < 0) throw new Error('Audio resampling failed.');
    wasm.quantize(outputPtr, pcmPtr, count * channels);
    return new Uint8Array(wasm.memory.buffer, pcmPtr, count * channels * 2).slice();
  } finally {
    wasm.free(inputPtr);
    wasm.free(outputPtr);
    wasm.free(pcmPtr);
  }
}
