import test from 'node:test';
import assert from 'node:assert/strict';
import {createEpBackupBundle} from '../js/ep133/backupBundle.js';
import {createBackupRestoreController} from '../js/ep133/ui/backupRestoreController.js';
import {createFeedbackController} from '../js/ep133/ui/feedback.js';
import {patchProjectArchiveMembers} from '../js/ep133/projectArchive.js';

const emptyTar=()=>new Uint8Array(1024);
const tarWithSample=slot=>{
  const pad=new Uint8Array(26);
  pad[1]=slot;pad[16]=100;pad[20]=255;pad[24]=60;
  return patchProjectArchiveMembers(emptyTar(),{'pads/a/p01':pad});
};

const fakeElement=()=>({
  hidden:true,disabled:false,dataset:{},innerHTML:'',textContent:'',value:'',
  addEventListener(){},append(){},querySelector(){return null;}
});

async function fixture({deferPreflight=false,archive=emptyTar(),refs=[],previewError,writeError,select=true,holdVerification=null,failVerification=null}={}){
  const previousDocument=globalThis.document;
  globalThis.document={createElement:()=>fakeElement()};
  let session='device-a:epoch-1',approved=null,queueWait=null,queueEnter=null,afterConfirmation=false;
  const writes=[];
  const transactions=[],statuses=[],verificationCalls=[],prompts=[];
  let enterVerification,releaseVerification;
  const verificationEntered=new Promise(resolve=>{enterVerification=resolve;});
  const verificationReleased=new Promise(resolve=>{releaseVerification=resolve;});
  const verify=async stage=>{
    verificationCalls.push(stage);
    if(stage===holdVerification){
      enterVerification();
      await verificationReleased;
    }
    return stage!==failVerification;
  };
  const queued=new Promise(resolve=>{queueEnter=resolve;});
  const stalled=new Promise(resolve=>{queueWait=resolve;});
  const device={sku:'TE032AS001',metadata:{os_version:'2.5.1'}};
  const sample=Uint8Array.of(1,2);
  const {blob}=await createEpBackupBundle({
    scope:'project',device,projects:[{project:'02',data:archive,
      dependencies:{referencedSampleSlots:refs}}],
    samples:refs.map(slot=>({slot,data:sample,metadata:{}}))
  });
  const button=fakeElement();
  const detail=fakeElement(),progress=fakeElement();
  const previewCalls=[],approvals=[];
  const uploadProjectArchive=Object.assign(async(file,options)=>{
    options.assertSession?.();
    if(writeError)throw writeError;
    writes.push({name:file.name,session,options});
  },{
    preview:async(file,options)=>{
      previewCalls.push({file,options});
      if(previewError)throw previewError;
      return{original:{crc32:'01234567'},candidate:{crc32:'89abcdef'}};
    }
  });
  const controller=createBackupRestoreController({
    dialog:{...fakeElement(),querySelector:selector=>selector==='#ep133-backup-detail'?detail:selector==='#ep133-backup-operation'?progress:null},restoreButton:button,restoreSummary:fakeElement(),
    restoreProjectSelect:fakeElement(),getConnectedDeviceInfo:()=>device,
    getActiveDeviceProfile:()=>({sampleTransfers:true,playModes:[],sampleBars:{writeValues:[]}}),
    captureBatchSession:()=>session,
    assertBatchSession:token=>{if(token!==session)throw new Error('EP device session changed; restore rejected.');},
    withFileTransaction:async(label,operation)=>{
      transactions.push(label);
      if(deferPreflight&&afterConfirmation&&label==='backup restore preflight'){
        queueEnter();
        await stalled;
      }
      return operation({
        listDirectory:async(nodeId)=>nodeId===0
          ?[{nodeId:1000,fileName:'/sounds',fileType:'folder'}]:[],
        getFileMetadata:async()=>({}),
        getFile:async()=>({data:sample}),
        uploadSampleToSlot:async({destinationId})=>{writes.push('SAMPLE '+destinationId);return destinationId;},
        deleteFile:async()=>{writes.push('DELETE');}
      });
    },
    uploadProjectArchive,prepareSampleTransferMetadata:data=>data,
    confirmAction:(message,{signal}={})=>{
      prompts.push(message);
      approvals.push(signal);
      return new Promise(resolve=>{
        approved=resolve;
        signal?.addEventListener('abort',()=>resolve(false),{once:true});
      });
    },
    readDevice:()=>verify('library'),refreshProjects:()=>verify('projects'),listProjectRecoveryCheckpoints:async()=>[],markDeviceUnsafe:()=>{},
    setStatus:status=>statuses.push(status),setGlobalProgress(){},hideGlobalProgress(){}
  });
  const restoreFile=new File([blob],'backup.zip',{type:'application/zip'});
  if(select){
    await controller.onRestoreFile(restoreFile);
    assert.equal(button.disabled,false,'preflight permits a restorable project');
  }
  return{
    controller,writes,transactions,previewCalls,restoreFile,statuses,prompts,approvals,verificationCalls,verificationEntered,releaseVerification,detail,
    decline:()=>approved(false),
    swap:()=>{session='device-b:epoch-2';},
    accept:()=>{afterConfirmation=true;assert.ok(approved);approved(true);},
    queued,release:()=>queueWait(),
    cleanup:()=>{globalThis.document=previousDocument;}
  };
}

