import{test,expect}from '@playwright/test';
import path from 'node:path';
import{fileURLToPath}from 'node:url';

const here=path.dirname(fileURLToPath(import.meta.url));
const fakeEpScript=path.join(here,'fake-ep-browser.js');

const openMyEp=async page=>{
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-browser')).toHaveAttribute('aria-hidden','false');
  await expect.poll(()=>page.locator('[data-workspace-connection]').textContent(),{timeout:7000}).toContain('CONNECTED');
};

test('sample recovery verifies authoritative device state and only clears warning after explicit acknowledgment',async({page})=>{
  await page.addInitScript({path:fakeEpScript});
  page.on('dialog',dialog=>dialog.accept());
  await page.goto('/');
  await openMyEp(page);
  await page.evaluate(async()=>{
    const recovery=await import('./js/ep133/sampleRecovery.js?v=20261001-1');
    const device=await import('./js/ep133/device.js?v=20261001-1');
    const store=recovery.createBrowserSampleRecoveryStore();
    const transaction=recovery.createSampleRecoveryTransaction({
      device:device.getConnectedDeviceInfo(),operation:'delete',label:'sample delete transaction',slots:[7]
    });
    await store.saveTransaction(transaction);
    await store.updateTransaction(transaction.id,{
      status:'requires-recovery',transactionStatus:'requires-recovery',
      recoveryDetail:{requiresRecovery:true,reason:'Delete state must be checked.'}
    });
    // The test directly seeded IndexedDB rather than a production mutation.
    // Hydrate the authoritative current-device blocker before the UI action.
    const {deviceRuntime}=await import('./js/ep133/deviceRuntime.js');
    const {syncDeviceRuntimeRecovery}=await import('./js/ep133/deviceRecoveryRuntimeBridge.js');
    const {listProjectRecoveryCheckpoints}=await import('./js/ep133/filesystem.js?v=20261001-1');
    await syncDeviceRuntimeRecovery({runtime:deviceRuntime,deviceInfo:device.getConnectedDeviceInfo(),
      listSampleTransactions:()=>store.listTransactions(),listProjectCheckpoints:listProjectRecoveryCheckpoints});
  });
  await expect(page.locator('[data-workspace-recovery]'),{timeout:6000}).toContainText('RECOVERY REQUIRED');
  await page.locator('#ep133-view-projects').click();
  await page.locator('#ep133-project-recovery').click();
  await expect(page.locator('#ep133-sample-recovery-section')).toBeVisible();
  await expect(page.locator('#ep133-sample-recovery-list .ep-sample-recovery-row')).toHaveCount(1);
  await expect(page.locator('#ep133-sample-recovery-detail')).toContainText('VERIFY DEVICE STATE BEFORE ACKNOWLEDGING');
  await page.locator('#ep133-sample-recovery-verify').click();
  await expect(page.locator('#ep133-sample-recovery-detail')).toContainText('DELETE-NOT-VISIBLE');
  await expect(page.locator('#ep133-sample-recovery-detail')).toContainText('007');
  await expect(page.locator('#ep133-sample-recovery-detail')).toContainText('PRESENT');
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-sample-recovery-ack').click();
  await expect(page.locator('#ep133-sample-recovery-detail')).toContainText('ACKNOWLEDGED');
  await expect(page.locator('[data-workspace-recovery]'),{timeout:6000}).toHaveText('RECOVERY · NONE');
  const mutations=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start).filter(item=>
    item.command===5&&(item.sub===2||item.sub===6||item.sub===12||(item.sub===7&&item.type===1))
  ),before);
  expect(mutations).toEqual([]);
});

