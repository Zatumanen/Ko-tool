import test from 'node:test';
import assert from 'node:assert/strict';
import {calculateMaxPayloadLength, planFileWrite, readU16, readU32} from '../js/ep133/fileProtocol.js';
import {TE_SYSEX_FILE} from '../js/ep133/constants.js';
import {parseTeSysex} from '../js/ep133/sysex.js';
import {createFakeEpMidi, importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {loadGoldenFixture, decodeFixtureFrame} from './helpers/ep-file-golden-fixtures.mjs';
import {createGoldenFileReplay} from './helpers/ep-file-golden-replay.mjs';

const put = (filesystem, size) => filesystem.putFile({
  data: new Uint8Array(size), filename: 'x', parentId: 1000, destinationId: 26, timeout: 500
});
const metadata = size => ({name: 'x'.repeat(size - JSON.stringify({name: ''}).length)});

const sizeReply = new Uint8Array(5);
let handleWrite;
const fake = createFakeEpMidi({
  sku: 'TE032AS001',
  onRequest(request) {
    if (request.command !== TE_SYSEX_FILE) return {};
    if (request.rawData[0] === 1) return {payload: sizeReply};
    return handleWrite(request);
  }
});

async function connected(t, chunkSize, onWrite = () => ({status: 3})) {
  new DataView(sizeReply.buffer).setUint32(1, chunkSize);
  handleWrite = onWrite;
  const firstRequest = fake.requests.length;
  const {device, filesystem} = await importFilesystemPair();
  fake.install();
  t.after(() => {
    device.disconnectEp133();
    fake.restore();
  });
  filesystem.resetFileSystemState();
  await device.connectEp133();
  return {filesystem, device, fileRequests: () => fake.requests.slice(firstRequest)
    .filter(request => request.command === TE_SYSEX_FILE).map(request => request.rawData)};
}

test('payload sizing keeps the confirmed page sizes and rejects unusable packet budgets', () => {
  for (const [chunk, putBytes, metadataBytes] of [[512, 433, 431], [1024, 881, 879]]) {
    assert.equal(calculateMaxPayloadLength(chunk - 6), putBytes);
    assert.equal(calculateMaxPayloadLength(chunk - 8), metadataBytes);
  }
  for (const budget of [0, -1, 11, 12, NaN, Infinity, 19.5, '506', 0x100000000]) {
    assert.equal(calculateMaxPayloadLength(budget), 0);
  }
  assert.equal(calculateMaxPayloadLength(13), 1);
});

for (const [name, chunk, send, reason] of [
  ['empty PUT', 32, filesystem => put(filesystem, 0), /FILE_PUT.*empty/i],
  ['zero-capacity PUT', 18, filesystem => put(filesystem, 1), /unusable FILE chunk size/i],
  ['zero-capacity paged METADATA SET', 20, filesystem => filesystem.setFileMetadata(26, metadata(20)), /unusable FILE chunk size/i],
  ['PUT with 65536 data pages', 32, filesystem => put(filesystem, 13 * 65535 + 1), /FILE_PUT page limit/i],
  ['paged METADATA SET with 65536 data pages', 32, filesystem => filesystem.setFileMetadata(26, metadata(11 * 65535 + 1)), /METADATA SET page limit/i]
]) {
  test(name + ' rejects before any mutating FILE request', async t => {
    const {filesystem, device, fileRequests} = await connected(t, chunk);
    const error = await send(filesystem).then(() => null, caught => caught);
    assert.deepEqual(fileRequests().filter(raw => raw[0] !== 1), []);
    assert.match(error?.message ?? '', reason);
    assert.equal(device.isDeviceUnsafe(), false);
  });
}

for (const [name, packetBudget, maxPayload, send, initPrefix] of [
  ['FILE_PUT', 32 - 6, 13, (filesystem, size) => put(filesystem, size), [2, 0]],
  ['METADATA SET', 32 - 8, 11, (filesystem, size) => filesystem.setFileMetadata(26, metadata(size)), [7, 4, 0]]
]) {
  test(name + ' admits 65535 data pages and reserves the final index for EOF', async t => {
    const size = maxPayload * 65535;
    assert.deepEqual(planFileWrite(size, packetBudget, name), {maxPayload, eofPage: 65535});
    // Refuse the admitted INIT on the fake side so this test does not send 65k pages.
    const {filesystem, device, fileRequests} = await connected(t, 32);
    await assert.rejects(send(filesystem, size), /device returned status 3/i);
    const writes = fileRequests().filter(raw => raw[0] !== 1);
    assert.equal(writes.length, 1);
    assert.deepEqual([...writes[0].subarray(0, initPrefix.length)], initPrefix);
    assert.equal(device.isDeviceUnsafe(), false);
  });
}

test('production PUT replays the captured 433-byte pages and EOF after synthetic negotiation', async t => {
  const fixture = await loadGoldenFixture(new URL(
    './fixtures/ep-series/file-traces/v1/real/ep133-official-put-001.json', import.meta.url
  ), {requireReal: true});
  const frames = fixture.frames.map(frame => parseTeSysex(decodeFixtureFrame(frame)));
  const requests = frames.filter(frame => frame.isRequest && frame.rawData[0] === 2);
  const requestIds = new Set(requests.map(frame => frame.requestId));
  const indices = frames.flatMap((frame, index) => requestIds.has(frame.requestId) ? [index] : []);
  const replay = createGoldenFileReplay(fixture, {range: indices});
  const [init, ...pages] = requests.map(request => request.rawData);
  const data = Buffer.concat(pages.map(page => page.subarray(4)));
  assert.equal(data.length, readU32(init, 7));
  assert.equal(pages[0].length - 4, 433);
  const eof = pages.at(-1);
  assert.equal(eof.length, 4);
  assert.equal(readU16(eof, 2), 45);

  const nameEnd = init.indexOf(0, 11);
  const filename = new TextDecoder().decode(init.subarray(11, nameEnd));
  const createMetadata = JSON.parse(new TextDecoder().decode(init.subarray(nameEnd + 1)));
  const {filesystem, device} = await connected(t, 512, replay.onRequest);
  assert.equal(await filesystem.putFile({
    data, filename, parentId: readU16(init, 5), destinationId: readU16(init, 3), metadata: createMetadata
  }), readU16(init, 3));
  replay.assertComplete();
  assert.equal(device.isDeviceUnsafe(), false);
});