test('legacy ZIP rejects a manifest dependency absent from its project before FILE',async()=>{
  const f=await fixture({refs:[8],select:false});
  try{
    await assert.rejects(f.controller.onRestoreFile(f.restoreFile),/manifest.*project.*dependencies/i);
    assert.deepEqual(f.transactions,[]);
    assert.deepEqual(f.writes,[]);
  }finally{f.cleanup();}
});

test('legacy ZIP verifies the inactive project before writing any bundled sample',async()=>{
  const f=await fixture({archive:tarWithSample(8),refs:[8],previewError:Error('destination currently active')});
  try{
    const pending=f.controller.executeRestore();
    f.accept();
    await assert.rejects(pending,/currently active/i);
    assert.deepEqual(f.writes,[]);
    assert.deepEqual(f.previewCalls[0].options.plannedSampleSlots,[8]);
    assert.equal(f.previewCalls[0].options.requireInactive,true);
  }finally{f.cleanup();}
});

for(const writeError of [
  Error('project PUT outcome unknown'),
  Object.assign(Error('project write rolled back'),{projectRollbackSucceeded:true})
]){
  test('legacy ZIP keeps verified samples after '+writeError.message,async()=>{
    const f=await fixture({archive:tarWithSample(8),refs:[8],writeError});
    try{
      const pending=f.controller.executeRestore();
      f.accept();
      await assert.rejects(pending,/Restored samples were retained for recovery/);
      assert.deepEqual(f.writes,['SAMPLE 8']);
    }finally{f.cleanup();}
  });
}

test('legacy ZIP binds the project write to preview CRCs after sample readback',async()=>{
  const f=await fixture({archive:tarWithSample(8),refs:[8]});
  try{
    const pending=f.controller.executeRestore();
    f.accept();
    await pending;
    assert.equal(f.writes[0],'SAMPLE 8');
    assert.equal(f.writes[1].options.expectedOriginalCrc32,'01234567');
    assert.equal(f.writes[1].options.expectedCandidateCrc32,'89abcdef');
    assert.equal(f.previewCalls.length,1);
  }finally{f.cleanup();}
});

test('stale Restore preflight never prompts for confirmation on another session',async()=>{
  const f=await fixture();
  try{
    f.swap();
    const execution=f.controller.executeRestore();
    // Complete the old undesired prompt so the baseline assertion cannot hang.
    if(f.prompts.length)f.accept();
    await assert.rejects(execution,/session changed|restore rejected/i);
    assert.deepEqual(f.prompts,[],'old Restore approval must not be presented for a replacement device');
    assert.deepEqual(f.writes,[]);
  }finally{f.cleanup();}
});

test('disconnect invalidation keeps a pending ZIP preflight from repopulating Restore',async()=>{
  const f=await fixture({select:false});
  try{
    let release,entered;
    const reading=new Promise(resolve=>{entered=resolve;});
    const gate=new Promise(resolve=>{release=resolve;});
    const file={name:f.restoreFile.name,size:f.restoreFile.size,arrayBuffer:async()=>{
      entered();
      await gate;
      return f.restoreFile.arrayBuffer();
    }};
    const pending=f.controller.onRestoreFile(file);
    await reading;
    f.swap();
    f.controller.invalidateRestorePreflight();
    release();
    await pending;
    assert.equal(f.controller.getState().restoreKind,null);
    assert.deepEqual(f.transactions,[],'the abandoned archive must never start device preflight');
    assert.deepEqual(f.writes,[]);

    await f.controller.onRestoreFile(f.restoreFile);
    assert.equal(f.controller.getState().restoreKind,'bundle');
    assert.deepEqual(f.transactions,['backup restore preflight']);
    assert.deepEqual(f.writes,[]);
  }finally{f.cleanup();}
});

