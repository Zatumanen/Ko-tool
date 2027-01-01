import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { audioBufferToS16, s16PcmToAudioBuffer } from '../js/audio/audioEngine.js';

test('PCM bridge reads each Web Audio channel view once and preserves LE interleaving', t => {
  let views = 0;
  const lanes = [new Float32Array(3), new Float32Array(3)];
  const saved = globalThis.AudioBuffer;
  t.after(() => { if(saved) globalThis.AudioBuffer = saved; else delete globalThis.AudioBuffer; });
  globalThis.AudioBuffer = class {
    numberOfChannels = 2;
    length = 3;
    getChannelData(i) { views++; return lanes[i]; }
  };
  const bytes = Uint8Array.of(255, 0,128,255,127,0,0,0,0,255,127,0,128,255).subarray(1,13);
  const buffer = s16PcmToAudioBuffer(bytes, { sampleRate:46875, channels:2 });
  assert.equal(views, 2);
  assert.deepEqual([...lanes[0]], [-1,0,1]);
  assert.deepEqual([...lanes[1]], [1,0,-1]);
  assert.deepEqual(audioBufferToS16(buffer), bytes);
  assert.equal(views, 4);
});

// SHA-256 of raw Float32 followed by s16 from #311 (4d98a5d), no LSB tolerance.
test('real SRC keeps output and tail across cache boundaries and consecutive ratios', async () => {
  const { instance } = await WebAssembly.instantiate(readFileSync(new URL('../js/audio/independent/src.wasm', import.meta.url)));
  const w = instance.exports;
  for (const [frames, channels, rate, target, expected] of [
    [65535,1,96000,26250,'08214fd2359b64443810bd28eabd795d837551d522a9d73f9b881576f07db7c2'],
    [65536,2,44100,46875,'afbb70abb217dfa4921ddcc22a02611fff76a0471db85e2ef5fcb061a037557c'],
    [65537,1,46000,32000,'747432e92a1f371963185cb09741657bb73467c20707437bbdd47e3c6a9a9d9d'],
    [71001,2,46875,46875,'3c088632745435741d3f22e0f7c123f3d372d82764d9e2b78045561554695c4a'],
    [70001,1,47999,46875,'a7339a82cddf763149f8146a1f6e922faff1b440953c42289f4c97ee47bcefd0'],
  ]) {
    const ratio = target / (rate * 2);
    const capacity = Math.ceil(frames * ratio) + 2;
    const input = w.malloc(frames * channels * 4);
    const output = w.malloc(capacity * channels * 4);
    const pcm = w.malloc(capacity * channels * 2);
    const data = new Float32Array(w.memory.buffer, input, frames * channels);
    for (let i=0; i<data.length; i++) data[i] = ((i * 13171) % 65537 - 32768) / 32768;
    const count = w.resample(input,frames,channels,ratio,output,capacity);
    assert.ok(count > 0 && count <= capacity);
    w.quantize(output,pcm,count * channels);
    const hash = createHash('sha256')
      .update(new Uint8Array(w.memory.buffer,output,count * channels * 4))
      .update(new Uint8Array(w.memory.buffer,pcm,count * channels * 2)).digest('hex');
    assert.equal(hash, expected);
    for (const ptr of [input,output,pcm]) w.free(ptr);
  }
});
