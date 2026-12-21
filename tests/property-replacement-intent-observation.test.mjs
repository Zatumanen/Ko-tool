import test from 'node:test';
import assert from 'node:assert/strict';
import{createSampleStore}from '../js/ep133/sampleStore.js';
import{createSamplePropertiesController}from '../js/ep133/ui/samplePropertiesController.js';
import{createFileEventController}from '../js/ep133/ui/fileEvents.js';
import{TE_SYSEX_FILE_EVENT_FILE_UPDATED}from '../js/ep133/constants.js';

const file=(nodeId,name)=>({nodeId,fileName:'/sounds/'+name,fileType:'file',fileSize:64,isWritable:true,isReadable:true});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};

for(const queued of [false,true]){
  test('replacement prevents '+(queued?'queued':'debounced')+' old-slot intent from reaching the mutation callable',async()=>{
    const sampleStore=createSampleStore();
    sampleStore.replaceFiles([file(7,'old'),file(8,'unrelated')]);
    sampleStore.setMetadata(7,{'sound.pitch':4});
    sampleStore.setMetadata(8,{'sound.pitch':0});
    const timers=new Map(),entries=[];
    let nextTimer=1,holdNextLease=queued;
    const queueEntered=deferred(),releaseQueued=deferred();
    const lookupEntered=deferred(),releaseLookup=deferred();
    const captured={};
    const props=createSamplePropertiesController({
      sampleStore,getActiveDeviceProfile:()=>({advancedSampleMetadataWrites:true}),
      isConnected:()=>true,isSynchronized:()=>true,isMetadataHydrating:()=>false,isMutating:()=>false,
      captureBatchSession:()=>1,assertBatchSession:session=>assert.equal(session,1),
      setTimeoutFn:fn=>{const id=nextTimer++;timers.set(id,fn);return id;},
      clearTimeoutFn:id=>timers.delete(id),
      withFileTransaction:async(_name,action,{strict})=>{
        assert.equal(strict,true);
        if(holdNextLease){holdNextLease=false;queueEntered.resolve();await releaseQueued.promise;}
        // Passive callback spy only: no MIDI/FILE transport or even synthetic device mutation.
        return action({
          setFileMetadata:async(id,payload)=>{entries.push([id,payload['sound.pitch']]);captured[id]=payload;},
          getFileMetadata:async id=>captured[id]
        });
      }
    });
    const events=createFileEventController({
      isConnected:()=>true,sampleStore,getSoundsParentId:()=>1000,
      getCurrentPropertySlotId:props.getCurrentSlotId,closeProperties:props.close,
      invalidateReplacementProperties:props.invalidateReplacedSlot,
      getFileInfo:async id=>file(id,'replacement'),
      fileItemFromInfo:item=>item,
      getFileMetadata:async()=>{
        lookupEntered.resolve();
        await releaseLookup.promise;
        return{name:'replacement','sound.pitch':-7};
      }
    });
    props.open(sampleStore.getSlot(7));
    assert.equal(props.getCurrentSlotId(),7);
    props.change(sampleStore.getSlot(7),'sound.pitch',1);
    props.change(sampleStore.getSlot(8),'sound.pitch',1);
    const oldTimer=timers.get(1);
    let outstanding;
    if(queued){outstanding=oldTimer();await queueEntered.promise;}
    const reconciled=events.handleFileEvent({type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:7}});
    await lookupEntered.promise;
    assert.equal(props.getCurrentSlotId(),null);
    props.open(sampleStore.getSlot(7));
    assert.equal(props.getCurrentSlotId(),null,'no defaults or controls before authoritative metadata');
    props.change(sampleStore.getSlot(7),'sound.pitch',1);
    assert.equal(props.getPendingCount(),1,'only unrelated intent remains pending');
    props.open(sampleStore.getSlot(8));
    assert.equal(props.getCurrentSlotId(),8,'unrelated controls remain available');
    if(queued){releaseQueued.resolve();await outstanding;}
    else if(timers.has(1))await timers.get(1)();
    if(timers.has(2))await timers.get(2)();
    assert.deepEqual(entries,[[8,1]]);
    releaseLookup.resolve();
    await reconciled;
    assert.equal(sampleStore.getMetadata(7)['sound.pitch'],-7);
    props.open(sampleStore.getSlot(7));
    assert.equal(props.getCurrentSlotId(),7,'current authoritative metadata makes controls available');
  });
}

