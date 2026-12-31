import{test,expect}from '@playwright/test';
import{fileURLToPath}from 'node:url';

const checkpointModule='/js/ep133/projectRecovery.js';
const openRecovery=async page=>{
  await page.addInitScript({path:fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url))});
  await page.goto('/');
  const ids=await page.evaluate(async modulePath=>{
    const {createBrowserProjectRecoveryStore,createProjectRecoveryCheckpoint}=await import(modulePath);
    const store=createBrowserProjectRecoveryStore();
    // A proven different unit's unresolved record does not block this EP.
    // The local checkpoint deletion/race assertions remain identical.
    const {createRecoveryIdentityProof}=await import('/js/ep133/recoveryIdentityProof.js');
    const device={sku:'TE032AS001',metadata:{os_version:'2.5.1',serial:'PROJECT-FOREIGN-FIXTURE'}};
    device.recoveryIdentityProof=await createRecoveryIdentityProof(device,{
      greetText:'os_version:2.5.1;serial:PROJECT-FOREIGN-FIXTURE;',assertOrigin(){}
    });
    const ids=[];
    for(const [number,status,at] of [['01','verified','2026-01-02'],['02','requires-recovery','2026-01-01']]){
      const data=new Uint8Array([1,2,3,4]);
      const record=createProjectRecoveryCheckpoint({
        device,projectNumber:number,destinationFid:3000+Number(number),parentFid:2000,
        backup:{data},candidate:data,createdAt:at
      });
      await store.saveCheckpoint(record);
      await store.updateCheckpoint(record.id,{status,updatedAt:at});
      ids.push(record.id);
    }
    return ids;
  },checkpointModule);
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
  await page.locator('#ep133-view-projects').click();
  await expect(page.locator('.ep-project-row')).toHaveCount(2);
  await page.locator('#ep133-project-recovery').click();
  await expect(page.locator('.ep-recovery-row')).toHaveCount(2);
  return ids;
};
const getIds=page=>page.evaluate(async modulePath=>{
  const {createBrowserProjectRecoveryStore}=await import(modulePath);
  return (await createBrowserProjectRecoveryStore().listCheckpoints()).map(item=>item.id);
},checkpointModule);

test('project checkpoint deletion cannot follow a changed selection behind the confirmation',async({page})=>{
  const ids=await openRecovery(page);
  const deleteButton=page.locator('#ep133-recovery-delete');
  await expect(page.locator('.ep-recovery-row.selected')).toContainText('P01');
  await deleteButton.click();
  const confirm=page.locator('#ep133-confirm-ok');
  await expect(confirm).toBeFocused();
  // Real keyboard navigation must stay in the confirmation.
  for(const key of ['Shift+Tab','Shift+Tab','Tab','Tab']){
    await page.keyboard.press(key);
    await expect(page.locator('#ep133-confirm-dialog :focus')).toHaveCount(1);
    await expect(page.locator('.ep-recovery-row.selected')).toContainText('P01');
  }
  await expect.poll(()=>getIds(page)).toEqual(ids);
  // Independently exercise the stale-target guard if selection changes externally.
  await page.locator('.ep-recovery-row').filter({hasText:'P02'}).evaluate(row=>row.click());
  await expect(page.locator('.ep-recovery-row.selected')).toContainText('P02');
  await expect(deleteButton).toBeDisabled();
  await confirm.click();
  await expect.poll(()=>getIds(page)).toEqual(ids);
  await expect(page.locator('#ep133-recovery-detail')).toContainText('P02');

  await page.locator('.ep-recovery-row').filter({hasText:'P01'}).click();
  await deleteButton.click();
  await confirm.click();
  await expect.poll(()=>getIds(page)).toEqual([ids[1]]);
  await expect(page.locator('.ep-recovery-row.selected')).toContainText('P02');
});

test('project checkpoint that became unresolved after the prompt remains on disk',async({page})=>{
  const ids=await openRecovery(page);
  await page.locator('#ep133-recovery-delete').click();
  const confirm=page.locator('#ep133-confirm-ok');
  await expect(confirm).toBeFocused();
  await page.evaluate(async({modulePath,id})=>{
    const {createBrowserProjectRecoveryStore}=await import(modulePath);
    await createBrowserProjectRecoveryStore().updateCheckpoint(id,{status:'requires-recovery'});
  },{modulePath:checkpointModule,id:ids[0]});
  await confirm.click();
  await expect(page.locator('#ep133-status')).toContainText('Unresolved recovery checkpoints cannot be deleted.');
  await expect(page.locator('#ep133-recovery-delete')).toBeDisabled();
  await expect.poll(()=>getIds(page)).toEqual(ids);
});

test('checkpoint deletion checks eligibility and deletes in a single IndexedDB write transaction',async({page})=>{
  const [id]=await openRecovery(page);
  const result=await page.evaluate(async({modulePath,id})=>{
    const {createBrowserProjectRecoveryStore}=await import(modulePath);
    const firstTab=createBrowserProjectRecoveryStore();
    const before=await firstTab.getCheckpoint(id);
    const secondTab=await new Promise((resolve,reject)=>{
      const request=indexedDB.open('speeduppercut-project-recovery',1);
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(request.error);
    });
    try{
      // Commit a status change queued before the first tab's deletion transaction.
      const writing=secondTab.transaction('checkpoints','readwrite');
      const writerFinished=new Promise((resolve,reject)=>{
        writing.oncomplete=resolve;
        writing.onabort=()=>reject(writing.error);
      });
      writing.objectStore('checkpoints').put({...before,status:'requires-recovery'});
      const transaction=IDBDatabase.prototype.transaction;
      const modes=[];
      IDBDatabase.prototype.transaction=function(names,mode,...rest){
        if(this!==secondTab&&names==='checkpoints')modes.push(mode);
        return transaction.call(this,names,mode,...rest);
      };
      let deletionError='';
      try{
        await firstTab.deleteCheckpoint(id);
      }catch(error){
        deletionError=error.message;
      }finally{
        IDBDatabase.prototype.transaction=transaction;
      }
      await writerFinished;
      return {before:before.status,after:(await firstTab.getCheckpoint(id))?.status??null,modes,deletionError};
    }finally{secondTab.close();}
  },{modulePath:checkpointModule,id});
  expect(result).toEqual({
    before:'verified',after:'requires-recovery',modes:['readwrite'],
    deletionError:'Unresolved recovery checkpoints cannot be deleted.'
  });
});