test('a preflight read rejection after invalidation is ignored, unlike a current rejection',async()=>{
  const f=await fixture({select:false});
  try{
    let rejectRead;
    const file={name:f.restoreFile.name,size:f.restoreFile.size,
      arrayBuffer:()=>new Promise((resolve,reject)=>{rejectRead=reject;})};
    const pending=f.controller.onRestoreFile(file);
    f.swap();
    f.controller.invalidateRestorePreflight();
    rejectRead(Error('abandoned device read failed'));
    const stale=await pending.then(()=>null,error=>error);
    assert.equal(stale,null,'a stale failure must not reach the current dialog error handler');
    const current=f.controller.onRestoreFile(file);
    rejectRead(Error('current device read failed'));
    await assert.rejects(current,/current device read failed/);
  }finally{f.cleanup();}
});

test('disconnect retires only the already-open Restore approval without any writer',async()=>{
  const f=await fixture();
  try{
    const pending=f.controller.executeRestore();
    assert.equal(f.prompts.length,1);
    f.swap();
    f.controller.invalidateRestorePreflight();
    // Release the old unowned baseline prompt so the expected RED is finite.
    f.decline();
    await pending;
    assert.equal(f.approvals[0]?.aborted,true);
    assert.deepEqual(f.writes,[]);
  }finally{f.cleanup();}
});

test('aborting a superseded confirmation cannot close the unrelated current modal',async()=>{
  const dialog=fakeElement(),message=fakeElement();
  const button=()=>({...fakeElement(),focus(){}});
  const {confirmAction,resolveConfirm}=createFeedbackController({
    confirmDialog:dialog,confirmMessage:message,confirmOk:button(),confirmCancel:button()
  });
  const restore=new AbortController();
  const old=confirmAction('Restore?',{signal:restore.signal});
  const unrelated=confirmAction('Other operation?');
  assert.equal(await old,false);
  restore.abort();
  assert.equal(dialog.hidden,false);
  assert.equal(message.textContent,'Other operation?');
  resolveConfirm(true);
  assert.equal(await unrelated,true);

  const next=new AbortController();
  const exact=confirmAction('Current Restore?',{signal:next.signal});
  next.abort();
  assert.equal(dialog.hidden,true,'only the matching confirmation closes');
  resolveConfirm(true); // releases baseline if ownership is not implemented
  assert.equal(await exact,false);
});

test('restore confirmation cannot authorize another connected session with the same SKU/firmware',async()=>{
  const f=await fixture();
  try{
    const pending=f.controller.executeRestore();
    f.swap();
    f.accept();
    await assert.rejects(pending,/session changed|restore rejected/i);
    assert.equal(f.writes.length,0,'zero project or sample mutations on the replacement EP');
  }finally{f.cleanup();}
});

test('restore preflight queued after approval fails closed when session changes before lease execution',async()=>{
  const f=await fixture({deferPreflight:true});
  try{
    const pending=f.controller.executeRestore();
    f.accept();
    await f.queued;
    f.swap();
    f.release();
    await assert.rejects(pending,/session changed|restore rejected/i);
    assert.equal(f.writes.length,0);
  }finally{f.cleanup();}
});

for(const stage of ['library','projects']){
  test('restore never reports VERIFIED after the original session changes during '+stage+' verification',async()=>{
    const f=await fixture({holdVerification:stage});
    try{
      const pending=f.controller.executeRestore();
      f.accept();
      await f.verificationEntered;
      assert.equal(f.writes.length,1,'the original authorized writer already completed');
      f.swap();
      f.releaseVerification();
      const result=await pending.then(()=>null,error=>error);
      assert.deepEqual(f.statuses,[],'the disconnected restore must not publish a verified result');
      assert.match(result?.message||'',/session changed/i);
      assert.deepEqual(f.verificationCalls,stage==='library'?['library']:['library','projects']);
      assert.equal(f.writes.length,1,'no second write or retry');
    }finally{f.cleanup();}
  });
}

for(const [stage,view] of [['library','SAMPLE LIBRARY AND PROJECTS'],['projects','PROJECTS']]){
  test('restore distinguishes the verified write from an unsuccessful '+stage+' refresh',async()=>{
    const f=await fixture({failVerification:stage});
    try{
      const pending=f.controller.executeRestore();
      f.accept();
      await pending;
      assert.equal(f.writes.length,1,'the original writer completed and was never retried');
      assert.deepEqual(f.statuses,['RESTORE P02 WRITTEN · REFRESH INCOMPLETE']);
      assert.deepEqual(f.verificationCalls,stage==='library'?['library']:['library','projects']);
      assert.match(f.detail.textContent,new RegExp(view+' NOT REFRESHED.*NO NEED TO RESTORE AGAIN'));
    }finally{f.cleanup();}
  });
}