test('persisted COPY with a manually removed target allows verification, not ordinary FILE access',async({page})=>{
  await page.addInitScript({path:fakeEpScript});
  await page.goto('/');
  await openMyEp(page);
  await expect(page.locator('#ep133-status')).toContainText('SYNCED');
  const id=await page.evaluate(async()=>{
    const recovery=await import('./js/ep133/sampleRecovery.js?v=20261001-1');
    const device=await import('./js/ep133/device.js?v=20261001-1');
    const store=recovery.createBrowserSampleRecoveryStore();
    const tx=recovery.createSampleRecoveryTransaction({
      device:device.getConnectedDeviceInfo(),operation:'copy',label:'sample copy transaction',slots:[701]
    });
    await store.saveTransaction(tx);
    await store.updateTransaction(tx.id,{status:'requires-recovery',transactionStatus:'requires-recovery',
      recoveryDetail:{requiresRecovery:true,affectedSlots:[701],reason:'Unverified COPY target'}});
    return tx.id;
  });
  // The journal survives reload. The fake EP retains the source but no copy at 701.
  await page.reload();
  await page.evaluate(()=>{
    window.__fakeEp.seedSample(700);
    window.__fakeEp.seedSample(701);
    window.__fakeEp.removeSample(701);
  });
  await openMyEp(page);
  await expect.poll(()=>page.evaluate(async()=>{
    const {getDeviceRuntimeSnapshot}=await import('./js/ep133/deviceRuntime.js');
    return getDeviceRuntimeSnapshot().recovery.transaction?.id;
  })).toBe(id);
  await expect(page.locator('[data-workspace-recovery]')).toContainText('RECOVERY REQUIRED',{timeout:7000});
  await page.locator('#ep133-view-projects').click();
  await page.locator('#ep133-project-recovery').click();
  const ack=page.locator('#ep133-sample-recovery-ack');
  await expect(ack).toBeDisabled();
  const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-sample-recovery-verify').click();
  const detail=page.locator('#ep133-sample-recovery-detail');
  await expect(detail).toContainText('ROLLBACK-STATE-VISIBLE');
  await expect(detail).toContainText('701');
  await expect(detail).toContainText('MISSING');
  await expect(ack).toBeEnabled();
  expect(await page.evaluate(async()=>{
    const {deviceRuntime}=await import('./js/ep133/deviceRuntime.js');
    return ['read','mutation'].map(mode=>{
      try{deviceRuntime.assertCanStartFileOperation({mode});return true;}catch{return false;}
    });
  })).toEqual([false,false]);
  page.once('dialog',dialog=>dialog.accept());
  await ack.click();
  await expect(detail).toContainText('ACKNOWLEDGED');
  await expect(page.locator('[data-workspace-recovery]')).toHaveText('RECOVERY · NONE',{timeout:7000});
  const requests=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start).filter(item=>item.command===5),start);
  expect(requests.filter(item=>item.sub===4).length).toBeGreaterThanOrEqual(4);
  expect(requests.filter(item=>![1,4].includes(item.sub)&&!(item.sub===7&&item.type===0))).toEqual([]);
  await page.reload();
  await openMyEp(page);
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
});

test('corrupt unresolved device identity shows safe recovery guidance after reload',async({page})=>{
  await page.addInitScript({path:fakeEpScript});
  await page.goto('/');
  await openMyEp(page);
  await page.evaluate(async()=>{
    const {createBrowserSampleRecoveryStore,createSampleRecoveryTransaction}=await import('./js/ep133/sampleRecovery.js?v=20261001-1');
    const {getConnectedDeviceInfo}=await import('./js/ep133/device.js?v=20261001-1');
    const record=createSampleRecoveryTransaction({device:getConnectedDeviceInfo(),operation:'copy',slots:[701]});
    const store=createBrowserSampleRecoveryStore();
    await store.saveTransaction({...record,device:{}});
    await store.updateTransaction(record.id,{status:'requires-recovery',transactionStatus:'requires-recovery'});
  });
  await page.reload();
  await openMyEp(page);
  const guidance=page.locator('[data-workspace-recovery]');
  await expect(guidance).toContainText('RECOVERY SCAN FAILED');
  await expect(guidance).toContainText('KEEP THE JOURNAL');
  await expect(guidance).toContainText('REQUEST REVIEW');
  await expect(guidance).toBeVisible();
  expect(await guidance.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.scrollHeight<=el.clientHeight)).toBe(true);
});

test('sample recovery IndexedDB rechecks authority after storage lookup before persisting explicit review',async({page})=>{
  await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {createBrowserSampleRecoveryStore,createSampleRecoveryTransaction}=await import('./js/ep133/sampleRecovery.js?v=20261001-1');
    const store=createBrowserSampleRecoveryStore({dbName:'sample-recovery-origin-fixture'});
    const record=createSampleRecoveryTransaction({device:{sku:'TE032AS001',metadata:{os_version:'2.5.1',serial:'fixture-a'}},operation:'delete',slots:[7]});
    await store.saveTransaction(record);
    await store.updateTransaction(record.id,{status:'requires-recovery',transactionStatus:'requires-recovery'});
    let current=true,checks=0,message='';
    const pending=store.updateTransaction(record.id,{status:'acknowledged',transactionStatus:'acknowledged'},{
      assertBeforePersist:()=>{checks++;if(!current)throw Error('fixture session changed');}
    });
    current=false; // IDB lookup was scheduled; the old session no longer has authority to persist.
    try{await pending;}catch(error){message=error.message;}
    const stale=await store.getTransaction(record.id);
    current=true;
    const valid=await store.updateTransaction(record.id,{recoveryDetail:{verification:{classification:'fixture reviewed'}}},{
      assertBeforePersist:()=>{checks++;if(!current)throw Error('fixture session changed');}
    });
    return{persistent:store.persistent,checks,message,staleStatus:stale.status,validStatus:valid.status,classification:valid.recoveryDetail.verification.classification};
  });
  expect(result).toEqual({persistent:true,checks:2,message:'fixture session changed',staleStatus:'requires-recovery',validStatus:'requires-recovery',classification:'fixture reviewed'});
});

