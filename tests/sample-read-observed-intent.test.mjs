import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleStore} from '../js/ep133/sampleStore.js';
import {createFileEventController} from '../js/ep133/ui/fileEvents.js';
import {createSampleReadController} from '../js/ep133/ui/sampleReadController.js';
import {createFakeEpMidi,importFilesystemPair,waitFor} from './helpers/fake-ep-midi.mjs';
import {
 TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_PLAYBACK,TE_SYSEX_FILE_PLAYBACK_START,TE_SYSEX_FILE_PLAYBACK_STOP,
 TE_SYSEX_FILE_EVENT_FILE_UPDATED as UPDATE
} from '../js/ep133/constants.js';
const noop=()=>{};
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};};
const flush=()=>new Promise(r=>setImmediate(r));
function fixture({device,filesystem}={}){
 const store=createSampleStore();const file=(id,name)=>({nodeId:id,fileName:'/sounds/'+name,fileType:'file',fileSize:2,isReadable:true,isPlayable:true});
 const meta=name=>({name,crc:15});
 const remote=new Map([[7,file(7,'kick')],[8,file(8,'snare')]]);store.replaceFiles([...remote.values()]);for(const [id,f] of remote)store.setMetadata(id,meta(f.fileName.split('/').pop()));
 const readEvents={getFileInfo:async id=>remote.get(id),getFileMetadata:async id=>meta(remote.get(id).fileName.split('/').pop())};
 const identity={isConnected:device?.isConnected??(()=>true),getDeviceSessionToken:device?.getDeviceSessionToken??(()=>1)};
 const events=createFileEventController({...identity,sampleStore:store,...readEvents,fileItemFromInfo:item=>item,
  ...(filesystem?{withFileTransaction:(label,op)=>filesystem.withFileTransaction(label,()=>op(readEvents))}:{})});
 const update=(id,name)=>{remote.set(id,file(id,name));return events.handleFileEvent({type:UPDATE,data:{nodeId:id}});};
 const options={...identity,sampleStore:store,hasPendingIdentity:events.hasPendingIdentity,captureObservedIdentity:events.captureObservedIdentity,
  getMemory:()=>null,setTimeoutFn:()=>1,clearTimeoutFn:noop,setGlobalProgress:noop,hideGlobalProgress:noop};
 return{store,remote,events,options,update,readEvents};
}

test('native scheduler-queued preview does not dispatch START after accepted slot change; fresh presentation works',async t=>{
 const {device,filesystem}=await importFilesystemPair(),sent=[];let f;
 const fake=createFakeEpMidi({sku:'TE032AS001',onRequest:({command,rawData})=>{
  if(command!==TE_SYSEX_FILE)return{};
  if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.of(0,0,0,0,64)};
  if(rawData[0]===TE_SYSEX_FILE_PLAYBACK){sent.push({action:rawData[1],nodeId:(rawData[2]<<8)|rawData[3],pending:f.events.hasPendingIdentity(7)});return{};}
  throw Error('unexpected fixture FILE command '+rawData[0]);
 }});fake.install();t.after(()=>{device.disconnectEp133();fake.restore();});await device.connectEp133();
 f=fixture({device,filesystem});
 const entered=deferred(),held=deferred(),block=filesystem.withFileTransaction('fixture held FILE read',async()=>{entered.resolve();await held.promise;});await entered.promise;
 const previews=[],errors=[];let queued=false;const read=createSampleReadController({...f.options,getMemory:()=>({setPreviewing:id=>previews.push(id)}),
  startPlayback:(...args)=>{queued=true;return filesystem.startPlayback(...args);},stopPlayback:filesystem.stopPlayback,reportError:(m,e)=>errors.push(e.message)});
 const preview=read.audition(f.store.getSlot(7));await waitFor(()=>queued);assert.equal(sent.length,0);
 const reconcile=f.update(7,'kick');assert.equal(f.events.hasPendingIdentity(7),true);
 held.resolve();await Promise.all([block,preview,reconcile]);
 assert.deepEqual(sent,[]);assert.equal(read.getPlayingNodeId(),null);assert.match(errors[0],/changed|identity/i);
 await read.audition(f.store.getSlot(7));assert.deepEqual(sent,[{action:TE_SYSEX_FILE_PLAYBACK_START,nodeId:7,pending:false}]);
 await read.stopPreview();assert.equal(sent.at(-1).action,TE_SYSEX_FILE_PLAYBACK_STOP);
});

for(const replacement of ['replacement','kick'])test('queued preview after prior ACK cannot start a replaced occupant even when fully reconciled: '+replacement,async()=>{
 const f=fixture(),ack=deferred(),actions=[];
 const read=createSampleReadController({...f.options,startPlayback:async id=>{actions.push(['start',id,f.store.getSlot(id).file.name]);if(id===8)await ack.promise;},
  stopPlayback:async id=>actions.push(['stop',id]),reportError:(m,e)=>actions.push(['error',e.message])});
 const first=read.audition(f.store.getSlot(8));await flush();const second=read.audition(f.store.getSlot(7));
 await f.update(7,replacement);assert.equal(f.events.hasPendingIdentity(7),false);ack.resolve();await Promise.all([first,second]);
 assert.deepEqual(actions.slice(0,2),[['start',8,'snare'],['stop',8]]);assert.equal(actions.length,3);assert.equal(actions[2][0],'error');
 await read.audition(f.store.getSlot(7));assert.deepEqual(actions.at(-1),['start',7,replacement]);
});

for(const replacement of ['replacement','snare'])test('group download keeps completed WAV and refuses an obsolete later selected occupant: '+replacement,async()=>{
 const f=fixture(),gate=deferred(),writing=deferred(),reads=[],saves=[],observers=new Set();let conversion=0;
 const read=createSampleReadController({...f.options,captureBatchSession:()=>1,assertBatchSession:noop,onFileEvent:fn=>{observers.add(fn);return()=>observers.delete(fn);},
  getFile:async id=>{const name=f.remote.get(id).fileName.split('/').pop();reads.push([id,name]);return{name,data:Uint8Array.of(0,0)};},getFileMetadata:f.readEvents.getFileMetadata,
  createWav:async()=>{if(++conversion===1){writing.resolve();await gate.promise;}return new Blob();},windowRef:{},
  documentRef:{body:{appendChild:noop},createElement:()=>({click(){saves.push(this.download);},remove:noop})},urlApi:{createObjectURL:()=> 'blob:fixture',revokeObjectURL:noop}});
 const batch=read.downloadMany([f.store.getSlot(7),f.store.getSlot(8)]);const settled=batch.then(()=>null,e=>e);await writing.promise;
 const notification={type:UPDATE,data:{nodeId:8}};for(const listener of observers)listener(notification);await f.update(8,replacement);gate.resolve();
 const error=await settled;assert.match(error?.message||'',/1 of 2.*slot 008.*changed/i);assert.deepEqual(reads,[[7,'kick']]);assert.deepEqual(saves,['kick.wav']);
 await read.downloadMany([f.store.getSlot(8)]);assert.deepEqual(reads.at(-1),[8,replacement]);assert.deepEqual(saves.at(-1),replacement+'.wav');
});
