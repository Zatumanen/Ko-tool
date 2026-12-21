import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {deviceRuntime} from '../js/ep133/deviceRuntime.js';
import {withSampleRecoveryRead,withFileTransportTransaction} from '../js/ep133/fileTransport.js?v=20261001-1';

test('only the current sample recovery gets a temporary two-method read lease',async t=>{
  const fake=createFakeEpMidi({sku:'TE032AS001'});
  const {device}=await importFilesystemPair();
  fake.install();
  t.after(()=>{device.disconnectEp133();fake.restore();});
  await device.connectEp133();
  const id='sample:copy',connectionEpoch=deviceRuntime.captureEpoch();
  deviceRuntime.dispatch({type:'RECOVERY_REQUIRED',source:'sample',transactionId:id,connectionEpoch});
  const before=fake.requests.length;
  const forbidden=()=>assert.fail('operation should not start');
  await assert.rejects(withFileTransportTransaction('sample recovery read',forbidden),/blocked/);
  await assert.rejects(withFileTransportTransaction('write',forbidden,{strict:true}),/blocked/);
  await assert.rejects(withSampleRecoveryRead('other',forbidden),/blocked/);
  let stale;
  await withSampleRecoveryRead(id,ops=>{
    assert.deepEqual(Object.keys(ops).sort(),['getFileMetadata','listDirectory']);
    assert.equal(Object.isFrozen(ops),true);
    stale=ops;
  });
  assert.throws(()=>stale.listDirectory(),/no longer active/);
  assert.equal(deviceRuntime.getSnapshot().status,'recovery-required');
  assert.equal(fake.requests.length,before);
});
