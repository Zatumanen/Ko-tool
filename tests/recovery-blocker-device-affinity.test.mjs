import{proofDevice,runtimeIdentity}from './helpers/recovery-proof.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi} from './helpers/fake-ep-midi.mjs';
import {createMemorySampleRecoveryStore,createSampleRecoveryTransaction} from '../js/ep133/sampleRecovery.js';
import {hashDeviceIdentity} from '../js/ep133/projectRecovery.js';
import {syncDeviceRuntimeRecovery} from '../js/ep133/deviceRecoveryRuntimeBridge.js';
import {createDeviceRuntimeState,recoveryConnectionIdentity} from '../js/ep133/deviceRuntimeState.js';
import {deviceRuntime} from '../js/ep133/deviceRuntime.js';
import * as device from '../js/ep133/device.js?v=20261001-1';

const makeInfo=serial=>({sku:'TE032AS006',metadata:{os_version:'2.5.1',serial}});
const fixtureA=await proofDevice(makeInfo('FAKE-EP-A'));
const fixtureB=await proofDevice(makeInfo('FAKE-EP-B'));
const scanWith=(runtime,info,samples,projects=[])=>syncDeviceRuntimeRecovery({runtime,deviceInfo:info,listSampleTransactions:async()=>samples,listProjectCheckpoints:async()=>projects});
async function record(store,info,createdAt){
  const pending=createSampleRecoveryTransaction({device:info,operation:'delete',slots:[7],createdAt});
  await store.saveTransaction(pending);
  return store.updateTransaction(pending.id,{status:'requires-recovery',transactionStatus:'requires-recovery',recoveryDetail:{requiresRecovery:true,reason:'uncertain synthetic sample deletion'}});
}

test('actual Fake MIDI GREET isolates an existing A blocker from B and restores A lock on reattach',async t=>{
  const midiA=createFakeEpMidi({sku:fixtureA.sku,serial:fixtureA.metadata.serial});
  const midiB=createFakeEpMidi({sku:fixtureB.sku,serial:fixtureB.metadata.serial});
  const store=createMemorySampleRecoveryStore();
  const a=await record(store,fixtureA,'2026-12-31T00:00:00Z');
  const original=await store.getTransaction(a.id);
  midiA.install();
  let hydration;
  const unsubscribe=device.onConnectionChange(({connected,device:connectedInfo})=>{
    if(connected){
      hydration=syncDeviceRuntimeRecovery({runtime:deviceRuntime,deviceInfo:connectedInfo,listSampleTransactions:()=>store.listTransactions(),listProjectCheckpoints:async()=>[]});
      hydration.catch(()=>{});
    }
  });
  const connect=async()=>{
    deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});
    const info=await device.connectEp133();
    await hydration;
    return info;
  };
  const switchTo=async midi=>{
    device.disconnectEp133();
    deviceRuntime.dispatch({type:'OWNERSHIP_LOST'});
    // Web MIDI may reuse port identifiers; the GREET identity must distinguish devices.
    midiA.access.inputs.clear();midiA.access.outputs.clear();
    midiA.access.inputs.set(midi.input.id,midi.input);midiA.access.outputs.set(midi.output.id,midi.output);
    const connecting=connect();
    return connecting;
  };
  t.after(()=>{unsubscribe?.();device.disconnectEp133();midiA.restore();});
  await connect();
  assert.equal(deviceRuntime.getSnapshot().recovery.transaction.id,a.id);
  const aEpoch=deviceRuntime.getSnapshot().connection.epoch;
  await switchTo(midiB);
  const onB=deviceRuntime.getSnapshot();
  assert.equal(onB.connection.device.deviceKey,'fake-ep-output');
  assert.equal(onB.recovery.hydrated,true);
  assert.equal(onB.status,'ready','B has its own completed empty scan; A remains unresolved in the local journal');
  assert.equal(onB.recovery.transaction,null);
  assert.throws(()=>deviceRuntime.dispatch({type:'RECOVERY_VERIFIED',connectionEpoch:aEpoch,transactionId:a.id,source:'sample'}),/stale connection epoch/i);
  assert.throws(()=>deviceRuntime.dispatch({type:'RECOVERY_VERIFIED',connectionEpoch:onB.connection.epoch,transactionId:a.id,source:'sample'}),/recovery transaction/i);
  assert.deepEqual(await store.getTransaction(a.id),original);
  await switchTo(midiA);
  assert.equal(deviceRuntime.getSnapshot().status,'recovery-required');
  assert.equal(deviceRuntime.getSnapshot().recovery.transaction.id,a.id);
  assert.equal(deviceRuntime.getSnapshot().recovery.transaction.verified,false);
  assert.deepEqual(await store.getTransaction(a.id),original);
  const b=await record(store,fixtureB,'2026-12-31T00:01:00Z');
  await switchTo(midiB);
  assert.equal(deviceRuntime.getSnapshot().recovery.transaction.id,b.id,'B own blocker must not conflict with A active record');
  assert.equal(deviceRuntime.getSnapshot().status,'recovery-required');
  assert.deepEqual(await store.getTransaction(a.id),original);
  await switchTo(midiA);
  assert.equal(deviceRuntime.getSnapshot().recovery.transaction.id,a.id);
});

