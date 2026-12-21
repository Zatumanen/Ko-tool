import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {withFileTransportTransaction} from '../js/ep133/fileTransport.js';
import {createSampleStore} from '../js/ep133/sampleStore.js';
import {createSampleRenameController} from '../js/ep133/ui/sampleRenameController.js';
import {
 TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_METADATA,
 TE_SYSEX_FILE_METADATA_SET,TE_SYSEX_FILE_EVENT_FILE_UPDATED
} from '../js/ep133/constants.js';

test('Rename name SET uses the existing first-send veto while the FILE request queue is held',async t=>{
 let unblock,readEntered,handedOff;
 const blocked=new Promise(resolve=>{unblock=resolve;});
 const outerRead=new Promise(resolve=>{readEntered=resolve;});
 const renameHandoff=new Promise(resolve=>{handedOff=resolve;});
 const midi=createFakeEpMidi({onRequest:async({rawData})=>{
  if(rawData[0]===TE_SYSEX_FILE_INFO){readEntered();await blocked;}
  if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.of(0,0,0,0,64)};
  return{}; // passive ACKs only; no sample or emulated device mutation
 }});
 midi.install();
 const {device,filesystem}=await importFilesystemPair();filesystem.resetFileSystemState();
 t.after(()=>{unblock();device.disconnectEp133();midi.restore();});
 await device.connectEp133();
 await withFileTransportTransaction('initialize passive Rename test',ops=>ops.initFileSystem());
 const store=createSampleStore();
 store.replaceFiles([{nodeId:7,fileName:'/sounds/test',fileType:'file',fileSize:4,isWritable:true,isReadable:true}]);
 store.setMetadata(7,{name:'test',crc:7});
 const rename=createSampleRenameController({
  sampleStore:store,isConnected:()=>true,isSynchronized:()=>true,normalizeFileName:value=>value,
  getActiveDeviceProfile:()=>({advancedSampleMetadataWrites:true}),captureBatchSession:()=>1,
  assertBatchSession:session=>assert.equal(session,1),
  withFileTransaction:(_label,operation,options)=>{
   assert.equal(options.strict,true);
   return withFileTransportTransaction('passive guarded Rename transport',ops=>operation({
    setFileMetadata:(id,payload,guard)=>{const result=ops.setFileMetadata(id,payload,guard);handedOff();return result;},
    getFileMetadata:async()=>({name:'replacement name'})
   }));
  }
 });
 const blocker=device.requestRead(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_INFO,0,7));
 await outerRead;
 const changed=rename.rename(store.getSlot(7),'replacement name');
 const observed=assert.rejects(changed,/Sample in this slot changed before the property write was sent/);
 await renameHandoff;
 // Let the FILE lease enqueue the name SET behind the held earlier request.
 await new Promise(resolve=>setImmediate(resolve));
 rename.observeFileEvent({type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:7}});
 unblock();
 await blocker;
 await observed;
 const sets=()=>midi.requests.filter(({command,rawData})=>command===TE_SYSEX_FILE&&
   rawData[0]===TE_SYSEX_FILE_METADATA&&rawData[1]===TE_SYSEX_FILE_METADATA_SET);
 assert.equal(sets().length,0);
 const finishReplacement=rename.beginObservedReplacement(7);
 store.setMetadata(7,{name:'current replacement',crc:8});
 finishReplacement();
 assert.equal(await rename.rename(store.getSlot(7),'replacement name'),'replacement name');
 assert.equal(sets().length,1,'ordinary permitted name metadata uses exactly one SET');
});
