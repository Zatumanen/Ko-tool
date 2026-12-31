import{proofDevice,runtimeIdentity}from './helpers/recovery-proof.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleTransactionRuntime} from '../js/ep133/sampleTransactionRuntime.js';
import {createMemorySampleRecoveryStore,createSampleRecoveryTransaction} from '../js/ep133/sampleRecovery.js';
import {captureSampleRecoveryOrigin,publishSampleRecoveryEvent,syncDeviceRuntimeRecovery,setDeviceRecoveryRescanHandler} from '../js/ep133/deviceRecoveryRuntimeBridge.js';
import {deviceRuntime} from '../js/ep133/deviceRuntime.js';
import {recoveryConnectionIdentity} from '../js/ep133/deviceRuntimeState.js';
import {hashDeviceIdentity} from '../js/ep133/projectRecovery.js';

const fixtures=new Map();
for(const serial of ['fixture-A','fixture-B'])fixtures.set(serial,await proofDevice({sku:'TE032AS001',metadata:{os_version:'2.5.1',serial}}));
const makeDevice=serial=>fixtures.get(serial);
const current=()=>deviceRuntime.getSnapshot();
let epoch=0,device=makeDevice('fixture-A');
deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});
const scan=async(samples=[])=>syncDeviceRuntimeRecovery({
  runtime:deviceRuntime,deviceInfo:device,listSampleTransactions:async()=>samples,listProjectCheckpoints:async()=>[]
});
const connect=async(next,samples=[])=>{
  if(current().connection.status==='connected')
    deviceRuntime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:++epoch});
  device=next;
  deviceRuntime.dispatch({type:'DEVICE_CONNECTED',connectionEpoch:++epoch,device:{
    sku:device.sku,firmware:device.metadata.os_version,deviceKey:device.metadata.serial,identityVerified:true,recoveryProofAvailable:true
  },recoveryIdentity:recoveryConnectionIdentity(device)});
  await scan(samples);
};
const releaseFixtureBlocker=()=>{
  // Reset only the synthetic runtime for isolation between independent fixture cases.
  const blocker=current().recovery.transaction;
  if(!blocker)return;
  if(current().ownership.status!=='owned')deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});
  deviceRuntime.dispatch({type:'RECOVERY_VERIFIED',connectionEpoch:epoch,source:'sample',transactionId:blocker.id,verification:{classification:'fixture cleanup'}});
  deviceRuntime.dispatch({type:'RECOVERY_ACKNOWLEDGED',connectionEpoch:epoch,source:'sample',transactionId:blocker.id});
};
const newRecord=async(store,origin)=>{
  const transaction=createSampleRecoveryTransaction({device:origin,operation:'delete',slots:[7]});
  await store.saveTransaction(transaction);
  return store.updateTransaction(transaction.id,{status:'requires-recovery',transactionStatus:'requires-recovery',recoveryDetail:{requiresRecovery:true}});
};
const reads=({onMetadata}={})=>({
  listDirectory:async id=>id===0?[{nodeId:1000,fileName:'/sounds',fileType:'folder'}]:[{nodeId:7,fileName:'007',fileSize:2}],
  getFileMetadata:async()=>{await onMetadata?.();return{name:'sample',crc:15};}
});

for(const mode of ['replace','replace with own blocker','same device reconnect']){
  test('sample mutation notification follows its original device: '+mode,async t=>{
    const a=makeDevice('fixture-A'),b=makeDevice('fixture-B');
    releaseFixtureBlocker();await connect(a);
    const mem=createMemorySampleRecoveryStore(),events=[];
    const existing=mode==='replace with own blocker'?await newRecord(mem,b):null;
    let swapped=false,scanPromise;
    const store={...mem,persistent:true,async updateTransaction(id,patch){
      const next=await mem.updateTransaction(id,patch);
      const event=patch.journal?.at(-1);
      if(!swapped&&event?.phase==='MUTATE'&&event.status==='started'){
        swapped=true;
        await connect(mode==='same device reconnect'?a:b,existing?[existing]:[]);
      }
      return next;
    }};
    setDeviceRecoveryRescanHandler(()=>{
      scanPromise=store.listTransactions().then(scan);
      return scanPromise;
    });
    t.after(()=>{setDeviceRecoveryRescanHandler(null);releaseFixtureBlocker();});
    const runtime=createSampleTransactionRuntime({getConnectedDeviceInfo:()=>device,recoveryStore:store,onRecoveryEvent:event=>{
      events.push(event);publishSampleRecoveryEvent(event);
    }});
    await assert.rejects(runtime.run({label:'sample delete transaction',operation:ops=>ops.deleteFile(7),
      fileOps:{deleteFile:async()=>{throw Error('Local veto: no wire send');}}}),/Local veto/);
    await scanPromise;
    const records=await mem.listTransactions();
    const aRecord=records.find(r=>r.device.identityHash===hashDeviceIdentity(a));
    assert.equal(aRecord.status,'requires-recovery');
    if(mode==='same device reconnect'){
      assert.deepEqual(events.map(e=>e.type),['rescan'],'new epoch may request a fresh scan, never retag old required event');
      assert.equal(current().recovery.transaction?.id,aRecord.id,'only fresh matching durable scan can select A blocker');
    }else{
      assert.deepEqual(events,[],'old device is not allowed to install a blocker on B');
      assert.equal(current().recovery.transaction?.id,existing?.id);
      assert.equal(current().status,existing?'recovery-required':'ready');
    }
  });
}

