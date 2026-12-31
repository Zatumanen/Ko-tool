import test from 'node:test';
import assert from 'node:assert/strict';
import{createBackupRestoreController}from '../js/ep133/ui/backupRestoreController.js';
import{createProjectRecoveryCheckpoint}from '../js/ep133/projectRecovery.js';
import{proofDevice}from './helpers/recovery-proof.mjs';

const element=()=>({
  hidden:true,dataset:{},textContent:'',
  addEventListener(type,callback){if(type==='click')this.click=callback;},
  querySelector(){return null;},querySelectorAll(){return [];}
});
const deferred=()=>{
  let resolve,reject;
  const promise=new Promise((done,fail)=>{resolve=done;reject=fail;});
  return{promise,resolve,reject};
};

for(const rejectLookup of [false,true]){
  test('Recovery download ignores a late lookup '+(rejectLookup?'failure':'success')+' once Restore owns progress',async()=>{
    const dialog=element(),download=element(),restore=element(),phase=element(),detail=element(),progress=element(),list=element();
    const map={'#ep133-backup-phase':phase,'#ep133-backup-detail':detail,'#ep133-backup-operation':progress};
    dialog.querySelector=selector=>map[selector]||null;
    const data=Uint8Array.of(1,2,3,4);
    const device=await proofDevice({sku:'TE032AS001',metadata:{serial:'RECOVERY-DOWNLOAD-FIXTURE',os_version:'2.5.1'}});
    const record={...createProjectRecoveryCheckpoint({
      device,projectNumber:'02',destinationFid:3002,parentFid:2000,
      backup:{data},candidate:data
    }),status:'verified',transactionStatus:'succeeded'};
    const lookup=deferred(),restoreStarted=deferred(),restoreFinished=deferred();
    let reads=0,saves=0;
    const controller=createBackupRestoreController({
      dialog,recoveryList:list,recoveryDetail:element(),recoveryDownloadButton:download,recoveryRestoreButton:restore,
      getConnectedDeviceInfo:()=>device,
      listProjectRecoveryCheckpoints:async()=>[record],
      getProjectRecoveryCheckpoint:()=>++reads===1?lookup.promise:Promise.resolve(record),
      captureBatchSession:()=>1,assertBatchSession:token=>assert.equal(token,1),
      withFileTransaction:()=>assert.fail('No FILE transport in this controller test'),
      uploadProjectArchive:()=>assert.fail('No archive writes in this controller test'),
      restoreProjectRecoveryCheckpoint:async id=>{
        assert.equal(id,record.id);
        restoreStarted.resolve();
        await restoreFinished.promise;
      },
      saveBlob:async()=>{saves++;return 'saved';}
    });
    await controller.open('recovery');
    assert.equal(restore.disabled,false); // The race requires an actually admitted Restore.
    download.click(); // Hold only the local archive lookup; allow the same-row Restore lookup through.
    const pendingRestore=restore.click();
    await restoreStarted.promise;
    assert.equal(reads,2);
    assert.equal(phase.textContent,'RECOVERY RESTORE');
    try{
      if(rejectLookup)lookup.reject(new Error('Old checkpoint read failed'));
      else lookup.resolve(record);
      await new Promise(setImmediate);
      assert.equal(saves,0);
      assert.equal(phase.textContent,'RECOVERY RESTORE');
      assert.equal(detail.textContent,'DEVICE OPERATION · DO NOT DISCONNECT');
      assert.equal(progress.dataset.state,'running');
    }finally{
      restoreFinished.resolve();
      await pendingRestore;
    }
  });
}