for(const action of ['verify','acknowledge']){
 for(const boundary of ['before put','pending put','after commit']){
  test('sample recovery IndexedDB refuses stale '+action+' publication '+boundary+' after ownership reacquisition in the same epoch',async({page})=>{
    await page.goto('/js/ep133/sampleRecovery.js');
    const result=await page.evaluate(async({action,boundary})=>{
      const {createBrowserSampleRecoveryStore,createSampleRecoveryTransaction}=await import('/js/ep133/sampleRecovery.js?v=20261001-1');
      const {createSampleTransactionRuntime}=await import('/js/ep133/sampleTransactionRuntime.js?v=20261001-1');
      const {deviceRuntime}=await import('/js/ep133/deviceRuntime.js');
      const {publishSampleRecoveryEvent,syncDeviceRuntimeRecovery}=await import('/js/ep133/deviceRecoveryRuntimeBridge.js');
      const {createRecoveryIdentityProof}=await import('/js/ep133/recoveryIdentityProof.js');
      const {recoveryConnectionIdentity}=await import('/js/ep133/deviceRuntimeState.js');
      const device={sku:'TE032AS001',metadata:{os_version:'2.5.1',serial:'fixture-a'}};
      device.recoveryIdentityProof=await createRecoveryIdentityProof(device,{greetText:'os_version:2.5.1;serial:fixture-a;',assertOrigin(){}});
      const memory=createBrowserSampleRecoveryStore({dbName:'sample-recovery-owner-fixture'});
      const record=createSampleRecoveryTransaction({device,operation:'delete',slots:[7]});
      await memory.saveTransaction(record);
      await memory.updateTransaction(record.id,{status:'requires-recovery',transactionStatus:'requires-recovery'});
      deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});
      deviceRuntime.dispatch({type:'DEVICE_CONNECTED',connectionEpoch:1,device:{sku:device.sku,firmware:device.metadata.os_version,deviceKey:'fixture-a',identityVerified:true,recoveryProofAvailable:true},recoveryIdentity:recoveryConnectionIdentity(device)});
      await syncDeviceRuntimeRecovery({runtime:deviceRuntime,deviceInfo:device,listSampleTransactions:()=>memory.listTransactions(),listProjectCheckpoints:async()=>[]});
      let inject=false,events=[],activeSubscriptions=0,subscriptions=0;
      const revoke=()=>{
        inject=false;
        deviceRuntime.dispatch({type:'OWNERSHIP_LOST'});
        deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});
      };
      const store={...memory,async updateTransaction(id,patch,options){
        if(inject&&boundary==='before put'&&patch.recoveryDetail?.verification)revoke();
        const subscribe=options?.subscribeInvalidation;
        const trackedOptions=subscribe?{...options,subscribeInvalidation:listener=>{
          subscriptions++;activeSubscriptions++;
          const unsubscribe=subscribe(listener);
          return()=>{activeSubscriptions--;unsubscribe();};
        }}:options;
        const saved=await memory.updateTransaction(id,patch,trackedOptions);
        if(inject&&boundary==='after commit'&&patch.recoveryDetail?.verification)revoke();
        return saved;
      }};
      const runtime=createSampleTransactionRuntime({getConnectedDeviceInfo:()=>device,recoveryStore:store,onRecoveryEvent:e=>{
        events.push(e.type);publishSampleRecoveryEvent(e);
      }});
      const reads={listDirectory:async id=>id===0?[{nodeId:1000,fileName:'/sounds',fileType:'folder'}]:[{nodeId:7,fileName:'007',fileSize:2}],
        getFileMetadata:async()=>({name:'sample',crc:15})};
      const start=id=>deviceRuntime.dispatch({type:'FILE_OPERATION_STARTED',connectionEpoch:1,operationId:id,label:'recovery read',mode:'read',sampleRecoveryId:record.id});
      if(action==='acknowledge'){
        start(1);await runtime.verifyTransaction(record.id,reads);
        deviceRuntime.dispatch({type:'FILE_OPERATION_FINISHED',connectionEpoch:1,operationId:1});
      }
      const before=await memory.getTransaction(record.id);
      events=[];inject=true;start(2);
      let message='';
      const nativePut=IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put=function(value,...args){
        const request=nativePut.call(this,value,...args);
        if(inject&&boundary==='pending put'&&value?.id===record.id&&value?.recoveryDetail?.verification)revoke();
        return request;
      };
      try{await runtime[action==='verify'?'verifyTransaction':'acknowledgeTransaction'](record.id,reads);}
      catch(error){message=error.message;}
      finally{IDBObjectStore.prototype.put=nativePut;}
      const after=await memory.getTransaction(record.id),snapshot=deviceRuntime.getSnapshot();
      return{persistent:memory.persistent,message,events,unchanged:JSON.stringify(before)===JSON.stringify(after),
        recordStatus:after.status,epoch:snapshot.connection.epoch,ownership:snapshot.ownership.status,
        blockerPreserved:snapshot.recovery.transaction?.id===record.id,activeSubscriptions,subscriptions};
    },{action,boundary});
    expect(result.persistent).toBe(true);
    expect(result.message).toMatch(/origin.*authority changed/i);
    expect(result.events).not.toContain('acknowledged');
    expect(result.events).not.toContain('verified');
    if(boundary==='after commit'){
      // The authorized commit already completed before loss: preserve it, never anti-commit.
      // Only a new authoritative rescan request is allowed, not the old verified/ACK event.
      expect(result.unchanged).toBe(false);
      expect(result.recordStatus).toBe(action==='acknowledge'?'acknowledged':'requires-recovery');
      expect(result.events).toEqual(['rescan']);
    }else{
      expect(result.unchanged).toBe(true);
      expect(result.recordStatus).toBe('requires-recovery');
    }
    expect(result.epoch).toBe(1);
    expect(result.ownership).toBe('owned');
    expect(result.blockerPreserved).toBe(true);
    expect(result.activeSubscriptions).toBe(0);
    expect(result.subscriptions).toBe((action==='acknowledge'?1:0)+(boundary==='before put'?0:1));
  });
}
}


