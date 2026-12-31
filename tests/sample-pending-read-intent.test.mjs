import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleStore} from '../js/ep133/sampleStore.js';
import {createFileEventController} from '../js/ep133/ui/fileEvents.js';
import {createSampleReadController} from '../js/ep133/ui/sampleReadController.js';
import {TE_SYSEX_FILE_EVENT_FILE_UPDATED as UPDATE} from '../js/ep133/constants.js';
const noop=()=>{};
function fixture(){
 const store=createSampleStore(),file={nodeId:7,fileName:'/sounds/kick',fileType:'file',fileSize:2,isReadable:true,isPlayable:true};
 store.replaceFiles([file]);store.setMetadata(7,{name:'kick',crc:0});
 let resolve;const held=new Promise(yes=>resolve=yes);
 const events=createFileEventController({isConnected:()=>true,getDeviceSessionToken:()=>1,sampleStore:store,
   getFileInfo:()=>held,fileItemFromInfo:item=>item,getFileMetadata:async()=>({name:'kick',crc:0})});
 const actions=[];
 const reads=createSampleReadController({sampleStore:store,getMemory:()=>({setPreviewing:noop}),isConnected:()=>true,getDeviceSessionToken:()=>1,
   hasPendingIdentity:id=>events.hasPendingIdentity(id),captureBatchSession:()=>1,assertBatchSession:noop,
   startPlayback:async id=>actions.push(['play',id]),stopPlayback:noop,
   getFile:async id=>{actions.push(['read',id]);return{name:'kick',data:Uint8Array.of(0,0)};},getFileMetadata:async()=>({name:'kick',crc:0}),
   createWav:async()=>new Blob(),windowRef:{showSaveFilePicker:async()=>({createWritable:async()=>({write:async()=>actions.push(['save']),close:noop})})},
   setGlobalProgress:noop,hideGlobalProgress:noop,reportError:(m,e)=>actions.push(['error',m,e.message]),setTimeoutFn:()=>1,clearTimeoutFn:noop});
 const reconcile=events.handleFileEvent({type:UPDATE,data:{nodeId:7}});
 return{store,events,actions,reads,finish:async()=>{resolve(file);await reconcile;}};
}
test('preview click during external reconciliation does not play an unpresented successor',async()=>{
 const f=fixture();assert.equal(f.events.hasPendingIdentity(7),true);
 await assert.rejects(f.reads.audition(f.store.getSlot(7)),/identity|reconcil/i);
 assert.deepEqual(f.actions,[]);await f.finish();
 await f.reads.audition(f.store.getSlot(7));assert.deepEqual(f.actions,[['play',7]]);
});
test('download click during external reconciliation does not read or save an unpresented successor',async()=>{
 const f=fixture();assert.equal(f.events.hasPendingIdentity(7),true);
 await assert.rejects(f.reads.downloadOne(f.store.getSlot(7)),/identity|reconcil/i);
 assert.deepEqual(f.actions,[]);await f.finish();
 assert.equal((await f.reads.downloadOne(f.store.getSlot(7))).filename,'kick.wav');
 assert.deepEqual(f.actions,[['read',7],['save']]);
});
test('group download refuses a pending selected member before reading any member',async()=>{
 const f=fixture();f.store.upsertFile({nodeId:8,fileName:'/sounds/hat',fileType:'file',fileSize:2,isReadable:true});
 await assert.rejects(f.reads.downloadMany([f.store.getSlot(8),f.store.getSlot(7)]),/identity|reconcil/i);
 assert.deepEqual(f.actions,[]);await f.finish();
});
