import{proofDevice}from './helpers/recovery-proof.mjs';
const fixtureDevice=await proofDevice({sku:'TE032AS001',metadata:{serial:'SYNTHETIC-RENAME',os_version:'2.5.1'}});
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleStore} from '../js/ep133/sampleStore.js';
import {createSampleRenameController} from '../js/ep133/ui/sampleRenameController.js';
import {createFileEventController} from '../js/ep133/ui/fileEvents.js';
import {createSampleTransactionRuntime} from '../js/ep133/sampleTransactionRuntime.js';
import {createMemorySampleRecoveryStore} from '../js/ep133/sampleRecovery.js';
import {TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_METADATA_UPDATED} from '../js/ep133/constants.js';
const wait=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const file=(nodeId,name)=>({nodeId,fileName:'/sounds/'+name,fileType:'file',fileSize:64,isWritable:true,isReadable:true});

for(const [stage,slotId,eventType,visited] of [
 ['lease',7,TE_SYSEX_FILE_EVENT_FILE_UPDATED,[]],
 ['queue',7,TE_SYSEX_FILE_EVENT_FILE_UPDATED,[]],
 ['readback',7,TE_SYSEX_FILE_EVENT_FILE_UPDATED,[['set',7],['get',7]]],
 ['queue',8,TE_SYSEX_FILE_EVENT_FILE_UPDATED,[['set',7],['get',7]]],
 ['queue',7,TE_SYSEX_FILE_EVENT_METADATA_UPDATED,[['set',7],['get',7]]]
]){
 test(`Rename protects observed occupant changes: ${stage}, slot ${slotId}, event ${eventType}`,async()=>{
  const sampleStore=createSampleStore(),entered=wait(),release=wait(),attempts=[];
  const journal=createMemorySampleRecoveryStore();
  const runtime=createSampleTransactionRuntime({recoveryStore:journal,getConnectedDeviceInfo:()=>fixtureDevice});
  sampleStore.replaceFiles([file(7,'old'),file(8,'other')]);
  sampleStore.setMetadata(7,{name:'old',crc:7000});
  const pause=async point=>{if(stage===point){entered.resolve();await release.promise;}};
  const controller=createSampleRenameController({sampleStore,isConnected:()=>true,isSynchronized:()=>true,
   getActiveDeviceProfile:()=>({advancedSampleMetadataWrites:true}),captureBatchSession:()=>1,
   assertBatchSession:value=>assert.equal(value,1),normalizeFileName:value=>value,
   withFileTransaction:async(label,operation,{strict})=>{
    assert.equal(strict,true);
    await pause('lease');
    return runtime.run({label,operation,fileOps:{
     async setFileMetadata(id,meta,options){
      await pause('queue');
      if(options?.canDispatchObservedProperty?.()===false)throw Error('Sample slot changed before dispatch.');
      assert.equal(meta.name,'new-name');
      attempts.push(['set',id]); // passive counter; no device or simulated output mutation
     },
     async getFileMetadata(id){
      attempts.push(['get',id]);
      await pause('readback');
      return{name:'new-name'};
     }
    }});
   }
  });
  const events=createFileEventController({
   isConnected:()=>true,sampleStore,getSoundsParentId:()=>1000,
   getFileInfo:async id=>file(id,'replacement'),fileItemFromInfo:value=>value,
   getFileMetadata:async()=>({name:'replacement',crc:7001})
  });
  const result=controller.rename(sampleStore.getSlot(7),'new-name').catch(error=>error);
  await entered.promise;
  const event={type:eventType,data:{nodeId:slotId,metadata:{'sound.pitch':1}}};
  controller.observeFileEvent?.(event);
  await events.handleFileEvent(event);
  const replacement=slotId===7&&eventType===TE_SYSEX_FILE_EVENT_FILE_UPDATED;
  if(replacement)assert.equal(sampleStore.getSlot(7).meta.name,'replacement');
  release.resolve();
  const outcome=await result;
  assert.deepEqual(attempts,visited);
  const [entry]=await journal.listTransactions();
  assert.equal(entry.status,replacement?(stage==='lease'?'failed':'requires-recovery'):'succeeded');
  if(replacement){
   assert.match(outcome?.message||'',/sample slot changed/i);
   assert.equal(sampleStore.getSlot(7).meta.name,'replacement');
  }else{
   assert.equal(outcome,'new-name');
   assert.equal(sampleStore.getSlot(7).meta.name,'new-name');
  }
 });
}


