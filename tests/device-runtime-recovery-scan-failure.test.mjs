import test from 'node:test';
import assert from 'node:assert/strict';
import{createDeviceRuntimeState}from '../js/ep133/deviceRuntimeState.js';
import{syncDeviceRuntimeRecovery}from '../js/ep133/deviceRecoveryRuntimeBridge.js';

const connectRuntime=runtime=>{
  runtime.dispatch({type:'OWNERSHIP_ACQUIRED'});
  runtime.dispatch({
    type:'DEVICE_CONNECTED',
    connectionEpoch:1,
    device:{sku:'TE032AS001',firmware:'2.5.1',deviceKey:'test-device',identityVerified:true}
  });
};

test('failed local recovery scan blocks FILE admission instead of leaving hydration wait pending',async()=>{
  const runtime=createDeviceRuntimeState();
  connectRuntime(runtime);
  const deviceInfo={sku:'TE032AS001',metadata:{os_version:'2.5.1',serial:'LOCAL-ONLY'}};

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

const deviceInfo={sku:'TE032AS001',metadata:{os_version:'2.5.1',serial:'LOCAL-ONLY'}};
const identityHash=hashDeviceIdentity(deviceInfo);
for(const source of ['sample','project']){
  for(const [label,records] of [
    ['malformed collection',null],
    ['missing identity',[{id:'journal',status:'requires-recovery'}]],
    ['invalid identity',[{id:'journal',device:{identityHash:'invalid'},status:'requires-recovery'}]],
    ['missing ID',[{device:{identityHash},status:'requires-recovery'}]]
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
  const older={...deviceInfo,metadata:{...deviceInfo.metadata,os_version:'2.0.5'}};
  assert.equal(hashDeviceIdentity(older),identityHash);
  const record={status:'requires-recovery',id:'old-journal',device:{identityHash,sku:older.sku,firmware:'2.0.5'}};
  await assert.rejects(syncDeviceRuntimeRecovery({runtime,deviceInfo,
    listSampleTransactions:async()=>[record],listProjectCheckpoints:async()=>[]
  }),/firmware.*keep the journal/i);
  assert.equal(runtime.getSnapshot().recovery.hydrated,false);
  assert.equal(runtime.getSnapshot().safety.status,'blocked');
});
