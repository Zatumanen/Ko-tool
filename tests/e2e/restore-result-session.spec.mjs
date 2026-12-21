import {test,expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';

async function prepareLegacyRestore(page){
 await page.route('https://cdnjs.cloudflare.com/**',r=>r.abort());
 await page.addInitScript({path:fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url))});
 await page.addInitScript(()=>{
   window.__savedFixture=null;
   window.showSaveFilePicker=async()=>({createWritable:async()=>({
     async write(blob){window.__savedFixture=Array.from(new Uint8Array(await blob.arrayBuffer()));},
     async close(){}
   })});
 });
 await page.goto('/');
 await expect(page.locator('#status-bar')).toHaveText('Ready to process files');
 await page.locator('#my-ep-icon').click();
 await expect(page.locator('#ep133-status')).toHaveText('SYNCED · 2 SAMPLES',{timeout:15000});
 await expect(page.locator('#ep133-global-progress')).toBeHidden();
 await page.locator('#ep133-view-projects').click();
 await expect(page.locator('.ep-project-row')).toHaveCount(2);
 await page.locator('[data-project="02"]').click();
 await page.locator('#ep133-project-backup').click();
 await expect(page.locator('#ep133-backup-dialog')).toBeVisible();
 await page.locator('#ep133-backup-project').click();
 await expect.poll(()=>page.evaluate(()=>window.__savedFixture?.length||0)).toBeGreaterThan(1024);
 const data=await page.evaluate(()=>window.__savedFixture);
 await page.locator('#ep133-restore-file').setInputFiles({name:'P02.tar',mimeType:'application/x-tar',buffer:Buffer.from(data)});
 await expect(page.locator('#ep133-restore-run')).toBeEnabled({timeout:12000});
}

async function beginLegacyRestore(page,outcome){
 await prepareLegacyRestore(page);
 await page.locator('#ep133-restore-run').click();
 await expect(page.locator('#ep133-confirm-dialog')).toBeVisible();
 await page.evaluate(outcome=>{
   const phase=document.querySelector('#ep133-backup-phase'), status=document.querySelector('#ep133-status');
   window.__restoreHistory=[];
   window.__restoreVerificationStart=null;
   window.__restoreConfirmStart=window.__fakeEp.requestLog.length;
   const monitor=new MutationObserver(()=>{
     const next={phase:phase.textContent,status:status.textContent};
     window.__restoreHistory.push(next);
     if(next.phase==='VERIFYING RESTORE'&&window.__restoreVerificationStart===null){
       window.__restoreVerificationStart=window.__fakeEp.requestLog.length;
       if(outcome==='disconnect')window.__fakeEp.holdListPage(0);
       else window.__fakeEp.rejectListPage(0);
     }
   });
   monitor.observe(phase,{subtree:true,childList:true,characterData:true});
   monitor.observe(status,{subtree:true,childList:true,characterData:true});
 },outcome);
 await page.locator('#ep133-confirm-ok').click();
 await expect.poll(()=>page.evaluate(()=>{
   const start=window.__restoreVerificationStart;
   return start!==null&&window.__fakeEp.requestLog.slice(start).some(r=>r.command===5&&r.sub===4&&((r.raw[3]<<8)|r.raw[4])===1000);
 }),{timeout:18000}).toBe(true);
}

async function collectRestoreOutcome(page){
 return page.evaluate(()=>{
   const traffic=window.__fakeEp.requestLog;
   const confirmation=window.__restoreConfirmStart,verification=window.__restoreVerificationStart;
   const after=traffic.slice(verification);
   return {
     history:window.__restoreHistory.slice(-16),
     verified:window.__restoreHistory.some(r=>r.status.includes('RESTORE P02 VERIFIED')),
     readFailed:window.__restoreHistory.some(r=>r.status.includes('SAMPLE LIBRARY READ FAILED')),
     restoredProjects:traffic.slice(confirmation,verification).filter(r=>
       r.command===5&&r.sub===2&&r.type===0&&((r.raw[3]<<8)|r.raw[4])===3002
     ).length,
     postWriteMutations:after.filter(r=>r.command===5&&([2,6,12].includes(r.sub)||r.sub===7&&r.type===1)),
     newProjectLists:after.filter(r=>r.command===5&&r.sub===4&&((r.raw[3]<<8)|r.raw[4])===2000).length
   };
 });
}

