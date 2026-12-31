import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {withFileTransportTransaction} from '../js/ep133/fileTransport.js?v=20261001-1';
import {BACKUP_SAMPLE_RESTORE_LABEL} from '../js/ep133/sampleTransactionContract.js?v=20261008-1';
import {TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_PUT} from '../js/ep133/constants.js';

test('a firmware debug response in the current Restore still locks FILE transport',async t=>{
  let writes=0;
  const midi=createFakeEpMidi({onRequest:async({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.of(0,0,0,0,64)};
    if(rawData[0]===TE_SYSEX_FILE_PUT){
      writes++;
      if(writes===2)return{drop:true,debug:'err lfs 6327'};
      return{payload:Uint8Array.of(0,8)};
    }
    return{};
  }});
  midi.install();
  const {device,filesystem}=await importFilesystemPair();
  t.after(()=>{device.disconnectEp133();midi.restore();});
  filesystem.resetFileSystemState();
  await device.connectEp133();
  await assert.rejects(withFileTransportTransaction(BACKUP_SAMPLE_RESTORE_LABEL,ops=>
    ops.putFile({data:new Uint8Array(144),filename:'restore',parentId:1000,destinationId:8}),{strict:true}),/safety lock|session|authority/i);
  assert.equal(writes,2);
  assert.equal(device.isDeviceUnsafe(),true);
});