test('old bound bridge callbacks cannot be retagged to a replacement or a same-device new epoch',async t=>{
  releaseFixtureBlocker();const a=makeDevice('fixture-A'),b=makeDevice('fixture-B');
  await connect(a);
  const old=captureSampleRecoveryOrigin(a);
  t.after(releaseFixtureBlocker);
  await connect(b);
  publishSampleRecoveryEvent({type:'required',transactionId:'fixture-A-journal',origin:old});
  assert.equal(current().status,'ready');
  await connect(a);
  deviceRuntime.dispatch({type:'RECOVERY_REQUIRED',connectionEpoch:epoch,source:'sample',transactionId:'fixture-A-journal',reason:'current journal'});
  const report={classification:'old verified state',deviceMutated:false};
  for(const type of ['verified','acknowledged'])
    publishSampleRecoveryEvent({type,transactionId:'fixture-A-journal',origin:old,verification:report});
  assert.equal(current().status,'recovery-required');
  assert.equal(current().recovery.transaction.verified,false);
});

test('verification and explicit acknowledgement are fenced across a changed epoch',async t=>{
  releaseFixtureBlocker();await connect(makeDevice('fixture-A'));
  t.after(releaseFixtureBlocker);
  const a=device,store=createMemorySampleRecoveryStore(),record=await newRecord(store,a),events=[];
  const runtime=createSampleTransactionRuntime({getConnectedDeviceInfo:()=>device,recoveryStore:store,onRecoveryEvent:e=>{
    events.push(e);publishSampleRecoveryEvent(e);
  }});
  await scan([record]);
  await assert.rejects(runtime.verifyTransaction(record.id,reads({onMetadata:()=>connect(a,[record])})),/origin|session|epoch/i);
  assert.equal((await store.getTransaction(record.id)).recoveryDetail?.verification,undefined);
  assert.ok(!events.some(e=>e.type==='verified'));
  await runtime.verifyTransaction(record.id,reads());
  const reviewed=await store.getTransaction(record.id);
  assert.equal(current().recovery.transaction.verified,true);
  await assert.rejects(runtime.acknowledgeTransaction(record.id,reads({onMetadata:()=>connect(a,[reviewed])})),/origin|session|epoch/i);
  assert.equal((await store.getTransaction(record.id)).status,'requires-recovery');
  assert.ok(!events.some(e=>e.type==='acknowledged'));
  assert.equal(current().recovery.transaction?.id,record.id);
});

for(const action of ['verify','acknowledge']){
  test(action+' must recheck the session after the storage wait, before durable update',async t=>{
    releaseFixtureBlocker();const a=makeDevice('fixture-A');await connect(a);
    const mem=createMemorySampleRecoveryStore(),record=await newRecord(mem,a),events=[];
    let delayUpdate=false;
    const store={...mem,async updateTransaction(id,patch,options){
      if(delayUpdate&&patch.recoveryDetail?.verification){
        delayUpdate=false;
        await connect(a,[await mem.getTransaction(id)]);
      }
      return mem.updateTransaction(id,patch,options);
    }};
    const runtime=createSampleTransactionRuntime({getConnectedDeviceInfo:()=>device,recoveryStore:store,onRecoveryEvent:e=>{
      events.push(e);publishSampleRecoveryEvent(e);
    }});
    t.after(releaseFixtureBlocker);
    await scan([record]);
    if(action==='acknowledge')await runtime.verifyTransaction(record.id,reads());
    const before=await mem.getTransaction(record.id);
    events.length=0;delayUpdate=true;
    const operation=action==='verify'?runtime.verifyTransaction(record.id,reads()):runtime.acknowledgeTransaction(record.id,reads());
    await assert.rejects(operation,/origin|session|epoch/i);
    assert.deepEqual(await mem.getTransaction(record.id),before,'stale finalization cannot persist a verification or acknowledgement');
    assert.ok(!events.some(e=>e.type==='verified'||e.type==='acknowledged'));
  });
}

const reacquireOwner=()=>{
  deviceRuntime.dispatch({type:'OWNERSHIP_LOST'});
  deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});
};
const startReadLease=(record,id=91)=>deviceRuntime.dispatch({
  type:'FILE_OPERATION_STARTED',connectionEpoch:epoch,operationId:id,label:'recovery read',mode:'read',sampleRecoveryId:record.id
});
const finishReadLease=()=>{
  const active=current().operation.active;
  if(active)deviceRuntime.dispatch({type:'FILE_OPERATION_FINISHED',connectionEpoch:epoch,operationId:active.id});
};

