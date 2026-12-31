import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleStore} from '../js/ep133/sampleStore.js';
import {createFileEventController} from '../js/ep133/ui/fileEvents.js';
import {createSampleTransferCoordinator} from '../js/ep133/ui/sampleTransferCoordinator.js';
import {
  TE_SYSEX_FILE_EVENT_FILE_ADDED as ADD,TE_SYSEX_FILE_EVENT_FILE_UPDATED as UPDATE,
  TE_SYSEX_FILE_EVENT_FILE_DELETED as DELETE,TE_SYSEX_FILE_EVENT_FILE_MOVED as MOVE,
  TE_SYSEX_FILE_EVENT_METADATA_UPDATED as METADATA
} from '../js/ep133/constants.js';

const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};};
const file=(nodeId,name)=>({nodeId,fileName:'/sounds/'+name,fileType:'file',fileSize:2,isReadable:true,isWritable:true,isDeletable:true,isMovable:true,isPlayable:true});
function fixture(){
  const sampleStore=createSampleStore(),remote=new Map([[7,file(7,'original')]]);
  sampleStore.replaceFiles([...remote.values()]);sampleStore.setMetadata(7,{name:'original'});
  let session='A',hold=null,queued=null;
  const reads=[],logs=[];
  const controller=createFileEventController({
    isConnected:()=>!!session,getDeviceSessionToken:()=>session,sampleStore,
    getSoundsParentId:()=>1000,
    withFileTransaction:async(_,operation)=>{
      if(queued){const wait=queued;queued=null;wait.entered.resolve();await wait.release.promise;}
      return operation({getFileInfo:async id=>{reads.push(['info',id]);return remote.get(id);},
        getFileMetadata:async id=>{
          reads.push(['metadata',id]);
          if(hold?.id===id){const wait=hold;hold=null;wait.entered.resolve();return wait.release.promise;}
          const item=remote.get(id);return item?{name:item.fileName.split('/').pop()}:null;
        }});
    },fileItemFromInfo:item=>item,logTechnical:(...args)=>logs.push(args)
  });
  const wait=id=>hold={id,entered:deferred(),release:deferred()};
  const queue=()=>queued={entered:deferred(),release:deferred()};
  const emit=(type,nodeId,extra={})=>controller.handleFileEvent({type,data:{nodeId,...extra}});
  const set=(id,name)=>remote.set(id,file(id,name));
  const del=id=>{remote.delete(id);return emit(DELETE,id);};
  const move=(src,dst,name)=>{remote.delete(src);set(dst,name);return emit(MOVE,dst,{oldNodeId:src,parentId:1000});};
  const name=id=>sampleStore.getSlot(id)?.file?.name??null;
  return{controller,sampleStore,reads,logs,remote,wait,queue,emit,set,del,move,name,reconnect:()=>{session='B';sampleStore.clear();}};
}

test('a newer FILE_DELETED cannot be undone by stale FILE_UPDATED info when metadata read fails',async()=>{
  const f=fixture(),wait=f.wait(7),old=f.emit(UPDATE,7);
  await wait.entered.promise;await f.del(7);assert.equal(f.name(7),null);
  wait.release.reject(new Error('not found'));await old;
  assert.equal(f.name(7),null);assert.equal(f.sampleStore.countOccupied(),0);
});
test('new occupant survives completion of an older FILE_UPDATED',async()=>{
  const f=fixture(),wait=f.wait(7),old=f.emit(UPDATE,7);
  await wait.entered.promise;f.set(7,'replacement');await f.emit(UPDATE,7);
  wait.release.resolve({name:'original'});await old;
  assert.equal(f.name(7),'replacement');assert.equal(f.sampleStore.getMetadata(7).name,'replacement');
});
test('an event from the previous session cannot repopulate the newly connected library',async()=>{
  const f=fixture(),wait=f.wait(7),old=f.emit(UPDATE,7);
  await wait.entered.promise;f.reconnect();f.set(7,'new device');await f.emit(ADD,7);
  wait.release.resolve({name:'original'});await old;
  assert.equal(f.name(7),'new device');assert.equal(f.sampleStore.getMetadata(7).name,'new device');
});
test('a superseded pending read sends no further INFO/metadata reads after entering the queue',async()=>{
  const f=fixture(),q=f.queue(),old=f.emit(UPDATE,7);
  await q.entered.promise;await f.del(7);q.release.resolve();await old;
  assert.deepEqual(f.reads,[]);assert.equal(f.name(7),null);
});
test('same-session inventory reset invalidates older asynchronous event publication',async()=>{
  const f=fixture(),wait=f.wait(7),old=f.emit(UPDATE,7);
  await wait.entered.promise;f.sampleStore.resetInventory();
  wait.release.resolve({name:'original'});await old;
  assert.equal(f.name(7),null);
});
test('a later DELETE of a MOVE destination prevents resurrection and still retires its vacated source',async()=>{
  const f=fixture(),wait=f.wait(8),moving=f.move(7,8,'moved');
  await wait.entered.promise;await f.del(8);wait.release.reject(new Error('not found'));await moving;
  assert.equal(f.name(7),null);assert.equal(f.name(8),null);
});
test('a later ADD to the old MOVE source preserves the replacement and still publishes the destination',async()=>{
  const f=fixture(),wait=f.wait(8),moving=f.move(7,8,'moved');
  await wait.entered.promise;f.set(7,'new');await f.emit(ADD,7);
  wait.release.resolve({name:'moved'});await moving;
  assert.equal(f.name(7),'new');assert.equal(f.name(8),'moved');
});
test('queued MOVE chain leaves only its latest destination occupied',async()=>{
  const f=fixture(),wait=f.wait(8),moving=f.move(7,8,'moved');
  await wait.entered.promise;await f.move(8,9,'moved');
  wait.release.resolve({name:'moved'});await moving;
  assert.deepEqual([f.name(7),f.name(8),f.name(9)],[null,null,'moved']);
});
test('unrelated event does not invalidate a current external update',async()=>{
  const f=fixture(),wait=f.wait(7);f.set(7,'changed');const old=f.emit(UPDATE,7);
  await wait.entered.promise;f.set(8,'unrelated');await f.emit(ADD,8);
  wait.release.resolve({name:'changed'});await old;
  assert.deepEqual([f.name(7),f.name(8)],['changed','unrelated']);
});
test('suppressed local upload still fences an older external reconciliation',async()=>{
  const f=fixture(),wait=f.wait(7),old=f.emit(UPDATE,7);
  await wait.entered.promise;f.controller.markUploadPending(7);f.set(7,'uploaded');await f.emit(ADD,7);
  f.sampleStore.upsertFile(file(7,'uploaded'));f.sampleStore.setMetadata(7,{name:'uploaded'});
  f.controller.clearUploadPending(7);wait.release.resolve({name:'original'});await old;
  assert.equal(f.name(7),'uploaded');
});