function connectRuntime(runtime,epoch,info){
  runtime.dispatch({type:'OWNERSHIP_ACQUIRED'});
  runtime.dispatch({type:'DEVICE_CONNECTED',connectionEpoch:epoch,device:{sku:info.sku,firmware:info.metadata.os_version,deviceKey:'reused-port',identityVerified:true,recoveryProofAvailable:!!info.recoveryIdentityProof},recoveryIdentity:recoveryConnectionIdentity(info)});
}

test('generic operation blocker must not be discarded or rebound to B journal',async()=>{
  const runtime=createDeviceRuntimeState();
  connectRuntime(runtime,1,fixtureA);
  await scanWith(runtime,fixtureA,[]);
  runtime.dispatch({type:'FILE_OPERATION_STARTED',connectionEpoch:1,operationId:71,label:'uncertain synthetic mutation',mode:'mutation'});
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:2});
  assert.equal(runtime.getSnapshot().recovery.transaction.id,'operation:71');
  connectRuntime(runtime,2,fixtureB);
  const store=createMemorySampleRecoveryStore(),b=await record(store,fixtureB,'2026-12-31T00:01:00Z');
  await scanWith(runtime,fixtureB,[b]);
  assert.equal(runtime.getSnapshot().recovery.transaction.id,b.id);
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:3});
  connectRuntime(runtime,3,fixtureA);
  await scanWith(runtime,fixtureA,[b]);
  assert.equal(runtime.getSnapshot().status,'recovery-required');
  assert.equal(runtime.getSnapshot().recovery.transaction.id,'operation:71','an unresolved generic operation without a journal cannot silently disappear');
});


test('B cannot become ready while its own recovery scan is pending',async()=>{
  const runtime=createDeviceRuntimeState(),store=createMemorySampleRecoveryStore(),a=await record(store,fixtureA,'2026-12-31T00:02:00Z');
  connectRuntime(runtime,1,fixtureA);await scanWith(runtime,fixtureA,[a]);
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:2});
  connectRuntime(runtime,2,fixtureB);
  let release;const deferred=new Promise(resolve=>{release=resolve;});
  const hydration=syncDeviceRuntimeRecovery({runtime,deviceInfo:fixtureB,listSampleTransactions:async()=>{await deferred;return[a];},listProjectCheckpoints:async()=>[]});
  assert.equal(runtime.getSnapshot().recovery.hydrated,false);
  assert.throws(()=>runtime.assertCanStartFileOperation({mode:'mutation'}));
  release();await hydration;
  assert.equal(runtime.getSnapshot().status,'ready');
  assert.equal(runtime.getSnapshot().recovery.transaction,null);
});

test('stale same-epoch ownership scan cannot unlock the reacquired session',async()=>{
  const runtime=createDeviceRuntimeState();connectRuntime(runtime,1,fixtureA);
  let release;const deferred=new Promise(resolve=>{release=resolve;});
  const hydration=syncDeviceRuntimeRecovery({runtime,deviceInfo:fixtureA,listSampleTransactions:async()=>{await deferred;return[];},listProjectCheckpoints:async()=>[]});
  runtime.dispatch({type:'OWNERSHIP_LOST'});runtime.dispatch({type:'OWNERSHIP_ACQUIRED'});
  release();await assert.rejects(hydration,/owner|authority/i);
  assert.equal(runtime.getSnapshot().recovery.hydrated,false);
  assert.throws(()=>runtime.assertCanStartFileOperation({mode:'mutation'}));
  await scanWith(runtime,fixtureA,[]);assert.equal(runtime.getSnapshot().status,'ready');
});

