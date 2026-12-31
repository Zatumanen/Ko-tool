import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleStore} from '../js/ep133/sampleStore.js';
import {createSampleTransferCoordinator} from '../js/ep133/ui/sampleTransferCoordinator.js';
import {createSampleMoveController} from '../js/ep133/ui/sampleMoveController.js';
import {createFileEventController} from '../js/ep133/ui/fileEvents.js';
import {buildFileItemFromInfo} from '../js/ep133/ui/fileModel.js';
import {createSampleTransactionRuntime} from '../js/ep133/sampleTransactionRuntime.js';
import {createMemorySampleRecoveryStore} from '../js/ep133/sampleRecovery.js';
import {createSampleDependencyGuard} from '../js/ep133/sampleDependencyGuard.js';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {withFileTransportTransaction} from '../js/ep133/fileTransport.js?v=20261001-1';
import {dispatchDeviceRuntimeEvent,getDeviceRuntimeSnapshot,onDeviceRuntimeChange} from '../js/ep133/deviceRuntime.js';
import {
  TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_METADATA,
  TE_SYSEX_FILE_METADATA_GET,TE_SYSEX_FILE_METADATA_SET,TE_SYSEX_FILE_PUT,
  TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE_GET,TE_SYSEX_FILE_MOVED,
  TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_ADDED,
  TE_SYSEX_FILE_EVENT_FILE_MOVED,TE_MIDI_ID,MIDI_SYSEX_TE
} from '../js/ep133/constants.js';
import {packedLength,packToBuffer} from '../js/ep133/packing.js';

const noop=()=>{};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const be16=id=>[id>>8,id&255];
// Malformed values must never become CRC zero by JavaScript coercion.
const malformedSourceCrc=new Map([
  ['malformed fresh source boolean',false],['malformed fresh source whitespace',' '],
  ['malformed fresh source empty array',[]],['malformed fresh source single array',[0]],
  ['malformed fresh source object',{}],['malformed fresh source hexadecimal','0x0'],
  ['malformed fresh source exponent','0e0'],['malformed fresh source fraction',0.5],
  ['malformed fresh source negative',-1],['malformed fresh source overflow',4294967296],
  ['malformed fresh source null',null]
]);
const malformedDestinationCrc=new Map([
  ['malformed destination boolean',false],['malformed destination whitespace',' '],
  ['malformed destination empty array',[]]
]);
const validFreshCrc=new Map([
  ['valid fresh decimal zero','0'],['valid fresh decimal max','4294967295'],
  ['valid fresh integer max',4294967295]
]);
const folder={nodeId:1000,fileName:'/sounds',fileType:'folder'};
const item=id=>({nodeId:id,fileName:'/sounds/kick',fileType:'file',fileSize:80,isReadable:true,isMovable:true,isDeletable:true});
const infoResponse=id=>{const data=new Uint8Array(14),view=new DataView(data.buffer);view.setUint16(0,id);view.setUint16(2,1000);data[4]=0x35;view.setUint32(5,80);data.set(new TextEncoder().encode('kick'),9);return data;};
const metadataResponse=(page,crc=0)=>{const json=new TextEncoder().encode(JSON.stringify({name:'kick',crc})),data=new Uint8Array(json.length+3);new DataView(data.buffer).setUint16(0,page);data.set(json,2);return data;};
function emit(midi,payload){
  const raw=Uint8Array.from(payload),frame=new Uint8Array(11+packedLength(raw.length));
  frame.set([0xf0,...TE_MIDI_ID,0x33,MIDI_SYSEX_TE,0,0,TE_SYSEX_FILE,0]);
  packToBuffer(raw,frame.subarray(10,-1));frame[frame.length-1]=0xf7;midi.input.emit(frame);
}