for(const mode of ['disconnect','failed refresh']){
 test('legacy restore reports the original write accurately after '+mode+' during final library refresh',async({page})=>{
   test.setTimeout(65000);
   await beginLegacyRestore(page,mode);
   if(mode==='disconnect'){
     await page.evaluate(()=>{
       window.__fakeEp.disconnect();
       window.__fakeEp.releaseListPage();
     });
   }
   await expect.poll(()=>page.evaluate(()=>window.__restoreHistory.some(r=>r.phase==='FAILED'||r.phase==='RESULT'||r.phase==='VIEW REFRESH INCOMPLETE')),
     {timeout:12000}).toBe(true);
   const final=await collectRestoreOutcome(page);
   console.log('LEGACY RESTORE RECEIPT',mode,JSON.stringify(final));
   expect(final.restoredProjects).toBe(1);
   expect(final.postWriteMutations).toEqual([]);
   expect(final.verified).toBe(false);
   if(mode==='disconnect'){
     expect(final.history.some(r=>r.phase==='FAILED'&&r.status.includes('connection changed'))).toBe(true);
   }else{
     expect(final.readFailed).toBe(true);
     expect(final.history.some(r=>r.status.includes('RESTORE P02 WRITTEN · REFRESH INCOMPLETE'))).toBe(true);
     expect(final.newProjectLists).toBe(0);
   }
 });
}


for(const pending of ['preflight','open confirmation']){
 test('legacy Restore retires '+pending+' after EP reconnect',async({page})=>{
  test.setTimeout(65000);
  await prepareLegacyRestore(page);
  const input=page.locator('#ep133-restore-file');
  const original=await page.evaluate(()=>window.__savedFixture);
  await expect(page.locator('#ep133-restore-summary')).toContainText('P02');
  if(pending==='open confirmation'){
    await page.locator('#ep133-restore-run').click();
    await expect(page.locator('#ep133-confirm-dialog')).toBeVisible();
  }
  await page.evaluate(()=>window.__fakeEp.disconnect());
  await expect(page.locator('#ep133-backup-dialog')).toBeHidden();
  if(pending==='open confirmation')await expect(page.locator('#ep133-confirm-dialog')).toBeHidden({timeout:1000});
  await page.evaluate(()=>window.__fakeEp.reconnect());
  await expect(page.locator('#ep133-status')).toContainText('SYNCED ·',{timeout:18000});
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await page.locator('#ep133-project-backup').click();
  await expect(page.locator('#ep133-backup-dialog')).toBeVisible();
  const reopened=await page.evaluate(()=>({
   enabled:!document.querySelector('#ep133-restore-run').disabled,
   selectedFile:document.querySelector('#ep133-restore-file').files.length,
   summary:document.querySelector('#ep133-restore-summary').textContent
  }));
  console.log('RECONNECTED RESTORE PREFLIGHT',JSON.stringify(reopened));
  if(reopened.enabled)await page.locator('#ep133-restore-run').click();
  await expect(page.locator('#ep133-confirm-dialog')).toBeHidden({timeout:1000});
  expect(reopened.enabled,'stale Restore must be unavailable').toBe(false);
  expect(reopened.selectedFile,'allow selecting the original file again').toBe(0);
  expect(reopened.summary).toContain('SELECT A .TAR');
  await input.setInputFiles({name:'P02.tar',mimeType:'application/x-tar',buffer:Buffer.from(original)});
  await expect(page.locator('#ep133-restore-run')).toBeEnabled({timeout:12000});
  await page.locator('#ep133-restore-run').click();
  await expect(page.locator('#ep133-confirm-dialog')).toBeVisible();
  await page.locator('#ep133-confirm-cancel').click();
  await expect(page.locator('#ep133-confirm-dialog')).toBeHidden();
  const writes=await page.evaluate(()=>window.__fakeEp.requestLog.filter(r=>r.command===5&&([2,6,12].includes(r.sub)||r.sub===7&&r.type===1)));
  expect(writes).toEqual([]);
 });
}