for(const duringReconciliation of [false,true]){
 test(`Rename refuses ${duringReconciliation?'submit while replacement loads':'draft captured before replacement'} then accepts a fresh edit`,async()=>{
  const sampleStore=createSampleStore(),entered=wait(),release=wait(),writes=[];
  sampleStore.replaceFiles([file(7,'old')]);
  sampleStore.setMetadata(7,{name:'old',crc:7000});
  let transactions=0;
  const controller=createSampleRenameController({sampleStore,isConnected:()=>true,isSynchronized:()=>true,
   getActiveDeviceProfile:()=>({advancedSampleMetadataWrites:true}),captureBatchSession:()=>1,
   assertBatchSession:value=>assert.equal(value,1),normalizeFileName:value=>value,
   withFileTransaction:async(_label,operation)=>{
    transactions++;
    return operation({
     async setFileMetadata(id,metadata){writes.push([id,metadata.name]);},
     async getFileMetadata(){return{name:writes.at(-1)[1],crc:7001};}
    });
   }
  });
  const old=controller.captureRenameIntent?.(sampleStore.getSlot(7));
  const events=createFileEventController({
   isConnected:()=>true,sampleStore,getSoundsParentId:()=>1000,
   invalidateReplacementProperties:id=>controller.beginObservedReplacement?.(id),
   getFileInfo:async id=>{entered.resolve();await release.promise;return file(id,'replacement');},
   fileItemFromInfo:value=>value,getFileMetadata:async()=>({name:'replacement',crc:7001})
  });
  const event={type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:7}};
  controller.observeFileEvent?.(event);
  const reconciled=events.handleFileEvent(event);
  await entered.promise;
  if(!duringReconciliation){release.resolve();await reconciled;}
  const outcome=await controller.rename(sampleStore.getSlot(7),'old draft',duringReconciliation?undefined:old).catch(error=>error);
  if(duringReconciliation){release.resolve();await reconciled;}
  assert.equal(transactions,0);
  assert.deepEqual(writes,[]);
  assert.match(outcome?.message||'',/sample slot changed/i);
  const current=controller.captureRenameIntent(sampleStore.getSlot(7));
  assert.equal(await controller.rename(sampleStore.getSlot(7),'fresh draft',current),'fresh draft');
  assert.deepEqual(writes,[[7,'fresh draft']]);
 });
}

test('failed external reconciliation is scoped to its session, and skipped own upload does not strand Rename',async()=>{
 const sampleStore=createSampleStore(),writes=[];
 let session=1;
 const controller=createSampleRenameController({
  sampleStore,isConnected:()=>true,isSynchronized:()=>true,
  getActiveDeviceProfile:()=>({advancedSampleMetadataWrites:true}),captureBatchSession:()=>session,
  assertBatchSession:value=>assert.equal(value,session),normalizeFileName:value=>value,
  withFileTransaction:(_label,action)=>action({
   async setFileMetadata(id,value){writes.push([id,value.name]);},
   async getFileMetadata(){return{name:writes.at(-1)[1],crc:7000};}
  })
 });
 sampleStore.replaceFiles([file(7,'old')]);
 sampleStore.setMetadata(7,{name:'old',crc:7000});
 let staleFinish;
 const events=createFileEventController({
  isConnected:()=>true,sampleStore,getSoundsParentId:()=>1000,
  invalidateReplacementProperties:id=>{staleFinish=controller.beginObservedReplacement(id);return staleFinish;},
  getFileInfo:async()=>{throw new Error('ordinary reconciliation failure');},
  fileItemFromInfo:value=>value,logTechnical(){}
 });
 const event={type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:7}};
 controller.observeFileEvent(event);
 await events.handleFileEvent(event);
 assert.throws(()=>controller.captureRenameIntent(sampleStore.getSlot(7)),/replacement.*loading/i);
 session=2;
 sampleStore.replaceFiles([file(7,'rebuilt')]);
 sampleStore.setMetadata(7,{name:'rebuilt',crc:7000});
 const rebuilt=controller.captureRenameIntent(sampleStore.getSlot(7));
 controller.observeFileEvent(event);
 const latestFinish=controller.beginObservedReplacement(7);
 staleFinish();
 assert.throws(()=>controller.captureRenameIntent(sampleStore.getSlot(7)),/replacement.*loading/i);
 latestFinish();
 events.markUploadPending(7);
 const stale=controller.captureRenameIntent(sampleStore.getSlot(7));
 controller.observeFileEvent(event);
 await events.handleFileEvent(event); // known own upload is excluded from external replacement flow
 events.clearUploadPending(7);
 await assert.rejects(controller.rename(sampleStore.getSlot(7),'old draft',stale),/Sample slot changed/);
 await assert.rejects(controller.rename(sampleStore.getSlot(7),'old rebuilt draft',rebuilt),/Sample slot changed/);
 assert.deepEqual(writes,[]);
 const current=controller.captureRenameIntent(sampleStore.getSlot(7));
 assert.equal(await controller.rename(sampleStore.getSlot(7),'current name',current),'current name');
 assert.deepEqual(writes,[[7,'current name']]);
});

test('an ignored own-upload FILE_UPDATED cannot start unresolved external reconciliation',async()=>{
 const sampleStore=createSampleStore();
 sampleStore.replaceFiles([file(7,'uploaded')]);
 sampleStore.setMetadata(7,{name:'uploaded',crc:7000});
 let externalReconciliations=0;
 const controller=createSampleRenameController({
  sampleStore,isConnected:()=>true,isSynchronized:()=>true,getActiveDeviceProfile:()=>({advancedSampleMetadataWrites:true}),
  captureBatchSession:()=>1,assertBatchSession:value=>assert.equal(value,1),normalizeFileName:value=>value,
  withFileTransaction:async(_label,action)=>action({setFileMetadata:async()=>{},getFileMetadata:async()=>({name:'new name',crc:7000})})
 });
 const events=createFileEventController({
  isConnected:()=>true,sampleStore,getSoundsParentId:()=>1000,
  invalidateReplacementProperties:()=>{externalReconciliations++;return ()=>{};}
 });
 events.markUploadPending(7);
 const event={type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:7}};
 controller.observeFileEvent(event);
 await events.handleFileEvent(event);
 events.clearUploadPending(7);
 assert.equal(externalReconciliations,0);
 assert.equal(await controller.rename(sampleStore.getSlot(7),'new name',controller.captureRenameIntent(sampleStore.getSlot(7))),'new name');
});
