import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleDeleteController} from '../js/ep133/ui/sampleDeleteController.js';
import {createFileEventController} from '../js/ep133/ui/fileEvents.js';
import {buildFileItemFromInfo} from '../js/ep133/ui/fileModel.js';
import {createSampleTransactionRuntime} from '../js/ep133/sampleTransactionRuntime.js';
import {createMemorySampleRecoveryStore} from '../js/ep133/sampleRecovery.js';
import {createSampleStore} from '../js/ep133/sampleStore.js';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {withFileTransportTransaction} from '../js/ep133/fileTransport.js';
import {getDeviceRuntimeSnapshot,onDeviceRuntimeChange} from '../js/ep133/deviceRuntime.js';
import {
  TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_METADATA,
  TE_SYSEX_FILE_METADATA_GET,TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE_EVENT_FILE_MOVED,
  TE_MIDI_ID,MIDI_SYSEX_TE
} from '../js/ep133/constants.js';
import {packedLength,packToBuffer} from '../js/ep133/packing.js';

const noop=()=>{};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const folder={nodeId:1000,fileName:'/sounds',fileType:'folder'};
const item=id=>({nodeId:id,fileName:'/sounds/kick',fileType:'file',fileSize:80,isReadable:true,isDeletable:true});
const metadata={name:'kick',crc:0};
function infoResponse(id=7){
  const data=new Uint8Array(14),view=new DataView(data.buffer);
  view.setUint16(0,id);view.setUint16(2,1000);data[4]=0x15;view.setUint32(5,80);data.set(new TextEncoder().encode('kick'),9);
  return data;
}
function metadataResponse(page){
  const json=new TextEncoder().encode(JSON.stringify(metadata)),data=new Uint8Array(json.length+3);
  new DataView(data.buffer).setUint16(0,page);data.set(json,2);return data;
}
// Accepted unsuppressed FILE_MOVED from 008 to 007.
function emitMoved(midi){
  const payload=Uint8Array.of(TE_SYSEX_FILE_EVENT_FILE_MOVED,0,8,3,232,0,7);
  const frame=new Uint8Array(11+packedLength(payload.length));
  frame.set([0xf0,...TE_MIDI_ID,0x33,MIDI_SYSEX_TE,0,0,TE_SYSEX_FILE,0]);
  packToBuffer(payload,frame.subarray(10,-1));frame[frame.length-1]=0xf7;midi.input.emit(frame);
}