test('restore on the same authorized session keeps strict project writer admission',async()=>{
  const f=await fixture();
  try{
    const pending=f.controller.executeRestore();
    f.accept();
    await pending;
    assert.equal(f.writes.length,1);
    assert.equal(f.writes[0].name,'P02.tar');
    assert.deepEqual(f.statuses,['RESTORE P02 VERIFIED']);
    assert.deepEqual(f.verificationCalls,['library','projects']);
    assert.equal(typeof f.writes[0].options.assertSession,'function',
      'the queued project writer must check approval inside its own FILE lease');
    f.writes[0].options.assertSession();
  }finally{f.cleanup();}
});

test('legacy TAR Restore rejects invalid sizes before reading file bytes',async()=>{
  const f=await fixture();
  try{
    const transactions=f.transactions.length;
    for(const size of [0,1023,1025,128*1024*1024+512]){
      const file=new File([],'P02.tar');
      let reads=0;
      Object.defineProperty(file,'size',{value:size});
      file.arrayBuffer=async()=>{reads++;throw Error('Unexpected TAR read');};
      await assert.rejects(f.controller.onRestoreFile(file),/TAR.*invalid size/i);
      assert.equal(reads,0);
    }
    assert.equal(f.transactions.length,transactions);
    assert.deepEqual(f.writes,[]);
  }finally{f.cleanup();}
});

test('legacy TAR Restore rejects a short read before FILE preflight',async()=>{
  const f=await fixture();
  const file=new File([new Uint8Array(1024)],'P02.tar');
  file.arrayBuffer=async()=>new ArrayBuffer(512);
  try{
    const transactions=f.transactions.length;
    await assert.rejects(f.controller.onRestoreFile(file),/TAR size changed during read/i);
    assert.equal(f.transactions.length,transactions);
    assert.deepEqual(f.writes,[]);
  }finally{f.cleanup();}
});

async function recoveryFixture(){
  const previousDocument=globalThis.document;
  globalThis.document={createElement:()=>fakeElement()};
  const records=[
    {id:'checkpoint-a',status:'verified',project:{number:'01'}},
    {id:'checkpoint-b',status:'verified',project:{number:'02'}}
  ];
  const rows=records.map(record=>({dataset:{recoveryId:record.id}}));
  const writes=[],statuses=[];
  let restore,approve,showPrompt,session='first';
  const prompt=new Promise(resolve=>{showPrompt=resolve;});
  const controller=createBackupRestoreController({
    dialog:fakeElement(),restoreProjectSelect:fakeElement(),
    recoveryList:{...fakeElement(),querySelectorAll:()=>rows},
    recoveryDetail:fakeElement(),
    recoveryRestoreButton:{...fakeElement(),addEventListener(type,handler){if(type==='click')restore=handler;}},
    listProjectRecoveryCheckpoints:async()=>records,
    getProjectRecoveryCheckpoint:async id=>records.find(record=>record.id===id),
    captureBatchSession:()=>session,
    assertBatchSession:token=>{if(token!==session)throw Error('Recovery session changed');},
    withFileTransaction:async()=>{},
    uploadProjectArchive:async()=>{},
    restoreProjectRecoveryCheckpoint:async(id,options)=>{
      options.assertSession?.();
      writes.push({id,options});
    },
    confirmAction:message=>new Promise(resolve=>{approve=resolve;showPrompt(message);}),
    setStatus:message=>statuses.push(message)
  });
  await controller.open('recovery');
  return{restore,approve:()=>approve(true),prompt,writes,statuses,
    swap:()=>{session='replacement';},selectOther:()=>rows[1].onclick(),
    cleanup:()=>{globalThis.document=previousDocument;}
  };
}

for(const [scenario,promptChange,reason]of [
  ['device session changes',fixture=>fixture.swap(),/session changed/i],
  ['checkpoint selection changes',fixture=>fixture.selectOther(),/checkpoint.*changed/i]
]){
  test('recovery approval cannot authorize another target when '+scenario,async()=>{
    const f=await recoveryFixture();
    try{
      const operation=f.restore();
      assert.match(await f.prompt,/original P01/);
      await promptChange(f);
      f.approve();
      await operation;
      assert.deepEqual(f.writes,[]);
      assert.match(f.statuses.at(-1),reason);
    }finally{f.cleanup();}
  });
}

test('recovery approval passes the original checkpoint and session check to the writer',async()=>{
  const f=await recoveryFixture();
  try{
    const operation=f.restore();
    await f.prompt;
    f.approve();
    await operation;
    assert.equal(f.writes.length,1);
    assert.equal(f.writes[0].id,'checkpoint-a');
    assert.equal(f.writes[0].options.requireInactive,true);
    f.writes[0].options.assertSession();
    f.swap();
    assert.throws(()=>f.writes[0].options.assertSession(),/session changed/i);
  }finally{f.cleanup();}
});
