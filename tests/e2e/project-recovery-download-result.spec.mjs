import{test,expect}from '@playwright/test';
import{fileURLToPath}from 'node:url';
import{readFile}from 'node:fs/promises';

const checkpointModule='/js/ep133/projectRecovery.js';
const openRecovery=async(page,{corrupt=false,secondCheckpoint=false}={})=>{
  await page.addInitScript({path:fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url))});
  await page.goto('/');
  const id=await page.evaluate(async({modulePath,corrupt,secondCheckpoint})=>{
    const {createBrowserProjectRecoveryStore,createProjectRecoveryCheckpoint}=await import(modulePath);
    const store=createBrowserProjectRecoveryStore();
    const data=Uint8Array.of(41,42,43,44);
    const record=createProjectRecoveryCheckpoint({
      device:{sku:'TE032AS001'},projectNumber:'02',destinationFid:3002,parentFid:2000,
      backup:{name:'checkpoint-P02.tar',data},candidate:data,createdAt:'2026-01-02'
    });
    await store.saveCheckpoint(corrupt?{...record,original:{...record.original,data:Uint8Array.of(41,42,0,44)}}:record);
    if(secondCheckpoint)await store.saveCheckpoint(createProjectRecoveryCheckpoint({
      device:{sku:'TE032AS001'},projectNumber:'03',destinationFid:3003,parentFid:2000,
      backup:{name:'checkpoint-P03.tar',data},candidate:data,createdAt:'2026-01-01'
    }));
    return record.id;
  },{modulePath:checkpointModule,corrupt,secondCheckpoint});
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await page.locator('#ep133-view-projects').click();
  await expect(page.locator('.ep-project-row')).toHaveCount(2);
  await expect(page.locator('#ep133-status')).toHaveText('PROJECT P01 · READ ONLY',{timeout:15000});
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await page.locator('#ep133-project-recovery').click();
  await expect(page.locator('.ep-recovery-row.selected')).toContainText('P02');
  const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  return{id,start,download:page.locator('#ep133-recovery-download'),operation:page.locator('#ep133-backup-operation'),detail:page.locator('#ep133-backup-detail')};
};
const assertLocalOnly=async(page,{id,start})=>{
  const result=await page.evaluate(async({modulePath,id,start})=>{
    const {createBrowserProjectRecoveryStore}=await import(modulePath);
    const value=await createBrowserProjectRecoveryStore().getCheckpoint(id);
    return{exists:!!value,requests:window.__fakeEp.requestLog.slice(start)};
  },{modulePath:checkpointModule,id,start});
  expect(result).toEqual({exists:true,requests:[]});
};

test('Recovery reports a picker cancellation and only confirms a save after closing the file handle',async({page})=>{
  const recovery=await openRecovery(page);
  await page.evaluate(()=>{
    window.__pickerAttempts=[];
    window.showSaveFilePicker=async({suggestedName})=>{
      window.__pickerAttempts.push(suggestedName);
      if(window.__pickerAttempts.length===1)throw new DOMException('Picker cancelled','AbortError');
      return{createWritable:async()=>({
        write:async blob=>{window.__writtenRecovery=[...new Uint8Array(await blob.arrayBuffer())];},
        close:()=>new Promise(resolve=>{window.__finishRecoveryWrite=resolve;})
      })};
    };
  });
  await recovery.download.click();
  await expect.poll(()=>page.evaluate(()=>window.__pickerAttempts)).toEqual(['checkpoint-P02.tar']);
  await expect(recovery.detail).toHaveText('CANCELLED BY USER · NO FILE SAVED');
  await expect(recovery.operation).toHaveAttribute('data-state','cancelled');

  await recovery.download.click();
  await expect.poll(()=>page.evaluate(()=>typeof window.__finishRecoveryWrite)).toBe('function');
  expect(await page.evaluate(()=>window.__writtenRecovery)).toEqual([41,42,43,44]);
  await expect(recovery.detail).toHaveText('REQUESTING FILE SAVE');
  await page.evaluate(()=>window.__finishRecoveryWrite());
  await expect(recovery.detail).toHaveText('FILE WRITTEN · FILE HANDLE CLOSED');
  await expect(recovery.operation).toHaveAttribute('data-state','done');
  await expect(page.locator('#ep133-backup-current')).toHaveText('checkpoint-P02.tar');
  await assertLocalOnly(page,recovery);
});