// Real browser IndexedDB, actual Fake EP GREET and runtime, without any native
// mutation or previous connection to the recorded unit. Legacy FNV32 cannot
// prove that a journal belongs to the reported identity (or to another one).
for(const [mode,oldSerial,currentSerial] of [
  ['FNV collision','TEST-3od-q9avgr','TEST-1i56-c2r5py'],
  ['missing serial','',''],
  ['conflicting alias','LEGACY-UNIT-A','DISTINCT-UNIT-B;serialNumber:LEGACY-UNIT-A']
]){
  test('unresolved legacy '+mode+' cannot Verify or ACK in a fresh browser',async({page})=>{
    await page.addInitScript({path:fakeEpScript});
    await page.goto('/');
    const before=await page.evaluate(async({oldSerial,currentSerial})=>{
      window.__fakeEp.setGreetSerial(currentSerial);
      const {createBrowserSampleRecoveryStore,createSampleRecoveryTransaction}=await import('./js/ep133/sampleRecovery.js?v=20261001-1');
      const store=createBrowserSampleRecoveryStore();
      const record=createSampleRecoveryTransaction({device:{sku:'TE032AS001',metadata:{os_version:'2.5.1',serial:oldSerial}},operation:'delete',slots:[701]});
      await store.saveTransaction(record);
      return store.updateTransaction(record.id,{status:'requires-recovery',transactionStatus:'requires-recovery',
        journal:[{phase:'MUTATE',status:'started',detail:{action:'delete',slotId:701}}]});
    },{oldSerial,currentSerial});
    await openMyEp(page);
    await expect(page.locator('[data-workspace-recovery]')).toContainText('RECOVERY SCAN FAILED');
    await page.locator('#ep133-view-projects').click();
    await page.locator('#ep133-project-recovery').click();
    await expect(page.locator('#ep133-sample-recovery-section')).toBeVisible();
    await expect(page.locator('#ep133-sample-recovery-detail')).toContainText('DEVICE IDENTITY NOT PROVEN');
    await expect(page.locator('#ep133-sample-recovery-detail')).toContainText('MANUAL RECOVERY REVIEW');
    await expect(page.locator('#ep133-sample-recovery-detail')).not.toContainText('VERIFY DEVICE STATE BEFORE ACKNOWLEDGING');
    await expect(page.locator('#ep133-sample-recovery-verify')).toBeDisabled();
    await expect(page.locator('#ep133-sample-recovery-ack')).toBeDisabled();
    await expect(page.locator('#ep133-sample-recovery-delete')).toBeDisabled();
    const actual=await page.evaluate(async id=>{
      const {getConnectedDeviceInfo,requestFile}=await import('./js/ep133/device.js?v=20261001-1');
      const {hashDeviceIdentity}=await import('./js/ep133/projectRecovery.js');
      const {deviceRuntime}=await import('./js/ep133/deviceRuntime.js');
      const {createBrowserSampleRecoveryStore}=await import('./js/ep133/sampleRecovery.js?v=20261001-1');
      const {verifySampleRecoveryTransaction,acknowledgeSampleRecoveryTransaction}=await import('./js/ep133/filesystem.js?v=20261001-1');
      const store=createBrowserSampleRecoveryStore(),connection=deviceRuntime.getSnapshot(),start=window.__fakeEp.requestLog.length;
      let refused=0;
      for(const run of [
        ()=>verifySampleRecoveryTransaction(id),
        ()=>acknowledgeSampleRecoveryTransaction(id),
        ()=>requestFile(5,Uint8Array.of(6,0,7))
      ])try{await run();}catch{refused++;}
      return{persistent:store.persistent,currentHash:hashDeviceIdentity(getConnectedDeviceInfo()),
        snapshot:{hydrated:connection.recovery.hydrated,current:connection.recovery.transaction,status:connection.status},
        refused,requests:window.__fakeEp.requestLog.slice(start),record:await store.getTransaction(id)};
    },before.id);
    expect(actual.persistent).toBe(true);
    expect(actual.currentHash).toBe(before.device.identityHash);
    expect(actual.snapshot).toEqual({hydrated:false,current:null,status:'blocked'});
    expect(actual.refused).toBe(3);
    expect(actual.requests).toEqual([]);
    expect(actual.record).toEqual(before);
  });
}

