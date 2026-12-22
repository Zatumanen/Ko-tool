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
  });
  await expect(page.locator('[data-workspace-recovery]'),{timeout:6000}).toContainText('RECOVERY REQUIRED');
  await page.locator('#ep133-view-projects').click();
  await page.locator('#ep133-project-recovery').click();
  await expect(page.locator('#ep133-sample-recovery-section')).toBeVisible();
  await expect(page.locator('#ep133-sample-recovery-list .ep-sample-recovery-row')).toHaveCount(1);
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