// Native Fake MIDI only; actual coordinator/lease, journal and event controller.
test('MOVE may only be sent for the original source and empty destination under the captured authority',async t=>{
  let stage,initialized,wire,observed,firstSent,deviceRef,nativeEntered,nativeRelease,rawBlocker;
  const midi=createFakeEpMidi({sku:'TE032AS001',onRequest:async({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INIT){
      if(!initialized){
        initialized=true;
        const id=stage==='target added during INIT'?8:stage==='future target added during INIT'?10:7;
        if(stage==='external matching MOVE before INIT reply'){
          assert.equal(firstSent,false);
          wire.set(8,wire.get(7));wire.delete(7);
          emit(midi,[TE_SYSEX_FILE_EVENT_FILE_MOVED,...be16(7),...be16(1000),...be16(8)]);
        }
        if(stage==='source event while native MOVE queued')
          rawBlocker=deviceRef.requestRead(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_INFO,0,99));
        if(stage.includes('during INIT')&&!stage.includes('ownership')){
          assert.equal(firstSent,false,'test injects the event before native MOVE');
          const type=id===7?TE_SYSEX_FILE_EVENT_FILE_UPDATED:TE_SYSEX_FILE_EVENT_FILE_ADDED;
          wire.set(id,stage==='same-fingerprint source event during INIT'?0:91);
          emit(midi,[type,...be16(id),...be16(1000),0,0,0,80,107,105,99,107,0]);
        }
        if(stage==='ownership changed during INIT'){
          assert.equal(firstSent,false,'test changes owner before native MOVE');
          dispatchDeviceRuntimeEvent({type:'OWNERSHIP_LOST'});
          dispatchDeviceRuntimeEvent({type:'OWNERSHIP_ACQUIRED'});
        }
      }
      return{payload:Uint8Array.of(0,0,0,2,0)};
    }
    if(rawData[0]===TE_SYSEX_FILE_INFO){
      const id=(rawData[1]<<8)|rawData[2];
      if(id===99&&stage==='source event while native MOVE queued'){
        nativeEntered.resolve();await nativeRelease.promise;
      }
      return{payload:infoResponse(id)};
    }
    if(rawData[0]===TE_SYSEX_FILE_METADATA&&rawData[1]===TE_SYSEX_FILE_METADATA_GET){
      const id=(rawData[2]<<8)|rawData[3];
      return{payload:metadataResponse((rawData[4]<<8)|rawData[5],wire.has(id)?wire.get(id):0)};
    }
    if(rawData[0]===TE_SYSEX_FILE_MOVED){
      const oldId=(rawData[1]<<8)|rawData[2],newId=(rawData[5]<<8)|rawData[6];
      firstSent=true;wire.set(newId,malformedDestinationCrc.has(stage)?malformedDestinationCrc.get(stage):wire.get(oldId));wire.delete(oldId);
      emit(midi,[TE_SYSEX_FILE_EVENT_FILE_MOVED,...be16(oldId),...be16(1000),...be16(newId)]);
      if(stage==='external replacement after native MOVE'){
        wire.set(newId,0); // same-fingerprint genuine structural event
        emit(midi,[TE_SYSEX_FILE_EVENT_FILE_UPDATED,...be16(newId),...be16(1000),0,0,0,80,107,105,99,107,0]);
      }
      return{payload:Uint8Array.of(...be16(oldId),...be16(1000),...be16(newId))};
    }
    return{};
  }});
  midi.install();
  const {device,filesystem}=await importFilesystemPair();deviceRef=device;
  try{
    await device.connectEp133();
    for(const mode of ['source changed during INIT','target added during INIT','same-fingerprint source event during INIT',
      'future target added during INIT','ownership changed during INIT','external matching MOVE before INIT reply','source event while native MOVE queued','stale observed intent in FILE scheduler',
      'cached original CRC differs at fresh read','own correlated MOVE notification','unknown original CRC with verified readback',
      'external replacement after native MOVE',...malformedSourceCrc.keys(),...malformedDestinationCrc.keys(),...validFreshCrc.keys()]){
      await t.test(mode,async()=>{
        stage=mode;initialized=false;
        const sourceCrc=malformedSourceCrc.has(mode)?malformedSourceCrc.get(mode):validFreshCrc.has(mode)?validFreshCrc.get(mode):mode==='cached original CRC differs at fresh read'?91:0;
        wire=new Map([[7,sourceCrc],[9,9]]);
        observed=[];firstSent=false;nativeEntered=deferred();nativeRelease=deferred();filesystem.resetFileSystemState();
        const sampleStore=createSampleStore();
        sampleStore.replaceFiles([folder,item(7),item(9)]);sampleStore.setSoundsParentId(1000);
        sampleStore.setMetadata(7,{name:'kick',...(mode==='unknown original CRC with verified readback'||malformedSourceCrc.has(mode)||validFreshCrc.has(mode)?{}:{crc:0})},
          {verification:mode==='cached original CRC differs at fresh read'?'cached':'verified'});
        sampleStore.setMetadata(9,{name:'kick',crc:9});
        const store={...createMemorySampleRecoveryStore(),persistent:true};
        const runtime=createSampleTransactionRuntime({getConnectedDeviceInfo:device.getConnectedDeviceInfo,recoveryStore:store});
        const dependency=createSampleDependencyGuard({getConnectedDeviceInfo:device.getConnectedDeviceInfo});
        const withFileTransaction=(label,operation,{strict=false}={})=>withFileTransportTransaction(label,async fileOps=>{
          if(strict){assert.notEqual(await dependency.assertOperationSafe(fileOps,operation),false);return runtime.run({label,operation,fileOps});}
          return operation(fileOps);
        },{strict});
        const events=createFileEventController({isConnected:device.isConnected,getDeviceSessionToken:device.getDeviceSessionToken,
          sampleStore,getSoundsParentId:()=>1000,getSoundsMetadata:()=>({}),withFileTransaction,
          fileItemFromInfo:info=>buildFileItemFromInfo(info,sampleStore.getFiles()),renderDeviceStats:noop,logTechnical:noop});
        const unsafe=[],move=createSampleMoveController({
          sampleStore,getSoundsParentId:()=>1000,getSoundsMetadata:()=>({}),
          fileItemFromInfo:info=>buildFileItemFromInfo(info,sampleStore.getFiles()),remapCurrentPropertySlot:noop,renderDeviceStats:noop,
          withFileTransaction,captureBatchSession:()=>device.getDeviceSessionToken(),
          assertBatchSession:token=>assert.equal(token,device.getDeviceSessionToken()),getDeviceSessionToken:device.getDeviceSessionToken,
          getDeviceRuntimeSnapshot,hasPendingIdentity:events.hasPendingIdentity,
          isConnected:device.isConnected,setMutating:noop,setGlobalProgress:noop,hideGlobalProgress:noop,
          markDeviceUnsafe:reason=>unsafe.push(reason),suppressNativeMoveEvent:events.suppressNativeMoveEvent,
          clearNativeMoveSuppression:events.clearNativeMoveSuppression,logTechnical:noop
        });
        const coordinator=createSampleTransferCoordinator({sampleStore,getActiveDeviceProfile:()=>({name:'EP133',sampleTransfers:true}),
          isConnected:device.isConnected,isSynchronized:()=>true,getSoundsParentId:()=>1000,hasPendingPropertyWrites:()=>false,
          hasPendingIdentity:events.hasPendingIdentity,moveTransfer:move.nativeMoveTransfer});
        const deliveries=[];
        const offEvent=device.onFileEvent(event=>{
          move.observeFileEvent?.(event);
          deliveries.push(events.handleFileEvent(event));
          observed.push(event.type);
        });
        const offRuntime=onDeviceRuntimeChange(state=>move.observeRuntime?.(state));
        try{
          const start=midi.requests.length;
          const queued=mode==='stale observed intent in FILE scheduler';
          let blocker,hold;
          if(queued){
            const entered=deferred();hold=deferred();
            blocker=withFileTransportTransaction('fixture held FILE lease',async()=>{entered.resolve();await hold.promise;});
            await entered.promise;
          }
          const ids=mode==='future target added during INIT'?[7,9]:[7];
          const operation=coordinator.transfer(ids.map(id=>sampleStore.getSlot(id)),sampleStore.getSlot(8),{copy:false,draggedId:7})
            .then(value=>({value}),error=>({error}));
          if(mode==='source event while native MOVE queued'){
            await nativeEntered.promise;await new Promise(r=>setImmediate(r));
            assert.equal(firstSent,false);
            emit(midi,[TE_SYSEX_FILE_EVENT_FILE_UPDATED,...be16(7),...be16(1000),0,0,0,80,107,105,99,107,0]);
            nativeRelease.resolve();await rawBlocker;
          }
          if(queued){
            // Same displayed fingerprint; a queued intent must not adopt a newer observation.
            emit(midi,[TE_SYSEX_FILE_EVENT_FILE_UPDATED,...be16(7),...be16(1000),0,0,0,80,107,105,99,107,0]);
            hold.resolve();await blocker;
          }
          const outcome=await operation;
          await Promise.all(deliveries);
          const moves=midi.requests.slice(start).filter(r=>r.command===TE_SYSEX_FILE&&r.rawData[0]===TE_SYSEX_FILE_MOVED)
            .map(r=>[...r.rawData]);
          const unsafeOtherMutations=midi.requests.slice(start).filter(r=>r.command===TE_SYSEX_FILE&&
            (r.rawData[0]===TE_SYSEX_FILE_DELETE||r.rawData[0]===TE_SYSEX_FILE_PUT||
             (r.rawData[0]===TE_SYSEX_FILE_METADATA&&r.rawData[1]===TE_SYSEX_FILE_METADATA_SET)));
          assert.deepEqual(unsafeOtherMutations,[],'no automatic DELETE/PUT/metadata write as MOVE rollback');
          if(mode==='own correlated MOVE notification'||mode==='unknown original CRC with verified readback'||validFreshCrc.has(mode)){
            assert.deepEqual(outcome.value,{targetIds:[8]});
            assert.deepEqual(moves,[[12,0,7,3,232,0,8]]);
            assert.ok(observed.includes(TE_SYSEX_FILE_EVENT_FILE_MOVED));
            assert.equal(sampleStore.getSlot(7).file,null);
            assert.equal(sampleStore.getMetadata(8).crc,sourceCrc);
            assert.deepEqual(unsafe,[]);
          }else if(malformedDestinationCrc.has(mode)){
            assert.deepEqual(moves,[[12,0,7,3,232,0,8]],'only one native MOVE; no reverse');
            assert.match(outcome.error?.message||'',/CRC verification failed/);
            assert.equal(unsafe.length,1);
            const records=await store.listTransactions();
            assert.equal(records.length,1);
            assert.equal(records[0].status,'requires-recovery','dispatched MOVE stays durably uncertain');
            assert.notEqual(sampleStore.getSlot(8).verification?.metadata,'verified');
          }else if(mode==='external replacement after native MOVE'){
            assert.deepEqual(moves,[[12,0,7,3,232,0,8]]);
            assert.ok(outcome.error,'post-dispatch conflicting replacement must not be reported as verified MOVE');
            assert.ok(unsafe.length||((await store.listTransactions())[0]?.status==='requires-recovery'));
            assert.equal(sampleStore.getMetadata(8)?.crc,0,'authoritatively reconciled successor may have identical CRC');
          }else{
            assert.ok(outcome.error,'stale MOVE intent or invalid source CRC cannot succeed');
            if(malformedSourceCrc.has(mode))assert.match(outcome.error.message,/CRC is unavailable/);
            assert.deepEqual(moves,[],'no stale native MOVE may be sent');
            assert.equal(firstSent,false);
            assert.deepEqual(unsafe,[],'a pre-dispatch veto must not create a terminal unsafe lock');
          }
        }finally{offEvent();offRuntime();}
      });
    }
    await t.test('guarded native MOVE rejects any non-MOVE command without accessing its predicate',async()=>{
      assert.equal(typeof device.requestObservedSampleMove,'function');
      const start=midi.requests.length;let calls=0;
      for(const payload of [
        Uint8Array.of(TE_SYSEX_FILE_MOVED,0,7),Uint8Array.of(TE_SYSEX_FILE_DELETE,0,7),
        Uint8Array.of(TE_SYSEX_FILE_PUT,0),Uint8Array.of(TE_SYSEX_FILE_GET,0),
        Uint8Array.of(TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_SET,0,7)
      ])await assert.rejects(device.requestObservedSampleMove(payload,2000,()=>{calls++;return true;}),/FILE_MOVE/);
      assert.equal(calls,0);assert.equal(midi.requests.length,start);
    });
  }finally{device.disconnectEp133();midi.restore();}
});
