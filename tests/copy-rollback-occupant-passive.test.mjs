import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleStore} from '../js/ep133/sampleStore.js';
import {createSampleCopyController} from '../js/ep133/ui/sampleCopyController.js';
import {createFileEventController} from '../js/ep133/ui/fileEvents.js';
import {TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED} from '../js/ep133/constants.js';

const item=(id,name)=>({nodeId:id,fileName:'/sounds/'+name,fileType:'file',fileSize:4,parentId:1000,isReadable:true,isWritable:true,isDeletable:true});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const original=Uint8Array.of(0,1,2,3);
const other=Uint8Array.of(4,5,6,7);

for(const [alteredSource,observeReplacement,expectCleanup] of [[false,true,false],[true,false,false],[false,false,true],[false,'at-dispatch',false],[false,'changed-pcm',false],[false,'failed-delete',false],[false,'pre-proof-update',false],[false,'wrong-wire',false],[false,'own-add',true],[false,'duplicate-add',false],[false,'mismatched-add',false],[false,'late-add',false],[false,'during-list',false]]){
test(`COPY failure (${alteredSource?'source change':'read error'}, target event ${observeReplacement}) has safe cleanup`,async()=>{
  const store=createSampleStore(),readSecond=deferred(),resumeSecond=deferred(),leaseEnded=deferred();
  store.replaceFiles([item(7,'first'),item(8,'second')]);
  store.setMetadata(7,{name:'first',crc:111});
  store.setMetadata(8,{name:'second',crc:222});
  const intents=[];
  let destinationOccupant='first',releaseEventLookup=false,rollbackReads=false;
  const ops={
    async getFile(id){
      if(id===7||id===10)return{data:id===10&&rollbackReads&&observeReplacement==='changed-pcm'?other:original};
      if(id===8){readSecond.resolve();await resumeSecond.promise;if(!alteredSource)throw new Error('ordinary read refused');return{data:other};}
      if(id===11)return{data:other};
      throw new Error('unexpected passive read '+id);
    },
    async getFileMetadata(id){
      if(id===7)return{name:'first',crc:111};
      if(id===8)return{name:'second',crc:333};
      if(id===10)return{name:'first',crc:555};
      throw new Error('unexpected passive metadata '+id);
    },
    async getFileInfo(id){
      return {...item(id,'wire'),fileName:observeReplacement==='wrong-wire'?'unexpected-wire':'passive-copy'};
    },
    async uploadSampleToSlot({destinationId,onCreated,canDispatchObservedSamplePutInit}){
      // This fixture models the actual native send boundary; no pre-send own ADD.
      assert.equal(canDispatchObservedSamplePutInit(),true);
      intents.push(['put',destinationId]);
      onCreated(destinationId);
      if(destinationId===10&&observeReplacement==='pre-proof-update')
        controller.observeFileEvent?.({type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:10,parentId:1000,fileSize:4,name:'passive-copy'}});
      if(destinationId===10&&observeReplacement==='mismatched-add')
        controller.observeFileEvent({type:TE_SYSEX_FILE_EVENT_FILE_ADDED,data:{nodeId:10,parentId:1001,fileSize:5,name:'different-wire-label'}});
      if(destinationId===10&&['own-add','duplicate-add'].includes(observeReplacement)){
        const event={type:TE_SYSEX_FILE_EVENT_FILE_ADDED,data:{nodeId:10,parentId:1000,fileSize:4,name:'passive-copy'}};
        controller.observeFileEvent?.(event);
        if(observeReplacement==='duplicate-add')controller.observeFileEvent?.(event);
      }
      return destinationId;
    },
    async listDirectory(parent,path){
      assert.deepEqual([parent,path],[1000,'/sounds']);
      if(observeReplacement==='during-list')
        controller.observeFileEvent({type:TE_SYSEX_FILE_EVENT_FILE_ADDED,data:{nodeId:10,parentId:1000,fileSize:4,name:'replacement'}});
      return [];
    },
    async deleteFile(id,options){
      if(observeReplacement==='at-dispatch'){
        destinationOccupant='replacement';
        controller.observeFileEvent?.({type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:10}});
      }
      if(options?.canDispatchObservedCopyRollback?.()===false)throw new Error('Passive queued DELETE veto');
      // Passive output counter; no actual or emulated device storage is mutated.
      intents.push(['delete',id,destinationOccupant]);
      if(observeReplacement==='failed-delete')throw new Error('Passive missing DELETE result');
    }
  };
  const noop=()=>{};
  const controller=createSampleCopyController({
    sampleStore:store,getSoundsParentId:()=>1000,getSoundsMetadata:()=>({free_space_in_bytes:100}),
    getActiveDeviceProfile:()=>({advancedSampleMetadataWrites:true}),isConnected:()=>true,
    withFileTransaction:async(_name,operation,{strict})=>{assert.equal(strict,true);try{return await operation(ops);}finally{leaseEnded.resolve();}},
    captureBatchSession:()=>1,assertBatchSession:session=>assert.equal(session,1),getDeviceSessionToken:()=>1,
    setMutating:noop,setGlobalProgress:noop,hideGlobalProgress:noop,assertSlotsEmpty:noop,
    refreshSoundsRuntimeMetadata:()=>({free_space_in_bytes:100}),prepareSampleTransferMetadata:value=>value,
    createTransferFileName:()=> 'passive-copy',waitForMetadataUpdate:()=>null,syncMetadataAfterMutation:noop,
    fileItemFromInfo:value=>({...value,fileName:'/sounds/'+value.fileName}),prepareSampleLocalMetadata:value=>value,renderDeviceStats:noop,
    readDevice:noop,logTechnical:noop
  });
  const events=createFileEventController({
    isConnected:()=>true,sampleStore:store,getSoundsParentId:()=>1000,
    withFileTransaction:async(_name,operation)=>{
      await leaseEnded.promise;
      releaseEventLookup=true;
      return operation({getFileInfo:async id=>item(id,'replacement'),getFileMetadata:async()=>({name:'replacement',crc:444})});
    },
    fileItemFromInfo:value=>value,logTechnical:noop
  });
  const originals=[store.getSlot(7),store.getSlot(8)];
  const result=controller.copyTransfer([{sourceId:7,targetId:10},{sourceId:8,targetId:11}],
    new Map(originals.map(source=>[source.id,source])),originals).catch(error=>error);
  const preProof=['pre-proof-update','duplicate-add','mismatched-add'].includes(observeReplacement);
  const reached=await Promise.race([readSecond.promise.then(()=>true),result.then(()=>false)]);
  if(preProof&&!reached){
    const outcome=await result;
    assert.match(outcome?.message||'',/COPY destination changed.*010 were not automatically deleted/);
    assert.match(outcome.message,observeReplacement==='duplicate-add'?/FILE_ADDED: repeated matching add/:
      observeReplacement==='mismatched-add'?/FILE_ADDED: mismatch parentId, size, name/:/FILE_UPDATED/);
    assert.doesNotMatch(outcome.message,/different-wire-label/);
    assert.deepEqual(intents,[['put',10]]);
    return;
  }
  assert.equal(reached,true);
  assert.deepEqual(intents,[['put',10]]);
  assert.equal(store.getSlot(10).verification.file,'verified');
  let reconciled=Promise.resolve();
  if(observeReplacement===true){
    destinationOccupant='replacement'; // normal external same-slot change, modeled only as a label
    const event={type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:10}};
    controller.observeFileEvent?.(event); // production runtime invokes this before reconciliation
    reconciled=events.handleFileEvent(event);
    assert.equal(store.getMetadata(10),null,'trusted FILE_UPDATED synchronously invalidates copied metadata');
    assert.equal(releaseEventLookup,false,'authoritative event lookup waits behind the host FILE lease');
  }
  if(observeReplacement==='late-add')
    controller.observeFileEvent({type:TE_SYSEX_FILE_EVENT_FILE_ADDED,data:{nodeId:10,parentId:1000,fileSize:4,name:'passive-copy'}});
  rollbackReads=true;
  resumeSecond.resolve();
  const outcome=await result;
  await reconciled;
  if(alteredSource)assert.match(outcome?.message||'',/COPY source sample changed/);
  else assert.match(outcome?.message||'',/ordinary read refused/);
  assert.deepEqual(intents.filter(x=>x[0]==='delete'),(expectCleanup||['failed-delete','during-list'].includes(observeReplacement))?[['delete',10,'first']]:[]);
  if(expectCleanup)assert.equal(store.getSlot(10).file,null);
  else{
    assert.ok(store.getSlot(10).file);
    assert.match(outcome.message,['failed-delete','during-list'].includes(observeReplacement)?/cleanup was not confirmed for slots 010/i:/010.*not automatically deleted/i);
  }
});
}