// Production sample store, FILE event reconciler, journal, transport and
// native send using only a synthetic passive MIDI output (no hardware).
test('DELETE must wait for observed MOVE occupant reconciliation before accepting a new gesture',async t=>{
  let holdInfo=null,failMetadataOnce=false;
  const midi=createFakeEpMidi({sku:'TE032AS001',onRequest:async({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.of(0,0,0,2,0)};
    if(rawData[0]===TE_SYSEX_FILE_INFO){
      const id=(rawData[1]<<8)|rawData[2];
      if(id===7&&holdInfo){
        const pending=holdInfo;holdInfo=null;
        pending.entered.resolve();await pending.release.promise;
        if(pending.fail==='info')return{status:3};
        if(pending.fail==='metadata')failMetadataOnce=true;
      }
      return{payload:infoResponse(id)};
    }
    if(rawData[0]===TE_SYSEX_FILE_METADATA&&rawData[1]===TE_SYSEX_FILE_METADATA_GET){
      if(failMetadataOnce){failMetadataOnce=false;return{status:3};}
      return{payload:metadataResponse((rawData[4]<<8)|rawData[5])};
    }
    return{};
  }});
  midi.install();
  const {device,filesystem}=await importFilesystemPair();
  try{
    filesystem.resetFileSystemState();await device.connectEp133();
    for(const fail of [false,'info','metadata']){
      await t.test(fail?'failed ' + fail + ' reconciliation leaves old identity non-actionable':'held reconciliation then identical successor',async()=>{
        const sampleStore=createSampleStore();
        sampleStore.replaceFiles([folder,item(7),item(8)]);
        sampleStore.setSoundsParentId(1000);
        sampleStore.setMetadata(7,metadata);sampleStore.setMetadata(8,metadata);
        let reconciled,seen=0,controller,prompts=0;
        const runtime=createSampleTransactionRuntime({
          getConnectedDeviceInfo:device.getConnectedDeviceInfo,
          recoveryStore:{...createMemorySampleRecoveryStore(),persistent:true}
        });
        const withFileTransaction=(label,operation,{strict=false}={})=>
          withFileTransportTransaction(label,fileOps=>strict?runtime.run({label,operation,fileOps}):operation(fileOps),{strict});
        const events=createFileEventController({
          isConnected:device.isConnected,getDeviceSessionToken:device.getDeviceSessionToken,
          sampleStore,getSoundsParentId:()=>1000,getSoundsMetadata:()=>({}),withFileTransaction,
          fileItemFromInfo:info=>buildFileItemFromInfo(info,sampleStore.getFiles()),
          renderDeviceStats:noop,logTechnical:noop
        });
        controller=createSampleDeleteController({
          sampleStore,getSoundsParentId:()=>1000,getSoundsMetadata:()=>({}),
          isConnected:device.isConnected,isSynchronized:()=>true,hasPendingPropertyWrites:()=>false,
          confirmAction:async()=>{prompts++;return true;},captureBatchSession:()=>device.getDeviceSessionToken(),
          assertBatchSession:token=>assert.equal(token,device.getDeviceSessionToken()),getDeviceSessionToken:device.getDeviceSessionToken,
          getDeviceRuntimeSnapshot,withFileTransaction,
          hasPendingIdentity:id=>events.hasPendingIdentity(id),
          setMutating:noop,setGlobalProgress:noop,hideGlobalProgress:noop,waitForMetadataUpdate:noop,
          syncMetadataAfterMutation:noop,assertSlotsDeleted:noop,renderDeviceStats:noop,readDevice:noop,logTechnical:noop
        });
        const eventOff=device.onFileEvent(event=>{
          if(event.type!==TE_SYSEX_FILE_EVENT_FILE_MOVED)return;
          seen++;controller.observeFileEvent(event);
          reconciled=events.handleFileEvent(event);
        });
        const runtimeOff=onDeviceRuntimeChange(state=>controller.observeRuntime(state));
        try{
          // The old displayed identity may remain captured in the UI when an
          // accepted move replaces it by a same-name/same-CRC successor.
          const old=sampleStore.getSlot(7),oldSource=sampleStore.getSlot(8);
          const pending={entered:deferred(),release:deferred(),fail};
          holdInfo=pending;
          const start=midi.requests.length;
          emitMoved(midi);
          await pending.entered.promise;
          assert.equal(seen,1);
          const originalAttempt=controller.deleteSamples([old]).then(value=>({value}),error=>({error}));
          const sourceAttempt=controller.deleteSamples([oldSource]).then(value=>({value}),error=>({error}));
          try{
            assert.equal(events.hasPendingIdentity(7),true);
            assert.equal(events.hasPendingIdentity(8),true);
          }finally{
            // Old code captures the post-event generation while the prior
            // canonical occupant is still visible, then queues behind FILE_INFO.
            pending.release.resolve();
          }
          await reconciled;
          const result=await originalAttempt,sourceResult=await sourceAttempt;
          const deletes=()=>midi.requests.slice(start).filter(r=>r.command===TE_SYSEX_FILE&&r.rawData[0]===TE_SYSEX_FILE_DELETE).map(x=>Array.from(x.rawData));
          assert.deepEqual(deletes(),[],'an accepted unresolved MOVE must not authorize deletion of its successor');
          assert.ok(result.error||result.value===false,'obsolete destination gesture cannot succeed');
          assert.ok(sourceResult.error||sourceResult.value===false,'obsolete source gesture cannot succeed');
          assert.equal(prompts,0,'do not ask the user to confirm an ambiguous occupant');
          if(fail){
            assert.equal(events.hasPendingIdentity(7),true,'failed authoritative read cannot retire pending destination identity');
            const retry=await controller.deleteSamples([old]).then(value=>({value}),error=>({error}));
            assert.ok(retry.error||retry.value===false);
            assert.deepEqual(deletes(),[],'failed read does not reauthorize the previous occupant');
            assert.equal(prompts,0);
          }else{
            // Authoritatively presented successor is now a valid, NEW gesture.
            assert.equal(events.hasPendingIdentity(7),false);
            assert.equal(events.hasPendingIdentity(8),false);
            const fresh=sampleStore.getSlot(7);
            assert.equal(fresh.meta.crc,0);
            assert.equal(await controller.deleteSamples([fresh]),true);
            assert.equal(prompts,1);
            assert.deepEqual(deletes(),[[TE_SYSEX_FILE_DELETE,0,7]]);
          }
        }finally{eventOff();runtimeOff();}
      });
    }
  }finally{device.disconnectEp133();midi.restore();}
});
