import{proofDevice}from './helpers/recovery-proof.mjs';
const fixtureDevice=await proofDevice({sku:'TE032AS001',metadata:{serial:'PASSIVE-FIXTURE',os_version:'2.5.1'}});
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleStore} from '../js/ep133/sampleStore.js';
import {createSamplePropertiesController} from '../js/ep133/ui/samplePropertiesController.js';
import {createFileEventController} from '../js/ep133/ui/fileEvents.js';
import {createMemorySampleRecoveryStore} from '../js/ep133/sampleRecovery.js';
import {createSampleTransactionRuntime} from '../js/ep133/sampleTransactionRuntime.js';
import {TE_SYSEX_FILE_EVENT_FILE_UPDATED} from '../js/ep133/constants.js';

const file=(nodeId,name)=>({nodeId,fileName:'/sounds/'+name,fileType:'file',fileSize:64,isWritable:true,isReadable:true});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};

for(const [stage,replacement,status,enteredSetter,sends] of [
  ['PRECHECK',7,'failed',0,0],
  ['PRECHECK',8,'succeeded',1,1],
  ['MUTATE',7,'requires-recovery',1,0]
]){
  test(`replacement of slot ${replacement} during ${stage} ends as ${status} without pretending success`,async()=>{
    const store=createMemorySampleRecoveryStore(),sampleStore=createSampleStore();
    const entered=deferred(),release=deferred(),recoveryEvents=[];
    sampleStore.replaceFiles([file(7,'original'),file(8,'other')]);
    sampleStore.setMetadata(7,{'sound.pitch':4});
    sampleStore.setMetadata(8,{'sound.pitch':0});
    let timer,holds=0,writerCalls=0,outputCalls=0,readbackCalls=0,transactionError=null;
    const runtime=createSampleTransactionRuntime({
      getConnectedDeviceInfo:()=>fixtureDevice,
      recoveryStore:{
        ...store,
        async updateTransaction(id,patch){
          const event=patch.journal?.at(-1);
          if(!holds&&event?.phase===stage&&event.status===(stage==='PRECHECK'?'completed':'started')){
            holds++;entered.resolve();await release.promise;
          }
          return store.updateTransaction(id,patch);
        }
      },
      onRecoveryEvent:event=>recoveryEvents.push(event)
    });
    const props=createSamplePropertiesController({
      sampleStore,getActiveDeviceProfile:()=>({advancedSampleMetadataWrites:true}),
      isConnected:()=>true,isSynchronized:()=>true,isMetadataHydrating:()=>false,isMutating:()=>false,
      captureBatchSession:()=>1,assertBatchSession:session=>assert.equal(session,1),
      setTimeoutFn:fn=>{timer=fn;return 1;},clearTimeoutFn:()=>{},
      withFileTransaction:(label,operation,{strict})=>{
        assert.equal(strict,true);
        return runtime.run({label,operation,fileOps:{
          async setFileMetadata(id,payload,{canDispatchObservedProperty}){
            writerCalls++;
            assert.equal(id,7);assert.equal(payload['sound.pitch'],5);
            if(!canDispatchObservedProperty())throw new Error('Passive local pre-send veto');
            outputCalls++; // counter only; never invokes native transport or alters a device
          },
          async getFileMetadata(){readbackCalls++;return{'sound.pitch':5};}
        }}).catch(error=>{transactionError=error;throw error;});
      }
    });
    const events=createFileEventController({
      isConnected:()=>true,sampleStore,getSoundsParentId:()=>1000,
      invalidateReplacementProperties:props.invalidateReplacedSlot,
      getFileInfo:async id=>file(id,'replacement'),
      fileItemFromInfo:item=>item,
      getFileMetadata:async()=>({name:'replacement','sound.pitch':-7})
    });
    props.change(sampleStore.getSlot(7),'sound.pitch',1);
    const outstanding=timer();
    await entered.promise;
    assert.equal((await store.listTransactions())[0].journal.some(event=>event.phase==='MUTATE'),false);
    await events.handleFileEvent({type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:replacement}});
    assert.equal(sampleStore.getMetadata(replacement)['sound.pitch'],-7);
    assert.equal(outputCalls,0);
    release.resolve();
    await outstanding;
    const [record]=await store.listTransactions();
    assert.equal(outputCalls,sends);
    assert.equal(record.status,status);
    assert.equal(record.journal.some(event=>event.phase==='MUTATE'),enteredSetter===1);
    assert.deepEqual([writerCalls,outputCalls,readbackCalls],[enteredSetter,sends,sends]);
    assert.equal(recoveryEvents.length,status==='requires-recovery'?1:0);
    assert.equal(record.recoveryDetail?.requiresRecovery===true,status==='requires-recovery');
    if(status==='succeeded')assert.equal(transactionError,null);
    else assert.match(transactionError?.message,/veto|changed before/i);
    assert.equal(sampleStore.getMetadata(7)['sound.pitch'],replacement===7?-7:5);
  });
}

test('a later pre-MUTATE veto does not erase recovery for an earlier completed write',async()=>{
  const store=createMemorySampleRecoveryStore(),calls=[],recoveryEvents=[];
  const runtime=createSampleTransactionRuntime({
    getConnectedDeviceInfo:()=>fixtureDevice,
    recoveryStore:store,onRecoveryEvent:event=>recoveryEvents.push(event)
  });
  await assert.rejects(runtime.run({
    label:'sample property write',
    async operation(ops){
      await ops.setFileMetadata(7,{'sound.pitch':1});
      await ops.setFileMetadata(8,{'sound.pitch':2},{canDispatchObservedProperty:()=>false});
    },
    fileOps:{async setFileMetadata(id,_metadata,options){
      calls.push(id);
      if(options?.canDispatchObservedProperty?.()===false)throw new Error('Passive local pre-send veto');
    }}
  }),/veto|changed before/i);
  const [record]=await store.listTransactions();
  assert.deepEqual(calls,[7]);
  assert.equal(record.status,'requires-recovery');
  assert.equal(recoveryEvents.length,1);
  assert.deepEqual([...new Set(record.journal.filter(event=>event.phase==='MUTATE').map(event=>event.detail.slotId))],[7]);
});