test('unavailable secure digest leaves ordinary library reads available but no write authority',async({page})=>{
  await page.addInitScript(()=>{Object.defineProperty(globalThis.crypto,'subtle',{configurable:true,value:undefined});});
  await page.addInitScript({path:fakeEpScript});
  await page.goto('/');
  await openMyEp(page);
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
  await expect(page.locator('[data-workspace-operation]')).toContainText('READ ONLY');
  const actual=await page.evaluate(async()=>{
    const {getConnectedDeviceInfo,requestFile}=await import('./js/ep133/device.js?v=20261001-1');
    const {deviceRuntime}=await import('./js/ep133/deviceRuntime.js');
    const start=window.__fakeEp.requestLog.length;
    let refused=false;
    try{await requestFile(5,Uint8Array.of(6,0,7));}catch{refused=true;}
    return{proof:getConnectedDeviceInfo().recoveryIdentityProof,refused,requests:window.__fakeEp.requestLog.slice(start),
      hydrated:deviceRuntime.getSnapshot().recovery.hydrated,
      proofAvailable:deviceRuntime.getSnapshot().connection.device.recoveryProofAvailable};
  });
  expect(actual).toEqual({proof:null,refused:true,requests:[],hydrated:true,proofAvailable:false});
});


test('persistent legacy sample and project journals cannot be deleted or pruned while either status is unresolved',async({page})=>{
  await page.goto('/js/ep133/recoveryJournalStatus.js');
  const actual=await page.evaluate(async()=>{
    const {createBrowserSampleRecoveryStore,createSampleRecoveryTransaction}=await import('/js/ep133/sampleRecovery.js');
    const {createBrowserProjectRecoveryStore,createProjectRecoveryCheckpoint}=await import('/js/ep133/projectRecovery.js');
    const samples=createBrowserSampleRecoveryStore({dbName:'identity-legacy-sample-fixture',maxResolved:0});
    const projects=createBrowserProjectRecoveryStore({dbName:'identity-legacy-project-fixture',maxVerified:0});
    const device={sku:'TE032AS001',metadata:{os_version:'2.5.1',serial:'LEGACY-FIXTURE'}};
    const sample=await samples.saveTransaction(createSampleRecoveryTransaction({device,operation:'delete',slots:[7]}));
    const project=await projects.saveCheckpoint(createProjectRecoveryCheckpoint({device,projectNumber:'01',destinationFid:3001,parentFid:2000,
      backup:{data:Uint8Array.of(1,2)},candidate:Uint8Array.of(2,1)}));
    const oldSample=await samples.updateTransaction(sample.id,{status:'succeeded',transactionStatus:'requires-recovery'});
    const oldProject=await projects.updateCheckpoint(project.id,{status:'verified',transactionStatus:'requires-recovery'});
    const cleanSample=await samples.saveTransaction(createSampleRecoveryTransaction({device,operation:'upload',slots:[8]}));
    const cleanProject=await projects.saveCheckpoint(createProjectRecoveryCheckpoint({device,projectNumber:'02',destinationFid:3002,parentFid:2000,
      backup:{data:Uint8Array.of(1,2)},candidate:Uint8Array.of(2,1)}));
    await samples.updateTransaction(cleanSample.id,{status:'succeeded',transactionStatus:'succeeded'});
    await projects.updateCheckpoint(cleanProject.id,{status:'verified',transactionStatus:'succeeded'});
    let refused=0;
    for(const run of [()=>samples.deleteTransaction(sample.id),()=>projects.deleteCheckpoint(project.id)])
      try{await run();}catch(error){if(/Unresolved recovery/.test(error.message))refused++;}
    const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
    return{persistent:samples.persistent&&projects.persistent,refused,
      oldSamplePreserved:same(await samples.getTransaction(sample.id),oldSample),
      oldProjectPreserved:same(await projects.getCheckpoint(project.id),oldProject),
      cleanSamplePruned:await samples.getTransaction(cleanSample.id)===null,
      cleanProjectPruned:await projects.getCheckpoint(cleanProject.id)===null};
  });
  expect(actual).toEqual({persistent:true,refused:2,oldSamplePreserved:true,oldProjectPreserved:true,cleanSamplePruned:true,cleanProjectPruned:true});
});


