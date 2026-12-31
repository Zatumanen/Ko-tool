import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReferenceAudioMeta as publicDescriptor, encodeReferenceEpWav } from '../js/audio/audioEngine.js';
import { buildReferenceAudioMeta as independentDescriptor } from '../js/audio/referenceWavMetadata.js';
import { createFakeReferenceAudioModule } from './helpers/reference-audio-module.mjs';

test('audio engine public metadata ABI is the independent helper', () => {
  assert.equal(publicDescriptor, independentDescriptor);
});

test('actual encoder delivers the independent descriptor and unchanged stereo PCM to its injected writer', async () => {
  const lanes = [Float32Array.of(-1, 0, 1), Float32Array.of(1, -1, 0)];
  const buffer = { numberOfChannels: 2, sampleRate: 32000, length: 3,
    getChannelData: index => lanes[index] };
  const metadata = { 'x.note': 'тест', 'sound.loopend': 2, 'sound.rootnote': 0,
    'sound.loopstart': 0, 'sound.bpm': 123.5, 'sound.pitch': 0 };
  const expected = independentDescriptor(buffer, metadata);
  const fake = createFakeReferenceAudioModule();
  let calls = 0;
  const module = { ...fake, createWav(name, descriptor, pcm) {
    calls++;
    assert.equal(name, 'fixture.wav');
    assert.deepEqual(descriptor, expected);
    assert.deepEqual(Object.keys(descriptor), ['channels', 'sample_rate', 'format', 'length', 'bit_rate', 'container', 'extra']);
    assert.equal(descriptor.extra.json, JSON.stringify(metadata));
    assert.equal(Buffer.from(pcm).toString('hex'), '0080ff7f00000080ff7f0000');
    return fake.createWav(name, descriptor, pcm);
  } };
  const before = lanes.map(lane => [...lane]);
  const blob = await encodeReferenceEpWav(buffer, { name: 'fixture.wav', metadata, module });
  assert.equal(blob.type, 'audio/wav');
  assert.equal(calls, 1);
  assert.deepEqual(lanes.map(lane => [...lane]), before);
});