test('unknown identity and changed firmware cannot inherit a different active recovery lock',async()=>{
  const runtime=createDeviceRuntimeState(),store=createMemorySampleRecoveryStore(),a=await record(store,fixtureA,'2026-12-31T00:03:00Z');
  connectRuntime(runtime,1,fixtureA);await scanWith(runtime,fixtureA,[a]);
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:2});
  const unknown=makeInfo('');connectRuntime(runtime,2,unknown);
  await assert.rejects(scanWith(runtime,unknown,[a]),/identity|origin|authority/i);
  assert.throws(()=>runtime.assertCanStartFileOperation({mode:'mutation'}));
  assert.throws(()=>runtime.assertCanStartFileOperation({mode:'read',sampleRecoveryId:a.id}));
  assert.throws(()=>runtime.dispatch({type:'RECOVERY_VERIFIED',connectionEpoch:2,source:'sample',transactionId:a.id,verification:{classification:'fixture'}}),/identity|origin|authority/i);
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:3});
  const changed=await proofDevice({...fixtureA,metadata:{...fixtureA.metadata,os_version:'2.6.1'}});connectRuntime(runtime,3,changed);
  await assert.rejects(scanWith(runtime,changed,[a]),/identity|firmware|authority/i);
  assert.throws(()=>runtime.assertCanStartFileOperation({mode:'mutation'}));
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:4});
  connectRuntime(runtime,4,fixtureA);await scanWith(runtime,fixtureA,[a]);
  assert.equal(runtime.getSnapshot().recovery.transaction.id,a.id);
  assert.equal(runtime.getSnapshot().recovery.hydrated,true);
  assert.doesNotThrow(()=>runtime.assertCanStartFileOperation({mode:'read',sampleRecoveryId:a.id}));
  assert.equal(JSON.stringify(runtime.getSnapshot()).includes(fixtureA.metadata.serial),false);
});

test('unknown B cannot bypass a parked A lock after a separately hydrated B connection',async()=>{
  const runtime=createDeviceRuntimeState(),store=createMemorySampleRecoveryStore(),a=await record(store,fixtureA,'2026-12-31T00:04:00Z');
  connectRuntime(runtime,1,fixtureA);await scanWith(runtime,fixtureA,[a]);
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:2});connectRuntime(runtime,2,fixtureB);
  await scanWith(runtime,fixtureB,[a]);assert.equal(runtime.getSnapshot().status,'ready');
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:3});
  const unknown=makeInfo('');connectRuntime(runtime,3,unknown);
  await assert.rejects(scanWith(runtime,unknown,[a]),/identity|origin|authority/i);
  assert.throws(()=>runtime.assertCanStartFileOperation({mode:'mutation'}));
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:4});connectRuntime(runtime,4,fixtureA);
  await scanWith(runtime,fixtureA,[a]);assert.equal(runtime.getSnapshot().recovery.transaction.id,a.id);
});

test('terminal unsafe firmware lock is never parked or cleared by distinct identity',async()=>{
  const runtime=createDeviceRuntimeState(),store=createMemorySampleRecoveryStore(),a=await record(store,fixtureA,'2026-12-31T00:05:00Z');
  connectRuntime(runtime,1,fixtureA);await scanWith(runtime,fixtureA,[a]);
  runtime.dispatch({type:'FIRMWARE_DEBUG_DETECTED',connectionEpoch:1,reason:'synthetic unsafe firmware'});
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:2});connectRuntime(runtime,2,fixtureB);
  try{await scanWith(runtime,fixtureB,[a]);}catch{}
  assert.equal(runtime.getSnapshot().safety.status,'unsafe');
  assert.throws(()=>runtime.assertCanStartFileOperation({mode:'mutation'}));
});

test('a scan calling with former A identity on B cannot publish B hydration',async()=>{
  const runtime=createDeviceRuntimeState();connectRuntime(runtime,1,fixtureA);
  await scanWith(runtime,fixtureA,[]);
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:2});connectRuntime(runtime,2,fixtureB);
  await assert.rejects(scanWith(runtime,fixtureA,[]),/identity|origin|authority/i);
  assert.equal(runtime.getSnapshot().recovery.hydrated,false);
  assert.throws(()=>runtime.assertCanStartFileOperation({mode:'mutation'}));
});


