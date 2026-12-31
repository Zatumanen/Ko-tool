import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {createSampleTransactionRuntime} from '../js/ep133/sampleTransactionRuntime.js';
import {createMemorySampleRecoveryStore,createSampleRecoveryTransaction} from '../js/ep133/sampleRecovery.js';
import {withSampleRecoveryRead} from '../js/ep133/fileTransport.js?v=20261001-1';
import {deviceRuntime} from '../js/ep133/deviceRuntime.js';
import {syncDeviceRuntimeRecovery,publishSampleRecoveryEvent} from '../js/ep133/deviceRecoveryRuntimeBridge.js';
import {
  TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_LIST,TE_SYSEX_FILE_METADATA,
  TE_SYSEX_FILE_METADATA_GET,TE_SYSEX_FILE_METADATA_SET,TE_SYSEX_FILE_METADATA_SET_PAGED,
  TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_GET,TE_SYSEX_FILE_PUT,TE_SYSEX_FILE_DELETE,
  TE_SYSEX_FILE_MOVED,TE_SYSEX_FILE_PLAYBACK
} from '../js/ep133/constants.js';

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const nextTurn=()=>new Promise(resolve=>setImmediate(resolve));
const text=value=>[...new TextEncoder().encode(value)];
const rootPage=Uint8Array.of(0,0,3,232,6,0,0,0,0,...text('sounds'),0);
const samplesPage=Uint8Array.of(0,0,0,7,5,0,0,0,4,...text('kick'),0);
const initResponse=Uint8Array.of(0,0,0,2,0);

