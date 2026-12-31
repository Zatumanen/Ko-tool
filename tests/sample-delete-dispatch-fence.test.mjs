import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleDeleteController} from '../js/ep133/ui/sampleDeleteController.js';
import {createSampleTransactionRuntime} from '../js/ep133/sampleTransactionRuntime.js';
import {createMemorySampleRecoveryStore} from '../js/ep133/sampleRecovery.js';
import {createSampleStore} from '../js/ep133/sampleStore.js';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {withFileTransportTransaction} from '../js/ep133/fileTransport.js';
import {getDeviceRuntimeSnapshot,onDeviceRuntimeChange,dispatchDeviceRuntimeEvent} from '../js/ep133/deviceRuntime.js';
import {
  TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_METADATA,
  TE_SYSEX_FILE_METADATA_GET,TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE_EVENT_FILE_UPDATED,
  TE_MIDI_ID,MIDI_SYSEX_TE
} from '../js/ep133/constants.js';
import {packedLength,packToBuffer} from '../js/ep133/packing.js';

const noop=()=>{};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const item={nodeId:7,fileName:'/sounds/kick',fileType:'file',fileSize:80,isReadable:true,isDeletable:true};
const flags=0x15;
function infoResponse(mask=flags,id=7){
  const data=new Uint8Array(14),view=new DataView(data.buffer);
  view.setUint16(0,id);view.setUint16(2,1000);data[4]=mask;view.setUint32(5,80);data.set(new TextEncoder().encode('kick'),9);
  return data;
}
function metadataResponse(page,metadata){
  const json=new TextEncoder().encode(JSON.stringify(metadata)),data=new Uint8Array(json.length+3);
  new DataView(data.buffer).setUint16(0,page);data.set(json,2);return data;
}
// Accepted FILE_UPDATED without a request ID, as delivered by the fake input.
function emitUpdated(midi){
  const payload=Uint8Array.of(TE_SYSEX_FILE_EVENT_FILE_UPDATED,0,7,3,232,0,0,0,80,107,105,99,107,0);
  const frame=new Uint8Array(11+packedLength(payload.length));
  frame.set([0xf0,...TE_MIDI_ID,0x33,MIDI_SYSEX_TE,0,0,TE_SYSEX_FILE,0]);
  packToBuffer(payload,frame.subarray(10,-1));frame[frame.length-1]=0xf7;midi.input.emit(frame);
}