test('external replacement preserves already-dispatched readback without publishing it or queuing its old follow-up',async()=>{
  const sampleStore=createSampleStore(),timers=new Map(),mutations=[];
  sampleStore.replaceFiles([file(7,'old')]);
  sampleStore.setMetadata(7,{'sound.pitch':4});
  const sent=deferred(),completed=deferred();
  let timerId=1,verifications=0,observedPitch=4;
  const props=createSamplePropertiesController({
    sampleStore,getActiveDeviceProfile:()=>({advancedSampleMetadataWrites:true}),
    isConnected:()=>true,isSynchronized:()=>true,isMetadataHydrating:()=>false,isMutating:()=>false,
    captureBatchSession:()=>1,assertBatchSession:session=>assert.equal(session,1),
    setTimeoutFn:fn=>{const id=timerId++;timers.set(id,fn);return id;},
    clearTimeoutFn:id=>timers.delete(id),
    withFileTransaction:async(_name,action,{strict})=>{
      assert.equal(strict,true);
      return action({
        setFileMetadata:async(id,payload)=>{
          // Passive test boundary; there is no device, MIDI, or FILE handler to mutate.
          mutations.push([id,payload['sound.pitch']]);
          observedPitch=payload['sound.pitch'];
          if(mutations.length===1){sent.resolve();await completed.promise;}
        },
        getFileMetadata:async()=>{verifications++;return{'sound.pitch':observedPitch};}
      });
    }
  });
  const events=createFileEventController({
    isConnected:()=>true,sampleStore,getSoundsParentId:()=>1000,
    invalidateReplacementProperties:props.invalidateReplacedSlot,
    getFileInfo:async id=>file(id,'replacement'),
    fileItemFromInfo:item=>item,
    getFileMetadata:async()=>({name:'replacement','sound.pitch':-7})
  });
  const runTimer=async id=>{
    const fn=timers.get(id);
    timers.delete(id);
    await fn();
  };
  props.change(sampleStore.getSlot(7),'sound.pitch',1);
  const active=runTimer(1);
  await sent.promise;
  props.change(sampleStore.getSlot(7),'sound.pitch',1);
  await events.handleFileEvent({type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:7}});
  completed.resolve();
  await active;
  assert.equal(verifications,1);
  assert.deepEqual(mutations,[[7,5]]);
  assert.equal(sampleStore.getMetadata(7)['sound.pitch'],-7);
  assert.equal(timers.size,0);
  assert.equal(props.getPendingCount(),0);
  props.change(sampleStore.getSlot(7),'sound.pitch',1);
  await runTimer([...timers.keys()][0]);
  assert.deepEqual(mutations,[[7,5],[7,-6]]);
});

test('an earlier reconciliation or a previous device callback cannot reopen the latest replacement',()=>{
  const sampleStore=createSampleStore();
  sampleStore.replaceFiles([file(7,'current')]);
  const props=createSamplePropertiesController({
    sampleStore,getActiveDeviceProfile:()=>({advancedSampleMetadataWrites:true}),
    isConnected:()=>true,isSynchronized:()=>true,isMetadataHydrating:()=>false,isMutating:()=>false
  });
  const old=props.invalidateReplacedSlot(7);
  const latest=props.invalidateReplacedSlot(7);
  old();
  props.open(sampleStore.getSlot(7));
  assert.equal(props.getCurrentSlotId(),null);
  props.reset(); // device session replacement invalidates old reconciliation callbacks
  const current=props.invalidateReplacedSlot(7);
  latest();
  props.open(sampleStore.getSlot(7));
  assert.equal(props.getCurrentSlotId(),null);
  current();
  props.open(sampleStore.getSlot(7));
  assert.equal(props.getCurrentSlotId(),7);
});

test('property controller retires its dispatch validator after the journal handoff',async()=>{
  const sampleStore=createSampleStore(),entered=deferred(),release=deferred();
  sampleStore.replaceFiles([file(7,'old')]);
  sampleStore.setMetadata(7,{'sound.pitch':4});
  let callback,checks=0,dispatchAttempts=0,readbacks=0;
  const props=createSamplePropertiesController({
    sampleStore,getActiveDeviceProfile:()=>({advancedSampleMetadataWrites:true}),
    isConnected:()=>true,isSynchronized:()=>true,isMetadataHydrating:()=>false,isMutating:()=>false,
    captureBatchSession:()=>1,assertBatchSession:session=>assert.equal(session,1),
    setTimeoutFn:fn=>{callback=fn;return 1;},clearTimeoutFn:()=>{},
    withFileTransaction:(_name,action,{strict})=>{
      assert.equal(strict,true);
      return action({
        async setFileMetadata(_id,_payload,options){
          entered.resolve();
          await release.promise;
          checks++;
          if(options?.canDispatchObservedProperty?.()===false)throw new Error('Passive pre-send veto');
          dispatchAttempts++;
        },
        async getFileMetadata(){readbacks++;return{'sound.pitch':5};}
      });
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
  const running=callback();
  await entered.promise;
  await events.handleFileEvent({type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:7}});
  release.resolve();
  await running;
  assert.deepEqual([checks,dispatchAttempts,readbacks],[1,0,0]);
  assert.equal(sampleStore.getMetadata(7)['sound.pitch'],-7);
});