for(const source of ['sample','project']){
  test(source+' contradictory recovery status never presents a safe success or asks for unsafe action',async({page})=>{
    await page.addInitScript({path:fakeEpScript});
    await page.goto('/');
    const before=await page.evaluate(async source=>{
      const device={sku:'TE032AS001',metadata:{os_version:'2.5.1',serial:'LEGACY-STATUS-FIXTURE'}};
      if(source==='sample'){
        const {createBrowserSampleRecoveryStore,createSampleRecoveryTransaction}=await import('./js/ep133/sampleRecovery.js?v=20261001-1');
        const store=createBrowserSampleRecoveryStore();
        const tx=await store.saveTransaction(createSampleRecoveryTransaction({device,operation:'delete',slots:[701]}));
        return store.updateTransaction(tx.id,{status:'succeeded',transactionStatus:'requires-recovery'});
      }
      const {createBrowserProjectRecoveryStore,createProjectRecoveryCheckpoint}=await import('./js/ep133/projectRecovery.js?v=20261001-1');
      const store=createBrowserProjectRecoveryStore();
      const checkpoint=await store.saveCheckpoint(createProjectRecoveryCheckpoint({device,projectNumber:'01',
        destinationFid:3001,parentFid:2000,backup:{data:Uint8Array.of(1,2)},candidate:Uint8Array.of(2,1)}));
      return store.updateCheckpoint(checkpoint.id,{status:'verified',transactionStatus:'requires-recovery'});
    },source);
    await openMyEp(page);
    await expect(page.locator('[data-workspace-recovery]')).toContainText('RECOVERY SCAN FAILED');
    const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
    await page.locator('#ep133-view-projects').click();
    await page.locator('#ep133-project-recovery').click();
    if(source==='sample'){
      const detail=page.locator('#ep133-sample-recovery-detail');
      const row=page.locator('#ep133-sample-recovery-list .ep-sample-recovery-row.selected');
      await expect(row).toContainText('RECOVERY REQUIRED');
      await expect(row).not.toContainText('SUCCEEDED');
      await expect(detail.locator('.ep-recovery-head')).toContainText('RECOVERY REQUIRED');
      await expect(detail.locator('.ep-recovery-head')).not.toContainText('SUCCEEDED');
      await expect(detail).toContainText('MANUAL RECOVERY REVIEW');
      await expect(detail).not.toContainText('VERIFY DEVICE STATE BEFORE ACKNOWLEDGING');
      await expect(page.locator('#ep133-sample-recovery-verify')).toBeDisabled();
      await expect(page.locator('#ep133-sample-recovery-ack')).toBeDisabled();
      await expect(page.locator('#ep133-sample-recovery-delete')).toBeDisabled();
    }else{
      const detail=page.locator('#ep133-recovery-detail');
      const row=page.locator('.ep-recovery-row.selected');
      await expect(row).toContainText('RECOVERY REQUIRED');
      await expect(row).not.toContainText('VERIFIED');
      await expect(detail.locator('.ep-recovery-head')).toContainText('RECOVERY REQUIRED');
      await expect(detail.locator('.ep-recovery-head')).not.toContainText('VERIFIED');
      await expect(detail).toContainText('MANUAL RECOVERY REVIEW');
      await expect(page.locator('#ep133-recovery-restore')).toBeDisabled();
      await expect(page.locator('#ep133-recovery-delete')).toBeDisabled();
      await expect(page.locator('#ep133-recovery-download')).toBeEnabled();
    }
    const result=await page.evaluate(async({source,id,start})=>{
      const record=source==='sample'
        ?await (await import('./js/ep133/sampleRecovery.js?v=20261001-1')).createBrowserSampleRecoveryStore().getTransaction(id)
        :await (await import('./js/ep133/projectRecovery.js?v=20261001-1')).createBrowserProjectRecoveryStore().getCheckpoint(id);
      return{record,requests:window.__fakeEp.requestLog.slice(start)};
    },{source,id:before.id,start});
    expect(result.record).toEqual(before);
    expect(result.requests).toEqual([]);
  });
}

