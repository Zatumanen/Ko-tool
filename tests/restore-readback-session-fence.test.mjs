import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {withFileTransportTransaction} from '../js/ep133/fileTransport.js?v=20261001-1';
import {BACKUP_SAMPLE_RESTORE_LABEL} from '../js/ep133/sampleTransactionContract.js?v=20261008-1';
import {dispatchDeviceRuntimeEvent} from '../js/ep133/deviceRuntime.js';
import {TE_SYSEX_FILE,TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_SET,TE_SYSEX_FILE_PUT,TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_GET,TE_SYSEX_FILE_GET_TYPE_INIT,TE_SYSEX_FILE_GET_TYPE_DATA} from '../js/ep133/constants.js';

test('disconnected Restore GET DATA does not apply the old stream lock to a new session',async t=>{
  let device,gets=0,dataRequests=0,metadataRequests=0,entered,release,held,disconnectAtData=false;
  const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
  const midi=createFakeEpMidi({onRequest:async({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.of(0,0,0,0,64)};
    if(rawData[0]===TE_SYSEX_FILE_INFO&&held){entered.resolve();await release.promise;}
    if(rawData[0]===TE_SYSEX_FILE_METADATA)metadataRequests++;
    if(rawData[0]===TE_SYSEX_FILE_GET){
      gets++;
      if(rawData[1]===TE_SYSEX_FILE_GET_TYPE_INIT)return{payload:Uint8Array.of(0,0,0,0,0,0,4,0)};
      if(rawData[1]===TE_SYSEX_FILE_GET_TYPE_DATA){
        dataRequests++;
        if(disconnectAtData){
          device.disconnectEp133();
          return{drop:true};
        }
        return{payload:Uint8Array.of(0,0,1,2,3,4)};
      }
    }
    return{};
  }});
  midi.install();
  const pair=await importFilesystemPair();device=pair.device;
  t.after(()=>{device.disconnectEp133();midi.restore();});
  pair.filesystem.resetFileSystemState();
  await device.connectEp133();
  await t.test('scoped readback may not send a write command through the read-only request path',async()=>{
    let checks=0;const before=midi.requests.length;
    for(const payload of [Uint8Array.of(TE_SYSEX_FILE_PUT,0),Uint8Array.of(TE_SYSEX_FILE_DELETE,0,8),
      Uint8Array.of(TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_SET,0,8)]){
      await assert.rejects(device.requestSessionBoundRestoreRead(payload,2000,()=>{checks++;}),/read-only/);
    }
    assert.equal(checks,0);
    assert.equal(midi.requests.length,before);
  });
  for(const name of ['queued GET INIT', 'queued metadata GET']){
    await t.test(name+' rejected after ownership loss and reacquisition',async()=>{
      entered=deferred();release=deferred();held=true;
      let blocker;
      const reading=withFileTransportTransaction(BACKUP_SAMPLE_RESTORE_LABEL,async ops=>{
        await ops.initFileSystem();
        blocker=device.requestRead(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_INFO,0,8));
        return name==='queued GET INIT'?ops.getFileInInitializedSession(8):ops.getFileMetadata(8);
      },{strict:true});
      const rejected=assert.rejects(reading,/session|authority|lease/i);
      await entered.promise;
      dispatchDeviceRuntimeEvent({type:'OWNERSHIP_LOST'});
      dispatchDeviceRuntimeEvent({type:'OWNERSHIP_ACQUIRED'});
      release.resolve();
      await blocker;
      await rejected;
      held=false;
      assert.equal(gets,0);
      assert.equal(metadataRequests,0);
      assert.equal(device.isDeviceUnsafe(),false);
    });
  }
  await t.test('same-session readback retains exact PCM bytes',async()=>{
    const result=await withFileTransportTransaction(BACKUP_SAMPLE_RESTORE_LABEL,ops=>ops.getFile(8),{strict:true});
    assert.deepEqual(result.data,Uint8Array.of(1,2,3,4));
    assert.equal(gets,2);assert.equal(dataRequests,1);
  });
  gets=0;dataRequests=0;disconnectAtData=true;
  await assert.rejects(withFileTransportTransaction(BACKUP_SAMPLE_RESTORE_LABEL,ops=>
    ops.getFile(8),{strict:true}),/disconnect|session|authority/i);
  assert.equal(gets,2);
  assert.equal(dataRequests,1);
  assert.equal(device.isDeviceUnsafe(),false,'stale readback must not leave the replacement session terminally locked');
  await device.connectEp133();
  assert.equal(device.isDeviceUnsafe(),false);
  assert.equal(gets,2,'no new GET from the old transaction');
});
