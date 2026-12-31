import{proofDevice,runtimeIdentity}from './helpers/recovery-proof.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import{createDeviceRuntimeState}from '../js/ep133/deviceRuntimeState.js';
import{syncDeviceRuntimeRecovery}from '../js/ep133/deviceRecoveryRuntimeBridge.js';

const deviceInfo=await proofDevice({sku:'TE032AS001',metadata:{os_version:'2.5.1',serial:'LOCAL-ONLY'}});
const connectRuntime=runtime=>{
  runtime.dispatch({type:'OWNERSHIP_ACQUIRED'});
  runtime.dispatch({
    type:'DEVICE_CONNECTED',
    connectionEpoch:1,
    device:{sku:'TE032AS001',firmware:'2.5.1',deviceKey:'test-device',identityVerified:true,recoveryProofAvailable:true},recoveryIdentity:runtimeIdentity(deviceInfo)
  });
};

test('failed local recovery scan blocks FILE admission instead of leaving hydration wait pending',async()=>{
  const runtime=createDeviceRuntimeState();
  connectRuntime(runtime);

  await assert.rejects(
    syncDeviceRuntimeRecovery({
      runtime,
      deviceInfo,
      listSampleTransactions:async()=>{throw new Error('recovery store unavailable');},
      listProjectCheckpoints:async()=>[]
    }),
    /recovery store unavailable/
  );

  const snapshot=runtime.getSnapshot();
  assert.equal(snapshot.recovery.hydrated,false);
  assert.equal(snapshot.safety.status,'blocked');
  assert.equal(snapshot.status,'blocked');
  assert.match(snapshot.safety.reason||'',/recovery scan/i);
  assert.throws(
    ()=>runtime.assertCanStartFileOperation({mode:'read'}),
    error=>error?.code==='EP_DEVICE_RUNTIME_OPERATION_BLOCKED'
  );
});

import{hashDeviceIdentity}from '../js/ep133/projectRecovery.js';

const identityHash=hashDeviceIdentity(deviceInfo);
for(const source of ['sample','project']){
  for(const [label,records] of [
    ['malformed collection',null],
    ['missing identity',[{id:'journal',status:'requires-recovery'}]],
    ['invalid identity',[{id:'journal',device:{identityHash:'invalid'},status:'requires-recovery'}]],
    ['missing ID',[{device:{identityHash,sku:deviceInfo.sku,firmware:deviceInfo.metadata.os_version,identityProof:{...deviceInfo.recoveryIdentityProof}},status:'requires-recovery'}]]
  ]){
    test(source+' recovery scan fails closed on '+label,async()=>{
      const runtime=createDeviceRuntimeState();
      connectRuntime(runtime);
      await assert.rejects(syncDeviceRuntimeRecovery({runtime,deviceInfo,
        listSampleTransactions:async()=>source==='sample'?records:[],
        listProjectCheckpoints:async()=>source==='project'?records:[]
      }),/recovery/i);
      assert.equal(runtime.getSnapshot().recovery.hydrated,false);
      assert.equal(runtime.getSnapshot().safety.status,'blocked');
    });
  }
}

test('an unresolved same-device journal from a different firmware cannot disappear on reconnection',async()=>{
  const runtime=createDeviceRuntimeState();
  connectRuntime(runtime);
  const older=await proofDevice({...deviceInfo,metadata:{...deviceInfo.metadata,os_version:'2.0.5'}});
  assert.equal(hashDeviceIdentity(older),identityHash);
  const record={status:'requires-recovery',id:'old-journal',device:{identityHash,sku:older.sku,firmware:'2.0.5',identityProof:{...older.recoveryIdentityProof}}};
  await assert.rejects(syncDeviceRuntimeRecovery({runtime,deviceInfo,
    listSampleTransactions:async()=>[record],listProjectCheckpoints:async()=>[]
  }),/firmware.*keep the journal/i);
  assert.equal(runtime.getSnapshot().recovery.hydrated,false);
  assert.equal(runtime.getSnapshot().safety.status,'blocked');
});

// A contradictory status cannot hide an unresolved legacy record just because
// a stale primary field says pending or verified. The record remains untouched.
for(const source of ['sample','project'])test(source+' unresolved transactionStatus cannot be hidden by stale primary status',async()=>{
  const runtime=createDeviceRuntimeState();
  connectRuntime(runtime);
  const old={id:'legacy-unresolved',device:{sku:'TE032AS001',firmware:'2.5.1',identityHash:'abcd1234'},
    status:source==='sample'?'pending':'verified',transactionStatus:'requires-recovery'};
  const before=structuredClone(old);
  await assert.rejects(syncDeviceRuntimeRecovery({runtime,deviceInfo,
    listSampleTransactions:async()=>source==='sample'?[old]:[],
    listProjectCheckpoints:async()=>source==='project'?[old]:[]
  }),/legacy/);
  assert.deepEqual(old,before);
  assert.equal(runtime.getSnapshot().recovery.hydrated,false);
  assert.equal(runtime.getSnapshot().recovery.transaction,null);
  assert.throws(()=>runtime.assertCanStartFileOperation({mode:'mutation'}));
});