// A strong matching proof is necessary, but contradictory durable status
// still requires manual review. These are actual browser/Fake EP controls,
// not the deliberately unbound legacy cases above.
const openStrongRecoveryFixture=async(page,{source,status,transactionStatus,legacy=false,verification=false})=>{
  await page.addInitScript({path:fakeEpScript});
  await page.goto('/');
  await openMyEp(page);
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
  const before=await page.evaluate(async({source,status,transactionStatus,legacy,verification})=>{
    const {getConnectedDeviceInfo}=await import('./js/ep133/device.js?v=20261001-1');
    const {createBrowserSampleRecoveryStore,createSampleRecoveryTransaction}=await import('./js/ep133/sampleRecovery.js?v=20261001-1');
    const {createBrowserProjectRecoveryStore,createProjectRecoveryCheckpoint}=await import('./js/ep133/projectRecovery.js?v=20261001-1');
    const current=getConnectedDeviceInfo();
    if(!current.recoveryIdentityProof)throw Error('Actual Fake GREET did not issue proof.');
    const device=legacy?{sku:current.sku,metadata:{...current.metadata}}:current;
    const samples=createBrowserSampleRecoveryStore(),projects=createBrowserProjectRecoveryStore();
    let record;
    if(source==='sample'){
      const tx=await samples.saveTransaction(createSampleRecoveryTransaction({device,operation:'delete',slots:[701]}));
      record=await samples.updateTransaction(tx.id,{status,transactionStatus,
        recoveryDetail:verification?{verification:{classification:'delete-not-visible',summary:'PREVIOUS SYNTHETIC READ-ONLY REPORT'}}:{}});
    }else{
      const checkpoint=await projects.saveCheckpoint(createProjectRecoveryCheckpoint({device,projectNumber:'01',
        destinationFid:3001,parentFid:2000,backup:{data:new Uint8Array(1024)},candidate:new Uint8Array(1024)}));
      record=await projects.updateCheckpoint(checkpoint.id,{status,transactionStatus});
    }
    const {deviceRuntime}=await import('./js/ep133/deviceRuntime.js');
    const {syncDeviceRuntimeRecovery}=await import('./js/ep133/deviceRecoveryRuntimeBridge.js');
    const scan=await syncDeviceRuntimeRecovery({runtime:deviceRuntime,deviceInfo:current,
      listSampleTransactions:()=>samples.listTransactions(),listProjectCheckpoints:()=>projects.listCheckpoints()});
    const snapshot=deviceRuntime.getSnapshot();
    return{record,active:scan.blocker?.id??null,hydrated:snapshot.recovery.hydrated,
      runtimeStatus:snapshot.status,hasStrongProof:!!record.device.identityProof};
  },{source,status,transactionStatus,legacy,verification});
  expect(before.hasStrongProof).toBe(!legacy);
  expect(before.hydrated).toBe(true);
  await page.locator('#ep133-view-projects').click();
  await page.locator('#ep133-project-recovery').click();
  return before;
};

