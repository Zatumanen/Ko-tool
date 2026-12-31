import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReferenceAudioMeta } from '../js/audio/referenceWavMetadata.js';

const stereo = Object.freeze({
  numberOfChannels: 2, sampleRate: 46875, length: 375,
  getChannelData() { throw new Error('Metadata construction must not access PCM samples'); },
});

test('encoder descriptor uses the post-DSP buffer; caller tags cannot change its format', () => {
  const tags = Object.freeze({
    'sound.rootnote': 0, 'sound.loopstart': -1, 'sound.loopend': '37', 'sound.bpm': 123.5,
    'extension.settings': Object.freeze({ label: 'ёж', mix: [false, null] }),
    channels: 1, sample_rate: 1, length: 9, format: 'example',
  });
  assert.deepEqual(buildReferenceAudioMeta(stereo, tags), {
    channels: 2, sample_rate: 46875, format: 's16', length: 0.008, bit_rate: 1500000,
    container: '',
    extra: {
      midi_root_note: 0, loop_start: -1, loop_end: '37', bpm: 123.5,
      json: '{"sound.rootnote":0,"sound.loopstart":-1,"sound.loopend":"37","sound.bpm":123.5,"extension.settings":{"label":"ёж","mix":[false,null]},"channels":1,"sample_rate":1,"length":9,"format":"example"}',
    },
  });
});

test('missing tags produce explicit undefined fields and an empty JSON object', () => {
  for (const tags of [undefined, null, {}]) {
    const { extra } = buildReferenceAudioMeta(stereo, tags);
    assert.deepEqual(extra, {
      midi_root_note: undefined, loop_start: undefined, loop_end: undefined,
      bpm: undefined, json: '{}',
    });
  }
});

test('numeric strings describe mono PCM without converting musical tags', () => {
  const mono = { ...stereo, numberOfChannels: '1', sampleRate: '32000', length: '8' };
  const tags = { 'sound.rootnote': '0', 'sound.loopend': 0 };
  assert.deepEqual(buildReferenceAudioMeta(mono, tags), {
    channels: 1, sample_rate: 32000, length: 0.00025, bit_rate: 512000,
    container: '', format: 's16',
    extra: { midi_root_note: '0', loop_start: undefined, loop_end: 0,
      bpm: undefined, json: '{"sound.rootnote":"0","sound.loopend":0}' },
  });
});

test('JSON contains only the supplied enumerable tags', () => {
  const tags = Object.create({ inherited: 'not supplied' });
  tags['sound.bpm'] = null;
  Object.defineProperty(tags, 'hidden', { value: 'not enumerable' });
  tags.extension = {};
  const descriptor = buildReferenceAudioMeta(stereo, tags);
  assert.equal(descriptor.extra.bpm, null);
  assert.equal(descriptor.extra.json, '{"sound.bpm":null,"extension":{}}');
});

test('positive fractional sample rates are not rounded', () => {
  const { sample_rate, length, bit_rate } =
    buildReferenceAudioMeta({ ...stereo, numberOfChannels: 1, sampleRate: 62.5, length: 5 });
  assert.equal(sample_rate, 62.5);
  assert.equal(length, 0.08);
  assert.equal(bit_rate, 1000);
});

test('refuses missing, unsupported or malformed PCM shape rather than guessing', () => {
  for (const invalid of [undefined, null, {}, { ...stereo, numberOfChannels: 0 },
    { ...stereo, numberOfChannels: 3 }, { ...stereo, numberOfChannels: 1.5 },
    { ...stereo, sampleRate: 0 }, { ...stereo, sampleRate: Infinity },
    { ...stereo, sampleRate: -1 }, { ...stereo, sampleRate: 'NaN' },
    { ...stereo, length: 0 }, { ...stereo, length: 12.5 }, { ...stereo, length: Infinity }]) {
    assert.throws(() => buildReferenceAudioMeta(invalid));
  }
});

test('building a descriptor leaves a synthetic PCM capture and its tag inputs untouched', () => {
  const pcm = Float32Array.of(0, -0.5, 0.125, 1, -0);
  const bytesBefore = new Uint8Array(pcm.buffer.slice(0));
  const lane = Object.freeze({ numberOfChannels: 1, sampleRate: 26250, length: pcm.length,
    getChannelData: () => pcm });
  const tags = Object.freeze({ 'sound.pitch': -12,
    'extension.values': Object.freeze(['original', 0]) });
  const before = JSON.stringify(tags);
  const actual = buildReferenceAudioMeta(lane, tags);
  assert.deepEqual(new Uint8Array(pcm.buffer), bytesBefore);
  assert.equal(JSON.stringify(tags), before);
  assert.equal(actual.extra.json, before);
});

test('public encoder descriptor exposes fields in ABI order', () => {
  const descriptor = buildReferenceAudioMeta(stereo);
  assert.deepEqual(Object.keys(descriptor), [
    'channels', 'sample_rate', 'format', 'length', 'bit_rate', 'container', 'extra',
  ]);
});

test('rejects PCM shapes without callable channel access but never reads a lane', () => {
  const shape = { numberOfChannels: 1, sampleRate: 46875, length: 1 };
  for (const getChannelData of [undefined, null, {}, 'method', 0]) {
    assert.throws(() => buildReferenceAudioMeta({ ...shape, getChannelData }));
  }
  assert.throws(() => buildReferenceAudioMeta(shape));
  let calls = 0;
  const descriptor = buildReferenceAudioMeta({
    ...shape, getChannelData() { calls++; return new Float32Array(1); },
  });
  assert.equal(descriptor.channels, 1);
  assert.equal(calls, 0);
});
