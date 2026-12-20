import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeReferenceEpWav } from '../js/audio/audioEngine.js';

const audio = (...lanes) => ({
  numberOfChannels: lanes.length, length: lanes[0].length, sampleRate: 32000,
  getChannelData: index => Float32Array.from(lanes[index]),
});

async function encode(buffer, metadata) {
  const blob = await encodeReferenceEpWav(buffer, { metadata });
  assert.equal(blob.type, 'audio/wav');
  const bytes = Buffer.from(await blob.arrayBuffer());
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  const chunks = new Map();
  let i = 12;
  for (; i < bytes.length;) {
    const name = bytes.toString('ascii', i, i + 4);
    const size = bytes.readUInt32LE(i + 4);
    assert.ok(i + 8 + size <= bytes.length, name);
    assert.ok(!chunks.has(name), name);
    chunks.set(name, bytes.subarray(i + 8, i + 8 + size));
    i += 8 + size + (size & 1);
  }
  assert.equal(i, bytes.length);
  return chunks;
}

function assertTnge(list, expected) {
  assert.equal(list.toString('ascii', 0, 8), 'INFOTNGE');
  const size = list.readUInt32LE(8);
  assert.equal(list.length, 12 + size);
  const payload = list.subarray(12);
  const terminator = payload.indexOf(0);
  assert.ok(terminator >= 0);
  assert.equal(payload.toString('utf8', 0, terminator), expected);
  assert.ok(payload.subarray(terminator).every(byte => byte === 0));
}

test('converter WAV preserves ordered extension tags and zero root/loop start alongside stereo PCM', async () => {
  const chunks = await encode(audio([-1, 0, 1], [1, -1, 0]), {
    'x.note': 'тест', 'sound.loopend': 2, 'sound.rootnote': 0,
    'sound.loopstart': 0, 'sound.bpm': 123.5, 'sound.pitch': 0,
  });
  assertTnge(chunks.get('LIST'),
    '{"x.note":"тест","sound.loopend":2,"sound.rootnote":0,"sound.loopstart":0,"sound.bpm":123.5,"sound.pitch":0}');
  assert.equal(chunks.get('fmt ').toString('hex'), '01000200007d000000f4010004001000');
  const smpl = chunks.get('smpl');
  assert.equal(smpl.readUInt32LE(12), 0);
  assert.equal(smpl.readUInt32LE(28), 1);
  assert.equal(smpl.readUInt32LE(44), 0);
  assert.equal(smpl.readUInt32LE(48), 2);
  assert.equal(chunks.get('acid').readFloatLE(20), 123.5);
  assert.equal(chunks.get('data').toString('hex'), '0080ff7f00000080ff7f0000');
});

test('converter retains incomplete loop and zero BPM tags without emitting binary loop or tempo chunks', async () => {
  const chunks = await encode(audio([0, -1]), { 'sound.loopstart': 0, 'sound.bpm': 0 });
  assertTnge(chunks.get('LIST'), '{"sound.loopstart":0,"sound.bpm":0}');
  assert.ok(!chunks.has('smpl'));
  assert.ok(!chunks.has('acid'));
  assert.equal(chunks.get('fmt ').toString('hex'), '01000100007d000000fa000002001000');
  assert.equal(chunks.get('data').toString('hex'), '00000080');
});