for(const action of ['verify','acknowledge']){
  for(const boundary of ['ownership lost','ownership reacquired','lease reused']){
    test(action+' cannot persist after '+boundary+' in the same epoch',async t=>{
      finishReadLease();releaseFixtureBlocker();
      deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});
      await connect(makeDevice('fixture-A'));
      const mem=createMemorySampleRecoveryStore(),record=await newRecord(mem,device),events=[];
      let inject=false;
      const store={...mem,async updateTransaction(id,patch,options){
        if(inject&&patch.recoveryDetail?.verification){
          inject=false;
          if(boundary==='ownership lost')deviceRuntime.dispatch({type:'OWNERSHIP_LOST'});
          else if(boundary==='ownership reacquired')reacquireOwner();
          else{finishReadLease();startReadLease(record);} // Same visible ID, different actual operation authority.
        }
        return mem.updateTransaction(id,patch,options);
      }};
      const runtime=createSampleTransactionRuntime({getConnectedDeviceInfo:()=>device,recoveryStore:store,onRecoveryEvent:e=>{
        events.push(e);publishSampleRecoveryEvent(e);
      }});
      t.after(()=>{finishReadLease();deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});releaseFixtureBlocker();});
      await scan([record]);
      if(action==='acknowledge'){
        startReadLease(record);
        await runtime.verifyTransaction(record.id,reads());
        finishReadLease();
      }
      const before=await mem.getTransaction(record.id);
      events.length=0;inject=true;startReadLease(record);
      const pending=action==='verify'?runtime.verifyTransaction(record.id,reads()):runtime.acknowledgeTransaction(record.id,reads());
      await assert.rejects(pending,/origin|session|epoch|authority/i);
      assert.deepEqual(await mem.getTransaction(record.id),before);
      assert.ok(!events.some(e=>e.type==='verified'||e.type==='acknowledged'));
      assert.equal(current().recovery.transaction?.id,record.id);
      assert.equal(current().connection.epoch,epoch);
    });
  }
}

test('reacquisition between directory reads aborts the old Verify before the next FILE request',async t=>{
  finishReadLease();releaseFixtureBlocker();await connect(makeDevice('fixture-A'));
  const store=createMemorySampleRecoveryStore(),record=await newRecord(store,device);
  const runtime=createSampleTransactionRuntime({getConnectedDeviceInfo:()=>device,recoveryStore:store});
  t.after(()=>{finishReadLease();releaseFixtureBlocker();});
  await scan([record]);startReadLease(record);
  let reads=0;
  await assert.rejects(runtime.verifyTransaction(record.id,{
    listDirectory:async id=>{reads++;if(id===0){reacquireOwner();return[{nodeId:1000,fileName:'/sounds',fileType:'folder'}];}return[];},
    getFileMetadata:async()=>{reads++;return{};}
  }),/origin|session|authority/i);
  assert.equal(reads,1);
  assert.equal((await store.getTransaction(record.id)).recoveryDetail?.verification,undefined);
});

test('direct old callbacks cannot acknowledge after same-epoch ownership reacquisition',async t=>{
  finishReadLease();releaseFixtureBlocker();await connect(makeDevice('fixture-A'));
  const store=createMemorySampleRecoveryStore(),record=await newRecord(store,device);
  await scan([record]);startReadLease(record);
  const old=captureSampleRecoveryOrigin(device);
  t.after(()=>{finishReadLease();releaseFixtureBlocker();});
  reacquireOwner();
  publishSampleRecoveryEvent({type:'acknowledged',transactionId:record.id,origin:old,verification:{classification:'old state'}});
  assert.equal(current().recovery.transaction?.id,record.id);
  assert.equal(current().recovery.transaction?.verified,false);
});

test('same-session sample failure installs its own recovery record and preserves a real firmware lock',async()=>{
  releaseFixtureBlocker();await connect(makeDevice('fixture-A'));
  const store=createMemorySampleRecoveryStore(),events=[];
  const runtime=createSampleTransactionRuntime({getConnectedDeviceInfo:()=>device,recoveryStore:store,onRecoveryEvent:e=>{
    events.push(e);publishSampleRecoveryEvent(e);
  }});
  await assert.rejects(runtime.run({label:'sample delete transaction',operation:ops=>ops.deleteFile(7),
    fileOps:{deleteFile:async()=>{
      deviceRuntime.dispatch({type:'DEVICE_MARKED_UNSAFE',connectionEpoch:epoch,reason:'fixture firmware lock'});
      throw Error('guarded mutation interrupted');
    }}}),/interrupted/);
  const [record]=await store.listTransactions();
  assert.equal(events.at(-1)?.type,'required');
  assert.equal(current().recovery.transaction?.id,record.id);
  assert.equal(current().safety.status,'unsafe');
});