test('strong distinct serial with a colliding legacy hash does not inherit A recovery authority',async()=>{
  const aInfo=await proofDevice(makeInfo('COLLISION-GVFSTXICO5XN')),bInfo=await proofDevice(makeInfo('COLLISION-ESOIAIZ7L8PK'));
  assert.notEqual(aInfo.metadata.serial,bInfo.metadata.serial);
  assert.equal(hashDeviceIdentity(aInfo),hashDeviceIdentity(bInfo));
  const store=createMemorySampleRecoveryStore(),a=await record(store,aInfo,'2026-12-31T00:06:00Z');
  const runtime=createDeviceRuntimeState();connectRuntime(runtime,1,aInfo);await scanWith(runtime,aInfo,[a]);
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:2});connectRuntime(runtime,2,bInfo);
  await scanWith(runtime,bInfo,[a]);
  assert.equal(runtime.getSnapshot().recovery.transaction,null);
  assert.equal(runtime.getSnapshot().status,'ready');
  assert.throws(()=>runtime.dispatch({type:'RECOVERY_VERIFIED',connectionEpoch:2,source:'sample',transactionId:a.id}),/recovery transaction/i);
  assert.doesNotThrow(()=>runtime.assertCanStartFileOperation({mode:'mutation'}));
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:3});connectRuntime(runtime,3,aInfo);
  await scanWith(runtime,aInfo,[a]);assert.equal(runtime.getSnapshot().recovery.transaction.id,a.id);
});


test('a same-port reconnect without any verified unit identity cannot start or resume a mutation',async()=>{
  const runtime=createDeviceRuntimeState(),unknown=makeInfo('');connectRuntime(runtime,1,unknown);
  await scanWith(runtime,unknown,[]);
  assert.throws(()=>runtime.dispatch({type:'FILE_OPERATION_STARTED',connectionEpoch:1,operationId:71,label:'uncertain synthetic mutation',mode:'mutation'}));
  assert.doesNotThrow(()=>runtime.assertCanStartFileOperation({mode:'read'}));
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:2});connectRuntime(runtime,2,unknown);
  await scanWith(runtime,unknown,[]);
  assert.equal(runtime.getSnapshot().recovery.transaction,null);
  assert.throws(()=>runtime.assertCanStartFileOperation({mode:'mutation'}));
  assert.throws(()=>runtime.dispatch({type:'RECOVERY_VERIFIED',connectionEpoch:2,source:'operation',transactionId:'operation:71',verification:{classification:'fixture'}}),/identity|origin|authority/i);
});

test('strong parked A and current C are independent despite a legacy collision; a legacy record still blocks',async()=>{
  const aInfo=await proofDevice(makeInfo('COLLISION-GVFSTXICO5XN')),cInfo=await proofDevice(makeInfo('COLLISION-ESOIAIZ7L8PK'));
  assert.equal(hashDeviceIdentity(aInfo),hashDeviceIdentity(cInfo));
  const store=createMemorySampleRecoveryStore(),a=await record(store,aInfo,'2026-12-31T00:07:00Z');
  const runtime=createDeviceRuntimeState();connectRuntime(runtime,1,aInfo);await scanWith(runtime,aInfo,[a]);
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:2});connectRuntime(runtime,2,fixtureB);
  await scanWith(runtime,fixtureB,[a]);assert.equal(runtime.getSnapshot().status,'ready');
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:3});connectRuntime(runtime,3,cInfo);
  await scanWith(runtime,cInfo,[a]);
  assert.equal(runtime.getSnapshot().recovery.transaction,null);
  assert.equal(runtime.getSnapshot().status,'ready');
  assert.throws(()=>runtime.dispatch({type:'RECOVERY_VERIFIED',connectionEpoch:3,source:'sample',transactionId:a.id}),/recovery transaction/i);
  runtime.dispatch({type:'DEVICE_DISCONNECTED',connectionEpoch:4});connectRuntime(runtime,4,aInfo);
  await scanWith(runtime,aInfo,[a]);assert.equal(runtime.getSnapshot().recovery.transaction.id,a.id);
});