test('suppressed operations in an old session cannot hide valid events in a replacement session',async()=>{
  const f=fixture();f.controller.markUploadPending(7);f.controller.suppressNativeMoveEvent(7,8);
  f.reconnect();f.set(7,'replacement device');await f.emit(ADD,7);
  assert.equal(f.name(7),'replacement device');
  await f.move(7,8,'replacement device');assert.deepEqual([f.name(7),f.name(8)],[null,'replacement device']);
});
test('old native MOVE suppression cleanup cannot clear a newer suppression of the same pair',async()=>{
  const f=fixture(),release=f.controller.suppressNativeMoveEvent(7,8);
  release();f.controller.suppressNativeMoveEvent(7,8);
  await new Promise(resolve=>setTimeout(resolve,1030));
  await f.move(7,8,'moved');assert.deepEqual(f.reads,[]);
});


test('accepted external MOVE retires both previous authorities synchronously, then permits freshly reconciled same-fingerprint successor',async()=>{
  const f=fixture();f.set(8,'original');f.sampleStore.upsertFile(file(8,'original'));f.sampleStore.setMetadata(8,{name:'original'});
  const wait=f.wait(7),moving=f.move(8,7,'original');
  // Before the FILE lease even returns, neither displayed occupant may be
  // captured for a new destructive action. Keep them occupied (not free).
  for(const id of [7,8]){
    const slot=f.sampleStore.getSlot(id);
    assert.ok(slot.file);assert.equal(slot.meta,null);
    assert.equal(f.controller.hasPendingIdentity?.(id),true);
    for(const right of ['isReadable','isWritable','isDeletable','isMovable','isPlayable'])assert.equal(slot.node[right],false);
  }
  await wait.entered.promise;wait.release.resolve({name:'original',crc:0});await moving;
  assert.equal(f.name(8),null);assert.equal(f.controller.hasPendingIdentity(8),false);
  assert.equal(f.controller.hasPendingIdentity(7),false);assert.equal(f.sampleStore.getSlot(7).node.isDeletable,true);
  assert.equal(f.sampleStore.getMetadata(7).crc,0);
});
test('failed MOVE destination metadata read stays pending and disables old rights until a full verified inventory read',async()=>{
  const f=fixture(),wait=f.wait(8),moving=f.move(7,8,'moved');
  await wait.entered.promise;wait.release.reject(new Error('metadata failed'));await moving;
  assert.equal(f.name(8),'moved');assert.equal(f.sampleStore.getSlot(8).node.isDeletable,false);
  assert.equal(f.controller.hasPendingIdentity?.(8),true);
  f.sampleStore.resetInventory();const checkpoint=f.controller.captureInventoryReconciliation();
  f.sampleStore.replaceFiles([file(8,'moved')]);
  f.controller.completeInventoryReconciliation(checkpoint);
  assert.equal(f.controller.hasPendingIdentity(8),true,'LIST alone is not hydrated identity');
  assert.equal(f.sampleStore.getSlot(8).node.isDeletable,false);
  f.sampleStore.resetInventory();const verified=f.controller.captureInventoryReconciliation();
  f.sampleStore.replaceFiles([file(8,'moved')]);f.sampleStore.setMetadata(8,{name:'moved',crc:8});
  f.controller.completeInventoryReconciliation(verified);
  assert.equal(f.controller.hasPendingIdentity(8),false);assert.equal(f.sampleStore.getSlot(8).node.isDeletable,true);
});
test('inventory read cannot release the pending identity of a later observed event',async()=>{
  const f=fixture();const first=f.wait(7),older=f.emit(UPDATE,7);await first.entered.promise;first.release.reject(Error('metadata failed'));await older;
  f.sampleStore.resetInventory();const checkpoint=f.controller.captureInventoryReconciliation();
  f.sampleStore.replaceFiles([file(7,'original')]);f.sampleStore.setMetadata(7,{name:'original',crc:0});
  const latest=f.wait(7),updating=f.emit(UPDATE,7);await latest.entered.promise;
  f.controller.completeInventoryReconciliation(checkpoint);assert.equal(f.controller.hasPendingIdentity(7),true);
  latest.release.resolve({name:'original',crc:0});await updating;assert.equal(f.controller.hasPendingIdentity(7),false);
});