// No physical MIDI or actual sample storage; fake native output only records frames and replies.
test('DELETE admission follows the originally observed occupant all the way to native send',async t=>{
  let metadata={name:'kick',crc:3},mask=flags,pauseInfo=null;
  const midi=createFakeEpMidi({sku:'TE032AS001',onRequest:async({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.of(0,0,0,2,0)};
    if(rawData[0]===TE_SYSEX_FILE_INFO){
      const id=(rawData[1]<<8)|rawData[2];
      if(id===99&&pauseInfo){pauseInfo.entered.resolve();await pauseInfo.release.promise;}
      return{payload:infoResponse(mask,id)};
    }
    if(rawData[0]===TE_SYSEX_FILE_METADATA&&rawData[1]===TE_SYSEX_FILE_METADATA_GET)
      return{payload:metadataResponse((rawData[4]<<8)|rawData[5],metadata)};
    return{};
  }});
  midi.install();
  const {device,filesystem}=await importFilesystemPair();
  try{
    filesystem.resetFileSystemState();await device.connectEp133();
    for(const scenario of ['genuine sample','FILE_UPDATED between gesture and stopped playback','current file is folder','current delete right withdrawn','replacement during durable journal write',
      'same fingerprint FILE_UPDATED during durable journal write','FILE_UPDATED while native send is queued','ownership lost during durable journal write','ownership lost then reacquired during durable journal write','new connection epoch during durable journal write']){
      await t.test(scenario,async()=>{
        metadata={name:'kick',crc:3};mask=scenario==='current file is folder'?0x16:scenario==='current delete right withdrawn'?0x05:flags;
        const sampleStore=createSampleStore();
        sampleStore.replaceFiles([item]);sampleStore.setMetadata(7,metadata);
        const old=sampleStore.getSlot(7);let seen=0,controller,blocker,openedMutation=false;
        const eventOff=device.onFileEvent(event=>{
          if(event.type!==TE_SYSEX_FILE_EVENT_FILE_UPDATED)return;
          seen++;controller.observeFileEvent?.(event);
          // Simulate reconciliation having already refreshed the canonical slot.
          sampleStore.setMetadata(7,metadata);
        });
        const memory=createMemorySampleRecoveryStore();
        const store={...memory,persistent:true,async updateTransaction(id,patch){
          const next=await memory.updateTransaction(id,patch),event=patch.journal?.at(-1);
          if(event?.phase==='MUTATE'&&event.status==='started'){
            openedMutation=true;
            if(scenario==='replacement during durable journal write'){metadata={name:'kick',crc:9};emitUpdated(midi);}
            if(scenario==='same fingerprint FILE_UPDATED during durable journal write')emitUpdated(midi);
            if(scenario==='new connection epoch during durable journal write'){device.disconnectEp133();await device.connectEp133();}
            if(scenario.startsWith('ownership lost')){
              dispatchDeviceRuntimeEvent({type:'OWNERSHIP_LOST'});
              if(scenario.includes('reacquired'))dispatchDeviceRuntimeEvent({type:'OWNERSHIP_ACQUIRED'});
            }
            if(scenario==='FILE_UPDATED while native send is queued'){
              pauseInfo={entered:deferred(),release:deferred()};
              blocker=device.requestRead(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_INFO,0,99));
              await pauseInfo.entered.promise;
              // Let journal finalization return; DELETE then waits behind INFO.
              setTimeout(()=>{metadata={name:'kick',crc:9};emitUpdated(midi);pauseInfo.release.resolve();},20);
            }
          }
          return next;
        }};
        const runtime=createSampleTransactionRuntime({getConnectedDeviceInfo:device.getConnectedDeviceInfo,recoveryStore:store});
        controller=createSampleDeleteController({
          sampleStore,getSoundsParentId:()=>1000,getSoundsMetadata:()=>({}),
          isConnected:device.isConnected,isSynchronized:()=>true,hasPendingPropertyWrites:()=>false,
          confirmAction:async()=>true,captureBatchSession:()=>device.getDeviceSessionToken(),
          assertBatchSession:token=>assert.equal(token,device.getDeviceSessionToken()),getDeviceSessionToken:device.getDeviceSessionToken,
          getDeviceRuntimeSnapshot,
          setMutating:noop,setGlobalProgress:noop,hideGlobalProgress:noop,waitForMetadataUpdate:noop,
          syncMetadataAfterMutation:noop,assertSlotsDeleted:noop,renderDeviceStats:noop,readDevice:noop,logTechnical:noop,
          withFileTransaction:(label,operation)=>withFileTransportTransaction(label,fileOps=>runtime.run({label,operation,fileOps}),{strict:true})
        });
        const runtimeOff=onDeviceRuntimeChange(state=>controller.observeRuntime?.(state));
        try{
          const start=midi.requests.length;
          const intent=controller.captureDeleteIntent?.([old]);
          if(scenario==='FILE_UPDATED between gesture and stopped playback')emitUpdated(midi);
          const outcome=await controller.deleteSamples([old],intent).then(value=>({value}),error=>({error}));
          await blocker;
          const deletes=midi.requests.slice(start).filter(r=>r.command===TE_SYSEX_FILE&&r.rawData[0]===TE_SYSEX_FILE_DELETE).map(x=>Array.from(x.rawData));
          if(scenario.includes('FILE_UPDATED')||scenario.includes('replacement'))assert.equal(seen,1);
          if(scenario.includes('journal write')||scenario.includes('queued'))assert.equal(openedMutation,true,'exercise actual journal boundary');
          if(scenario==='genuine sample'){
            assert.equal(outcome.value,true);assert.deepEqual(deletes,[[TE_SYSEX_FILE_DELETE,0,7]]);
          }else{
            assert.deepEqual(deletes,[],'never dispatch DELETE against an obsolete intent');
            assert.ok(outcome.error);
          }
        }finally{eventOff();runtimeOff();pauseInfo=null;if(scenario.startsWith('ownership lost'))dispatchDeviceRuntimeEvent({type:'OWNERSHIP_ACQUIRED'});}
      });
    }
  }finally{device.disconnectEp133();midi.restore();}
});
