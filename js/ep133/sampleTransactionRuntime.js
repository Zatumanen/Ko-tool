import{createBrowserSampleRecoveryStore}from './sampleRecovery.js?v=20261001-1';
import{
  createSampleTransactionJournal,createJournaledSampleFileOps,sampleOperationFromLabel
}from './sampleTransactionJournal.js?v=20261001-1';
import{
  verifySampleRecoveryTransactionState,assertSampleRecoveryDevice
}from './sampleRecoveryVerifier.js?v=20261008-1';
import{BACKUP_SAMPLE_RESTORE_LABEL,isSampleRecoveryVerificationAcknowledgable}from './sampleTransactionContract.js?v=20261008-1';
import{captureSampleRecoveryOrigin}from './deviceRecoveryRuntimeBridge.js';
import{onDeviceRuntimeChange,deviceRuntime}from './deviceRuntime.js';
import{classifyRecoveryDevice,requireLiveRecoveryIdentityProof}from './recoveryIdentityProof.js';

export function createSampleTransactionRuntime({
  getConnectedDeviceInfo,recoveryStore=createBrowserSampleRecoveryStore(),onRecoveryEvent=()=>{}
}={}){
  const journal=createSampleTransactionJournal({recoveryStore,getConnectedDeviceInfo});
  let recoveryEventHandler=typeof onRecoveryEvent==='function'?onRecoveryEvent:()=>{};
  const publishRecoveryEvent=event=>{
    try{recoveryEventHandler(event);}catch(error){console.error('Failed to publish sample recovery event',error);}
  };
  const setRecoveryEventHandler=handler=>{
    recoveryEventHandler=typeof handler==='function'?handler:()=>{};
  };

  const captureOrigin=()=>captureSampleRecoveryOrigin(getConnectedDeviceInfo());
  const sameOrigin=(a,b)=>a.connected===b.connected&&a.connectionEpoch===b.connectionEpoch&&a.deviceKey===b.deviceKey&&
    a.unitDigest===b.unitDigest&&a.bindingDigest===b.bindingDigest&&a.sku===b.sku&&a.firmware===b.firmware&&
    a.owned===b.owned&&a.ownershipGeneration===b.ownershipGeneration&&a.operationGeneration===b.operationGeneration&&
    a.operationId===b.operationId&&a.operationMode===b.operationMode;
  const assertCurrentOrigin=(origin,transaction,{readOnly=false}={})=>{
    const current=captureOrigin();
    if(!sameOrigin(origin,current)||(current.connected&&(!current.owned||current.safetyStatus==='unsafe'))||
      (readOnly&&current.operationMode!==null&&current.operationMode!=='read'))
      throw new Error('Sample recovery origin session or authority changed; verify again on the original EP.');
    if(transaction)assertSampleRecoveryDevice(transaction,getConnectedDeviceInfo());
    if(current.connected)deviceRuntime.assertRecoveryBinding(current.bindingDigest,current.unitDigest);
  };
  const rescanMatchingJournal=transaction=>{
    const current=captureOrigin();
    if(current.connected&&current.owned&&classifyRecoveryDevice(transaction?.device,getConnectedDeviceInfo())==='matched')
      publishRecoveryEvent({type:'rescan',origin:current}); // A new scan request, never the old required/verified/ack event.
  };
  const publishScopedRecoveryEvent=(event,origin,transaction)=>{
    const current=captureOrigin();
    if(!sameOrigin(origin,current)||classifyRecoveryDevice(transaction?.device,getConnectedDeviceInfo())!=='matched'){
      rescanMatchingJournal(transaction);
      return;
    }
    publishRecoveryEvent({...event,origin});
    if(!sameOrigin(origin,captureOrigin()))rescanMatchingJournal(transaction);
  };
  const storageAuthority=(origin,transaction)=>{
    const assertBeforePersist=()=>assertCurrentOrigin(origin,transaction,{readOnly:true});
    return{
      assertBeforePersist,
      subscribeInvalidation:invalidate=>onDeviceRuntimeChange(()=>{
        try{assertBeforePersist();}catch(error){invalidate(error);}
      })
    };
  };
  const guardedRecoveryReads=(fileOps,origin,transaction)=>{
    if(typeof fileOps?.listDirectory!=='function'||typeof fileOps?.getFileMetadata!=='function')
      throw new TypeError('Sample recovery verification requires FILE list and metadata reads.');
    const read=method=>async(...args)=>{
      assertCurrentOrigin(origin,transaction,{readOnly:true});
      const result=await fileOps[method](...args);
      assertCurrentOrigin(origin,transaction,{readOnly:true});
      return result;
    };
    return Object.freeze({listDirectory:read('listDirectory'),getFileMetadata:read('getFileMetadata')});
  };

  const run=async({label,operation,fileOps,assertRestoreSession}={})=>{
    if(typeof operation!=='function')throw new TypeError('Sample transaction runtime requires an operation.');
    const restore=label===BACKUP_SAMPLE_RESTORE_LABEL;
    if(restore){
      if(typeof assertRestoreSession!=='function')throw new Error('Sample restore needs its originating session guard.');
      assertRestoreSession();
      if(!journal.persistent)throw new Error('Sample restore needs a persistent recovery journal before upload.');
      requireLiveRecoveryIdentityProof(getConnectedDeviceInfo());
    }
    const sampleOperation=restore?'upload':sampleOperationFromLabel(label);
    if(!sampleOperation)return operation(fileOps);

    const origin=captureOrigin();
    const transaction=await journal.begin({
      operation:sampleOperation,label,detail:{coordinator:'filesystem.withFileTransaction'}
    });
    const notifyRequired=reason=>{
      // A failure from the old transaction must not install a recovery gate on a replacement EP.
      if(restore){try{assertRestoreSession();}catch{rescanMatchingJournal(transaction);return;}}
      publishScopedRecoveryEvent({type:'required',transactionId:transaction.id,operation:sampleOperation,reason},origin,transaction);
    };
    let precheckComplete=false;
    const ensurePrecheckComplete=async()=>{
      if(precheckComplete)return;
      await journal.completePhase(transaction.id,'PRECHECK',{label});
      precheckComplete=true;
    };
    const journaledOps=createJournaledSampleFileOps({
      fileOps,journal,transactionId:transaction.id,ensurePrecheckComplete,
      assertRestoreSession:restore?assertRestoreSession:undefined
    });

    try{
      assertCurrentOrigin(origin,transaction);
      if(restore)assertRestoreSession();
      const result=await operation(journaledOps);
      assertCurrentOrigin(origin,transaction);
      if(restore)assertRestoreSession();
      await ensurePrecheckComplete();
      await journal.succeed(transaction.id,{label});
      return result;
    }catch(error){
      if(!precheckComplete){
        try{await journal.failPhase(transaction.id,'PRECHECK',error,{label});}catch{}
      }
      try{
        const failed=await journal.fail(transaction.id,error,{label});
        if(failed?.recoveryDetail?.requiresRecovery===true||failed?.status==='requires-recovery'){
          notifyRequired(String(error?.message||failed?.recoveryDetail?.reason||'Sample recovery required.'));
        }
      }catch(journalError){
        if(restore&&precheckComplete)notifyRequired('Sample restore journal could not be finalized; do not retry an uncertain write.');
      }
      throw error;
    }
  };

  const verifyTransaction=async(id,fileOps)=>{
    const origin=captureOrigin();
    const transaction=await recoveryStore.getTransaction(id);
    if(!transaction)throw new Error('Sample recovery transaction was not found: '+String(id||''));
    if(String(transaction.status||transaction.transactionStatus)!=='requires-recovery')
      throw new Error('Only sample transactions requiring recovery can be verified.');
    assertCurrentOrigin(origin,transaction,{readOnly:true});
    const report=await verifySampleRecoveryTransactionState(transaction,{
      fileOps:guardedRecoveryReads(fileOps,origin,transaction),device:getConnectedDeviceInfo()
    });
    assertCurrentOrigin(origin,transaction,{readOnly:true});
    const recoveryDetail={
      ...(transaction.recoveryDetail&&typeof transaction.recoveryDetail==='object'?transaction.recoveryDetail:{}),
      requiresRecovery:true,verification:report
    };
    const updated=await recoveryStore.updateTransaction(transaction.id,{recoveryDetail},storageAuthority(origin,transaction));
    publishScopedRecoveryEvent({
      type:'verified',transactionId:transaction.id,operation:transaction.operation,verification:report
    },origin,transaction);
    assertCurrentOrigin(origin,transaction,{readOnly:true});
    return updated;
  };

  const acknowledgeTransaction=async(id,fileOps)=>{
    const origin=captureOrigin();
    const transaction=await recoveryStore.getTransaction(id);
    if(!transaction)throw new Error('Sample recovery transaction was not found: '+String(id||''));
    if(String(transaction.status||transaction.transactionStatus)!=='requires-recovery')
      throw new Error('Only sample transactions requiring recovery can be acknowledged.');
    assertCurrentOrigin(origin,transaction,{readOnly:true});
    const verified=await verifySampleRecoveryTransactionState(transaction,{
      fileOps:guardedRecoveryReads(fileOps,origin,transaction),device:getConnectedDeviceInfo()
    });
    if(!isSampleRecoveryVerificationAcknowledgable(verified))
      throw new Error('Sample recovery state is not specific enough to acknowledge safely.');
    const current=await recoveryStore.getTransaction(id);
    assertCurrentOrigin(origin,transaction,{readOnly:true});
    const reviewed=transaction.recoveryDetail?.verification;
    if(!reviewed||!isSampleRecoveryVerificationAcknowledgable(reviewed)||
      reviewed.classification!==verified.classification||
      JSON.stringify(reviewed.affectedSlots)!==JSON.stringify(verified.affectedSlots)||
      current?.recoveryDetail?.verification?.verifiedAt!==reviewed.verifiedAt||
      (current?.status||current?.transactionStatus)!=='requires-recovery')
      throw new Error('Sample state changed or was not reviewed. Verify again before acknowledging.');
    const acknowledgedAt=new Date().toISOString();
    const updated=await recoveryStore.updateTransaction(id,{
      status:'acknowledged',transactionStatus:'acknowledged',
      recoveryDetail:{
        ...(current?.recoveryDetail&&typeof current.recoveryDetail==='object'?current.recoveryDetail:{}),
        requiresRecovery:false,verification:verified,acknowledgedAt,
        acknowledgment:'Current authoritative device state was reviewed; recovery did not mutate the device.'
      }
    },storageAuthority(origin,transaction));
    publishScopedRecoveryEvent({
      type:'acknowledged',transactionId:transaction.id,operation:transaction.operation,verification:verified
    },origin,transaction);
    assertCurrentOrigin(origin,transaction,{readOnly:true});
    return updated;
  };

  return Object.freeze({
    persistent:journal.persistent,run,setRecoveryEventHandler,
    getTransaction:id=>journal.getTransaction(id),
    listTransactions:()=>journal.listTransactions(),
    deleteTransaction:id=>journal.deleteTransaction(id),
    verifyTransaction,acknowledgeTransaction
  });
}