test('Recovery reports a browser download request without claiming a disk write',async({page})=>{
  const recovery=await openRecovery(page);
  await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
  const [download]=await Promise.all([page.waitForEvent('download'),recovery.download.click()]);
  expect(download.suggestedFilename()).toBe('checkpoint-P02.tar');
  expect([...await readFile(await download.path())]).toEqual([41,42,43,44]);
  await expect(recovery.detail).toHaveText('DOWNLOAD HANDED TO BROWSER · VERIFY FILE IN DOWNLOADS');
  await assertLocalOnly(page,recovery);
});

test('Recovery rejects corrupt local bytes without requesting any save',async({page})=>{
  const recovery=await openRecovery(page,{corrupt:true});
  await page.evaluate(()=>{window.__pickerCalled=0;window.showSaveFilePicker=async()=>{window.__pickerCalled++;};});
  await recovery.download.click();
  await expect(recovery.operation).toHaveAttribute('data-state','failed');
  await expect(recovery.detail).toHaveText('Recovery original checksum mismatch.');
  expect(await page.evaluate(()=>window.__pickerCalled)).toBe(0);
  await assertLocalOnly(page,recovery);
});

test('Recovery receipts stay out of the next Backup or Recovery view',async({page})=>{
  const recovery=await openRecovery(page);
  await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
  await Promise.all([page.waitForEvent('download'),recovery.download.click()]);
  await expect(recovery.detail).toHaveText('DOWNLOAD HANDED TO BROWSER · VERIFY FILE IN DOWNLOADS');
  const close=page.locator('#ep133-backup-close');
  await close.click();
  await page.locator('#ep133-project-backup').click();
  await expect(page.locator('[data-backup-panel]')).toBeVisible();
  await expect(recovery.operation).toBeHidden();
  await close.click();
  await page.locator('#ep133-project-recovery').click();
  await expect(page.locator('[data-recovery-panel]')).toBeVisible();
  await expect(recovery.operation).toBeHidden();
  await assertLocalOnly(page,recovery);
});

test('Recovery discards both late picker success and error after a different checkpoint was selected',async({page})=>{
  const recovery=await openRecovery(page,{secondCheckpoint:true});
  const source=page.locator('.ep-recovery-row').filter({hasText:'P02'});
  const other=page.locator('.ep-recovery-row').filter({hasText:'P03'});
  const selected=page.locator('.ep-recovery-row.selected');
  const observations=[];
  for(const settle of ['success','failure']){
    await source.click();
    await expect(selected).toContainText('P02');
    await page.evaluate(()=>{
      window.__releaseRecoveryPicker=null;
      window.showSaveFilePicker=()=>new Promise((resolve,reject)=>{
        window.__releaseRecoveryPicker=outcome=>outcome==='success'
          ?resolve({createWritable:async()=>({write:async()=>{},close:async()=>{}})})
          :reject(new DOMException('Browser refused the old request','NotAllowedError'));
      });
    });
    await recovery.download.click();
    await expect.poll(()=>page.evaluate(()=>typeof window.__releaseRecoveryPicker)).toBe('function');
    await expect(recovery.detail).toHaveText('REQUESTING FILE SAVE');
    await other.click();
    await expect(selected).toContainText('P03');
    if(settle==='failure'){
      await source.click(); // even A→B→A must not revive A's first request
      await expect(selected).toContainText('P02');
    }
    await page.evaluate(async outcome=>{
      window.__releaseRecoveryPicker(outcome);
      await new Promise(resolve=>setTimeout(resolve,0));
    },settle);
    observations.push(await recovery.operation.isVisible());
  }
  expect(observations).toEqual([false,false]);
  await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
  await Promise.all([page.waitForEvent('download'),recovery.download.click()]);
  await expect(recovery.detail).toHaveText('DOWNLOAD HANDED TO BROWSER · VERIFY FILE IN DOWNLOADS');
  await assertLocalOnly(page,recovery);
});
