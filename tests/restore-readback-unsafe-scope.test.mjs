import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {withFileTransportTransaction} from '../js/ep133/fileTransport.js?v=20261001-1';
import {BACKUP_SAMPLE_RESTORE_LABEL} from '../js/ep133/sampleTransactionContract.js?v=20261008-1';
import {TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_GET,TE_SYSEX_FILE_GET_TYPE_INIT,TE_SYSEX_FILE_GET_TYPE_DATA} from '../js/ep133/constants.js';

test('a same-session GET DATA timeout retains the actual unsafe read-stream lock',async t=>{
  let gets=0,dataRequests=0;
  const midi=createFakeEpMidi({onRequest:async({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.of(0,0,0,0,64)};
    if(rawData[0]===TE_SYSEX_FILE_GET){
      gets++;
      if(rawData[1]===TE_SYSEX_FILE_GET_TYPE_INIT)return{payload:Uint8Array.of(0,0,0,0,0,0,4,0)};
      if(rawData[1]===TE_SYSEX_FILE_GET_TYPE_DATA){dataRequests++;return{drop:true};}
    }
    return{};
  }});
  midi.install();
  const {device,filesystem}=await importFilesystemPair();
  t.after(()=>{device.disconnectEp133();midi.restore();});
  filesystem.resetFileSystemState();
  await device.connectEp133();
  await assert.rejects(withFileTransportTransaction(BACKUP_SAMPLE_RESTORE_LABEL,ops=>
    ops.getFile(8),{strict:true}),/timeout/i);
  assert.equal(gets,2);
  assert.equal(dataRequests,1);
  assert.equal(device.isDeviceUnsafe(),true);
});