for(const secondary of ['succeeded','running']){
  test('matched strong sample with disputed '+secondary+' status disables Verify and ACK',async({page})=>{
    const before=await openStrongRecoveryFixture(page,{source:'sample',status:'requires-recovery',transactionStatus:secondary,verification:true});
    expect(before.active).toBe(before.record.id);
    expect(before.runtimeStatus).toBe('recovery-required');
    const detail=page.locator('#ep133-sample-recovery-detail');
    await expect(detail).toContainText('MANUAL RECOVERY REVIEW');
    await expect(detail).toContainText('DO NOT ACKNOWLEDGE OR RETRY WRITES');
    const verify=page.locator('#ep133-sample-recovery-verify'),ack=page.locator('#ep133-sample-recovery-ack');
    await expect(verify).toBeDisabled();
    await expect(ack).toBeDisabled();
    await expect(page.locator('#ep133-sample-recovery-delete')).toBeDisabled();
    const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
    // Disabled controls must not invoke even an artificial click handler.
    let dialogs=0;
    page.on('dialog',dialog=>{dialogs++;void dialog.dismiss();});
    await verify.dispatchEvent('click');
    await ack.dispatchEvent('click');
    const result=await page.evaluate(async({id,start})=>{
      const {createBrowserSampleRecoveryStore}=await import('./js/ep133/sampleRecovery.js?v=20261001-1');
      return{record:await createBrowserSampleRecoveryStore().getTransaction(id),requests:window.__fakeEp.requestLog.slice(start)};
    },{id:before.record.id,start});
    expect(result.record).toEqual(before.record);
    expect(result.requests).toEqual([]);
    expect(dialogs).toBe(0);
  });
}

test('matched strong project disputed verified status disables Restore but preserves local TAR download',async({page})=>{
  const before=await openStrongRecoveryFixture(page,{source:'project',status:'verified',transactionStatus:'requires-recovery'});
  expect(before.active).toBe(before.record.id);
  expect(before.runtimeStatus).toBe('recovery-required');
  const detail=page.locator('#ep133-recovery-detail'),restore=page.locator('#ep133-recovery-restore');
  await expect(detail).toContainText('MANUAL RECOVERY REVIEW');
  await expect(detail.locator('.ep-recovery-head')).toContainText('RECOVERY REQUIRED');
  await expect(restore).toBeDisabled();
  await expect(page.locator('#ep133-recovery-delete')).toBeDisabled();
  await expect(page.locator('#ep133-recovery-download')).toBeEnabled();
  const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await restore.dispatchEvent('click');
  await expect(page.locator('#ep133-confirm-dialog')).toBeHidden();
  const result=await page.evaluate(async({id,start})=>{
    const {createBrowserProjectRecoveryStore}=await import('./js/ep133/projectRecovery.js?v=20261001-1');
    return{record:await createBrowserProjectRecoveryStore().getCheckpoint(id),requests:window.__fakeEp.requestLog.slice(start)};
  },{id:before.record.id,start});
  expect(result.record).toEqual(before.record);
  expect(result.requests).toEqual([]);
  await expect(page.locator('#ep133-confirm-dialog')).toBeHidden();
});

for(const legacy of [false,true]){
  test((legacy?'resolved legacy':'matched strong resolved')+' project keeps appropriate local actions and guidance',async({page})=>{
    const before=await openStrongRecoveryFixture(page,{source:'project',status:'verified',transactionStatus:'succeeded',legacy});
    expect(before.active).toBe(null);
    expect(before.runtimeStatus).toBe('ready');
    const detail=page.locator('#ep133-recovery-detail');
    await expect(detail.locator('.ep-recovery-head')).toContainText('VERIFIED');
    await expect(detail).not.toContainText('MANUAL RECOVERY REVIEW');
    await expect(detail).not.toContainText('KEEP THE CHECKPOINT');
    await expect(page.locator('#ep133-recovery-download')).toBeEnabled();
    await expect(page.locator('#ep133-recovery-delete')).toBeEnabled();
    if(legacy){
      await expect(page.locator('#ep133-recovery-restore')).toBeDisabled();
      await expect(detail).toContainText('ORIGINAL TAR CAN STILL BE DOWNLOADED');
    }else await expect(page.locator('#ep133-recovery-restore')).toBeEnabled();
  });
}