for(const copy of [false,true])test('grouped '+(copy?'COPY':'MOVE')+' rejects any pending source or planned destination before native transaction',async()=>{
  const f=fixture();f.set(8,'readable');await f.emit(ADD,8);
  const calls=[];
  const transfer=createSampleTransferCoordinator({sampleStore:f.sampleStore,getActiveDeviceProfile:()=>({sampleTransfers:true}),
    isConnected:()=>true,isSynchronized:()=>true,getSoundsParentId:()=>1000,
    hasPendingIdentity:id=>f.controller.hasPendingIdentity(id),
    moveTransfer:plan=>calls.push(plan),copyTransfer:plan=>calls.push(plan)});
  const wait=f.wait(7),old=f.emit(UPDATE,7);await wait.entered.promise;
  // Drag starts on verified slot 8, but the selected group also includes
  // slot 7, whose predecessor's file remains displayed as occupied.
  const sources=[f.sampleStore.getSlot(7),f.sampleStore.getSlot(8)];
  await assert.rejects(transfer.transfer(sources,f.sampleStore.getSlot(10),{copy,draggedId:8}),/identity|reconcil/i);
  assert.deepEqual(calls,[]);
  wait.release.resolve({name:'original',crc:0});await old;
  // An accepted ADD can leave an empty destination temporarily pending.
  f.set(9,'arriving');const target=f.wait(9),adding=f.emit(ADD,9);await target.entered.promise;
  await assert.rejects(transfer.transfer(sources,f.sampleStore.getSlot(10),{copy,draggedId:8}),/identity|reconcil/i);
  assert.deepEqual(calls,[]);
  target.release.resolve({name:'arriving',crc:9});await adding;
  const current=[f.sampleStore.getSlot(7),f.sampleStore.getSlot(8)];
  await transfer.transfer(current,f.sampleStore.getSlot(12),{copy,draggedId:8});
  assert.deepEqual(calls,[[{sourceId:7,targetId:11},{sourceId:8,targetId:12}]]);
});


test('metadata notification cannot re-cache a retired pending identity; ordinary metadata events still apply',async()=>{
  const f=fixture(),wait=f.wait(7),updating=f.emit(UPDATE,7);await wait.entered.promise;
  await f.emit(METADATA,7,{metadata:{name:'unresolved',crc:13}});
  assert.equal(f.sampleStore.getMetadata(7),null);
  assert.equal(f.sampleStore.getCachedMetadata(f.sampleStore.getSlot(7)),null);
  assert.equal(f.controller.hasPendingIdentity(7),true);
  wait.release.resolve({name:'original',crc:0});await updating;
  assert.equal(f.controller.hasPendingIdentity(7),false);
  await f.emit(METADATA,7,{metadata:{name:'current',crc:14}});
  assert.deepEqual(f.sampleStore.getMetadata(7),{name:'current',crc:14});
});

test('pending identity reads do not loop when metadata changes again during a fresh GET',async()=>{
  const f=fixture(),first=f.wait(7),updating=f.emit(UPDATE,7);await first.entered.promise;
  await f.emit(METADATA,7,{metadata:{name:'first change'}});
  const second=f.wait(7);first.release.resolve({name:'old'});await second.entered.promise;
  await f.emit(METADATA,7,{metadata:{name:'second change'}});second.release.resolve({name:'first change'});await updating;
  assert.equal(f.controller.hasPendingIdentity(7),true);assert.equal(f.sampleStore.getSlot(7).node.isDeletable,false);
  assert.deepEqual(f.reads,[['info',7],['metadata',7],['metadata',7]]);
});