// Real scheduler, FILE native send path and Recovery runtime; passive fake
// native MIDI port only, no user records or physical EP access.
test('sample Recovery native reads remain bound to the original authority for every FILE page',async t=>{
  let stage=null,injected=false,afterLoss=[],holdInfo=false,entered,release;
  const invalidate=(reacquired=false)=>{
    injected=true;
    deviceRuntime.dispatch({type:'OWNERSHIP_LOST'});
    if(reacquired)deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});
  };
  const maybeLose=(at)=>{if(!injected&&(stage===at||stage===at+'-reacquired'))invalidate(stage.endsWith('-reacquired'));};
  const fake=createFakeEpMidi({sku:'TE032AS001',onRequest:async({rawData})=>{
    if(injected)afterLoss.push([...rawData]);
    const sub=rawData[0];
    if(sub===TE_SYSEX_FILE_INIT){maybeLose('init');return{payload:initResponse};}
    if(sub===TE_SYSEX_FILE_INFO&&holdInfo){entered.resolve();await release.promise;return{};}
    if(sub===TE_SYSEX_FILE_LIST){
      const page=(rawData[1]<<8)|rawData[2],node=(rawData[3]<<8)|rawData[4];
      if(page===0){
        maybeLose(node===0?'root-list':'samples-list');
        return{payload:node===0?rootPage:samplesPage};
      }
      return{payload:Uint8Array.of(page>>8,page&255)};
    }
    if(sub===TE_SYSEX_FILE_METADATA&&rawData[1]===TE_SYSEX_FILE_METADATA_GET){
      const page=(rawData[4]<<8)|rawData[5];
      if(page===0){maybeLose('metadata');return{payload:Uint8Array.of(0,0,...text('{"name":"kick",'))};}
      return{payload:Uint8Array.of(0,1,...text('"crc":123}'),0)};
    }
    return{};
  }});
  fake.install();
  const {device,filesystem}=await importFilesystemPair();
  try{
    filesystem.resetFileSystemState();await device.connectEp133();
    const store=createMemorySampleRecoveryStore(),info=device.getConnectedDeviceInfo();
    const tx=createSampleRecoveryTransaction({device:info,operation:'delete',slots:[7]});
    await store.saveTransaction(tx);
    await store.updateTransaction(tx.id,{status:'requires-recovery',transactionStatus:'requires-recovery'});
    await syncDeviceRuntimeRecovery({runtime:deviceRuntime,deviceInfo:info,listSampleTransactions:()=>store.listTransactions(),listProjectCheckpoints:async()=>[]});
    const events=[];
    let bridge=false;
    const runtime=createSampleTransactionRuntime({
      getConnectedDeviceInfo:device.getConnectedDeviceInfo,recoveryStore:store,
      onRecoveryEvent:event=>{events.push(event.type);if(bridge)publishSampleRecoveryEvent(event);}
    });
    const restoreOwner=()=>{if(deviceRuntime.getSnapshot().ownership.status!=='owned')deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});};
    for(const mode of ['init','root-list','root-list-reacquired','samples-list','metadata','metadata-reacquired']){
      await t.test('reject after authority loss during '+mode,async()=>{
        stage=mode;injected=false;afterLoss=[];events.length=0;
        filesystem.resetFileSystemState();
        const before=await store.getTransaction(tx.id);
        try{
          await assert.rejects(withSampleRecoveryRead(tx.id,ops=>runtime.verifyTransaction(tx.id,ops)),/origin|session|authority/i);
          assert.equal(injected,true,'exercise native page boundary');
          assert.deepEqual(afterLoss,[],'no subsequent native request may escape authority loss');
          assert.deepEqual(await store.getTransaction(tx.id),before);
          assert.deepEqual(events,[]);
        }finally{restoreOwner();}
      });
    }
    await t.test('queued native INIT cannot dispatch after ownership is lost then regained',async()=>{
      stage=null;injected=false;afterLoss=[];events.length=0;
      filesystem.resetFileSystemState();
      entered=deferred();release=deferred();holdInfo=true;
      const reading=deferred(),before=await store.getTransaction(tx.id);
      let blocker;
      const outcome=withSampleRecoveryRead(tx.id,ops=>{
        blocker=device.requestRead(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_INFO,0,99));
        return runtime.verifyTransaction(tx.id,{
          listDirectory:(...args)=>{reading.resolve();return ops.listDirectory(...args);},
          getFileMetadata:ops.getFileMetadata
        });
      }).then(value=>({value}),error=>({error}));
      await entered.promise;await reading.promise;await nextTurn();
      invalidate(true);release.resolve();
      try{
        await blocker;
        assert.ok((await outcome).error);
        assert.deepEqual(afterLoss,[],'native queue must recheck the original authority immediately before send');
        assert.deepEqual(await store.getTransaction(tx.id),before);
        assert.deepEqual(events,[]);
      }finally{holdInfo=false;restoreOwner();}
    });
    await t.test('a Recovery click queued in the FILE scheduler cannot acquire a replacement ownership generation',async()=>{
      stage=null;injected=false;afterLoss=[];events.length=0;
      filesystem.resetFileSystemState();
      const entered=deferred(),release=deferred(),before=await store.getTransaction(tx.id);
      const blocker=withSampleRecoveryRead(tx.id,async()=>{entered.resolve();await release.promise;});
      await entered.promise;
      const queued=withSampleRecoveryRead(tx.id,ops=>runtime.verifyTransaction(tx.id,ops)).then(value=>({value}),error=>({error}));
      invalidate(true);release.resolve();
      await blocker;
      const result=await queued;
      assert.ok(result.error,'discard old user action rather than adopting the new owner');
      assert.deepEqual(afterLoss,[]);
      assert.deepEqual(await store.getTransaction(tx.id),before);
      assert.deepEqual(events,[]);
    });
    await t.test('the scoped read path is not a new GET/INFO or mutation capability',async()=>{
      assert.equal(typeof device.requestSessionBoundRecoveryRead,'function');
      const start=fake.requests.length;
      let checks=0;
      for(const payload of [
        Uint8Array.of(TE_SYSEX_FILE_GET,0),Uint8Array.of(TE_SYSEX_FILE_INFO,0,7),
        Uint8Array.of(TE_SYSEX_FILE_PUT,0),Uint8Array.of(TE_SYSEX_FILE_DELETE,0,7),
        Uint8Array.of(TE_SYSEX_FILE_MOVED,0,7),Uint8Array.of(TE_SYSEX_FILE_PLAYBACK,1,0,7),
        Uint8Array.of(TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_SET,0,7),
        Uint8Array.of(TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_SET_PAGED,0,7)
      ])await assert.rejects(device.requestSessionBoundRecoveryRead(payload,2000,()=>{checks++;}),/read-only/);
      assert.equal(checks,0);assert.equal(fake.requests.length,start);
    });
    await t.test('stable multi-page Verify and ACK preserve the read-only success route',async()=>{
      stage=null;injected=false;afterLoss=[];events.length=0;
      filesystem.resetFileSystemState();bridge=true;
      const start=fake.requests.length;
      const verified=await withSampleRecoveryRead(tx.id,ops=>{
        assert.deepEqual(Object.keys(ops).sort(),['getFileMetadata','listDirectory']);
        return runtime.verifyTransaction(tx.id,ops);
      });
      assert.equal(verified.recoveryDetail.verification.affectedSlots[0].crc,123);
      assert.equal(verified.recoveryDetail.verification.deviceMutated,false);
      assert.equal(verified.status,'requires-recovery');
      const ack=await withSampleRecoveryRead(tx.id,ops=>runtime.acknowledgeTransaction(tx.id,ops));
      assert.equal(ack.status,'acknowledged');
      assert.deepEqual(events.filter(type=>type==='verified'||type==='acknowledged'),['verified','acknowledged']);
      const requests=fake.requests.slice(start).map(x=>x.rawData);
      assert.ok(requests.every(raw=>raw[0]===TE_SYSEX_FILE_INIT||raw[0]===TE_SYSEX_FILE_LIST||
        (raw[0]===TE_SYSEX_FILE_METADATA&&raw[1]===TE_SYSEX_FILE_METADATA_GET)));
      assert.ok(requests.filter(raw=>raw[0]===TE_SYSEX_FILE_METADATA&&raw[4]===0&&raw[5]===1).length===2);
    });
  }finally{device.disconnectEp133();fake.restore();}
});
