import{
  TE_SYSEX_FILE_FILE_TYPE_FILE,TE_SYSEX_FILE_FILE_TYPE_DIR,
  TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_DELETED,
  TE_SYSEX_FILE_EVENT_FILE_MOVED,TE_SYSEX_FILE_EVENT_METADATA_UPDATED
}from '../constants.js?v=20261001-1';
import{decodeFileRights}from '../deviceCapabilities.js?v=20261001-1';

const describeDependencyLocations=blockers=>(blockers||[]).map(entry=>
  'SLOT '+String(entry.slot).padStart(3,'0')+': '+
    entry.references.map(ref=>'P'+String(ref.project||'??').padStart(2,'0')+' '+
      String(ref.group||'?').toUpperCase()+
      String(ref.pad||0).padStart(2,'0')).join(', ')
).join('; ');

const tagDependencyGuard=(operation,slots,action,confirmReferencedDelete=null)=>{
  Object.defineProperty(operation,'sampleDependencyGuard',{
    value:Object.freeze({slots:Object.freeze([...slots]),operation:action,confirmReferencedDelete}),
    configurable:false
  });
  return operation;
};

export function createSampleDeleteController({
  sampleStore,
  getSoundsParentId,getSoundsMetadata,
  isConnected,isSynchronized,hasPendingPropertyWrites,hasPendingIdentity=()=>false,
  confirmAction,withFileTransaction,captureBatchSession,assertBatchSession,getDeviceSessionToken,getDeviceRuntimeSnapshot,
  setMutating,setGlobalProgress,hideGlobalProgress,
  getFileInfo,getFileMetadata,deleteFile,
  waitForMetadataUpdate,syncMetadataAfterMutation,
  assertSlotsDeleted,renderDeviceStats,
  readDevice,logTechnical
}={}){
  const checksum=value=>{
    if(typeof value!=='number'&&!(typeof value==='string'&&/^\d+$/.test(value)))return null;
    const n=Number(value);
    return Number.isInteger(n)&&n>=0&&n<=0xffffffff?n:null;
  };
  const changed=()=>new Error('Sample slot changed before delete; reload the library and confirm again.');
  const requireOriginalIdentity=slot=>{
    const expected=checksum(slot?.meta?.crc);
    const id=slot?.id;
    if(!Number.isInteger(id)||id<1||id>999||(slot.nodeId??id)!==id||
      expected===null||typeof slot?.file?.name!=='string'||!slot.file.name||
      !Number.isInteger(slot.file.size)||slot.file.size<0)
      throw new Error('Sample identity is incomplete before delete; refresh the library and select the sample again.');
    return expected;
  };
  const requireCurrentIdentity=slot=>{
    const crc=requireOriginalIdentity(slot);
    if(slot.verification?.file!=='verified'||slot.verification?.metadata!=='verified'||
      slot.node?.fileType!=='file'||slot.node?.isDeletable!==true)
      throw new Error('Sample identity or delete permission is not verified; refresh the library and select the sample again.');
    return crc;
  };
  const sameIdentity=(selected,current)=>requireOriginalIdentity(selected)===requireCurrentIdentity(current)&&
    current.id===selected.id&&(current.nodeId??current.id)===(selected.nodeId??selected.id)&&
    current.file.name===selected.file.name&&current.file.size===selected.file.size&&
    current.meta.name===selected.meta.name;

  // Raw accepted events retire an intent before reconciliation waits for FILE.
  // Generation changes even for an identical name/size/CRC replacement.
  const revisions=new Map(),replacementRevisions=new Map(),intents=new WeakMap();
  const revision=id=>revisions.get(id)||0;
  let authorityGeneration=0;
  // A lost owner cannot reclaim a prior destructive intent by reacquiring
  // ownership on the same connection epoch before the queued send.
  const observeRuntime=state=>{
    if(state?.ownership?.status!=='owned'||state?.connection?.status!=='connected'||
      state?.safety?.status!=='safe'||state?.recovery?.hydrated!==true)authorityGeneration++;
  };
  const observeFileEvent=event=>{
    const type=event?.type;
    const occupancy=[TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,
      TE_SYSEX_FILE_EVENT_FILE_DELETED,TE_SYSEX_FILE_EVENT_FILE_MOVED].includes(type);
    const metadataIdentity=type===TE_SYSEX_FILE_EVENT_METADATA_UPDATED&&
      (Object.hasOwn(event.data?.metadata||{},'name')||Object.hasOwn(event.data?.metadata||{},'crc'));
    if(!occupancy&&!metadataIdentity)return;
    const ids=type===TE_SYSEX_FILE_EVENT_FILE_MOVED?[event.data?.oldNodeId,event.data?.nodeId]:[event.data?.nodeId];
    for(const value of ids){
      const id=Number(value);
      if(!Number.isInteger(id)||id<1||id>999)continue;
      revisions.set(id,revision(id)+1);
      if(type!==TE_SYSEX_FILE_EVENT_FILE_DELETED)
        replacementRevisions.set(id,revision(id));
    }
  };

  const assertOrigin=(sessionToken,parentId,expectedAuthority)=>{
    assertBatchSession(sessionToken);
    if(authorityGeneration!==expectedAuthority)throw changed();
    if(!isConnected()||!isSynchronized()||Number(getSoundsParentId())!==parentId||
      hasPendingPropertyWrites())throw changed();
  };
  const assertIdentitySettled=id=>{
    if(hasPendingIdentity(id)!==false)
      throw new Error('Sample identity is being reconciled after a device FILE event; refresh the library and select the sample again.');
  };
  const assertIntendedSlot=(slot,sessionToken,parentId)=>{
    assertOrigin(sessionToken,parentId,slot.authorityGeneration);
    assertIdentitySettled(slot.id);
    if(revision(slot.id)!==slot.revision||!sameIdentity(slot,sampleStore.getSlot(slot.id)))throw changed();
  };
  const captureDeleteIntent=targets=>{
    if(!targets?.length||!isConnected()||!isSynchronized())return null;
    if(hasPendingPropertyWrites())
      throw new Error('Wait for the pending sample property write to finish before deleting samples.');
    const sessionToken=captureBatchSession(),parentId=Number(getSoundsParentId());
    if(!Number.isInteger(parentId)||parentId<=0)throw changed();
    const seen=new Set();
    const canonicalTargets=targets.map(target=>{
      assertIdentitySettled(target.id);
      const current=sampleStore.getSlot(target.id);
      if(seen.has(target.id)||!sameIdentity(target,current))throw changed();
      seen.add(target.id);
      return Object.freeze({...current,file:Object.freeze({...current.file}),
        meta:Object.freeze({...current.meta}),revision:revision(current.id),parentId,authorityGeneration});
    });
    const intent=Object.freeze({});
    intents.set(intent,{sessionToken,parentId,canonicalTargets});
    return intent;
  };

  const assertDeleteTargetUnchanged=async(slot,fileOps=null)=>{
    const expected=requireOriginalIdentity(slot);
    const soundsParentId=slot.parentId??Number(getSoundsParentId());
    const readInfo=fileOps?.getFileInfo||getFileInfo;
    const readMetadata=fileOps?.getFileMetadata||getFileMetadata;
    const info=await readInfo(slot.nodeId||slot.id);
    const flags=info?.flags;
    if(
      Number(info?.nodeId)!==Number(slot.id)||
      Number(info?.parentId)!==soundsParentId||
      info?.fileName!==slot.file.name||
      Number(info?.fileSize)!==slot.file.size||
      !Number.isInteger(flags)||flags<0||flags>255||
      !(flags&TE_SYSEX_FILE_FILE_TYPE_FILE)||(flags&TE_SYSEX_FILE_FILE_TYPE_DIR)||
      !decodeFileRights(flags).delete
    )throw changed();

    const currentMetadata=await readMetadata(slot.nodeId||slot.id);
    if(checksum(currentMetadata?.crc)!==expected)
      throw new Error('Sample slot changed before delete; CRC no longer matches the selected sample.');
    if(slot.meta?.name!=null&&String(currentMetadata?.name)!==String(slot.meta.name))
      throw new Error('Sample slot changed before delete; name no longer matches the selected sample.');
  };

  const deleteSamples=async(targets,intent=undefined)=>{
    if(!targets?.length||!isConnected()||!isSynchronized())return false;
    const selectedIntent=intent===undefined?captureDeleteIntent(targets):intent;
    if(!selectedIntent)return false;
    const approved=intents.get(selectedIntent);
    intents.delete(selectedIntent);
    if(!approved)throw changed();
    const {sessionToken,parentId:soundsParentId,canonicalTargets}=approved;
    if(targets.length!==canonicalTargets.length||
      targets.some((slot,index)=>slot.id!==canonicalTargets[index].id))throw changed();
    for(const slot of canonicalTargets)assertIntendedSlot(slot,sessionToken,soundsParentId);
    const message=canonicalTargets.length>1
      ?'DELETE '+canonicalTargets.length+' SELECTED SAMPLES?'
      :'DELETE "'+String(canonicalTargets[0]?.meta?.name||canonicalTargets[0]?.file?.name||'SAMPLE').toUpperCase()+'"?';
    if(!await confirmAction(message))return false;

    for(const slot of canonicalTargets)assertIntendedSlot(slot,sessionToken,soundsParentId);
    const runDeleteTransaction=operation=>{
      tagDependencyGuard(operation,canonicalTargets.map(slot=>slot.id),'delete',async blockers=>{
        for(const slot of canonicalTargets)assertIntendedSlot(slot,sessionToken,soundsParentId);
        const detail=describeDependencyLocations(blockers);
        const approved=await confirmAction(
          'WARNING: '+detail+'. THESE PROJECT PADS WILL BE LEFT WITHOUT THEIR SOUND. '+
          'THE PROJECTS WILL NOT BE REWRITTEN. DELETE ANYWAY?',
          {confirmLabel:'DELETE ANYWAY'}
        );
        if(approved)for(const slot of canonicalTargets)assertIntendedSlot(slot,sessionToken,soundsParentId);
        return approved;
      });
      return typeof withFileTransaction==='function'
        ?withFileTransaction('sample delete transaction',operation,{strict:true})
        :operation({getFileInfo,getFileMetadata,deleteFile});
    };
    setMutating(true);
    try{
      return await runDeleteTransaction(async fileOps=>{
        const lease=getDeviceRuntimeSnapshot?.()?.operation?.active;
        const assertLease=()=>{
          if(!getDeviceRuntimeSnapshot)return;
          const state=getDeviceRuntimeSnapshot();
          if(!lease||lease.mode!=='mutation'||state.operation?.active?.id!==lease.id||
            state.connection?.epoch!==lease.epoch||state.connection?.status!=='connected'||
            state.ownership?.status!=='owned'||state.safety?.status!=='safe'||state.recovery?.hydrated!==true)
            throw changed();
        };
        for(let index=0;index<canonicalTargets.length;index++){
          const slot=canonicalTargets[index];
          assertIntendedSlot(slot,sessionToken,soundsParentId);assertLease();
          setGlobalProgress('DELETE',(index/canonicalTargets.length)*100);
          await assertDeleteTargetUnchanged(slot,fileOps);
          assertIntendedSlot(slot,sessionToken,soundsParentId);assertLease();
          const metadataUpdate=waitForMetadataUpdate(soundsParentId);
          const replacementRevision=replacementRevisions.get(slot.id);
          let vetoed=false;
          try{
            // The existing historically named COPY rollback option is a narrow
            // exact FILE_DELETE-only native send veto, not rollback authority.
            // Reuse it for explicit deletion without widening the wire allowlist.
            await fileOps.deleteFile(slot.nodeId||slot.id,{canDispatchObservedCopyRollback:()=>{
              try{assertIntendedSlot(slot,sessionToken,soundsParentId);assertLease();return true;}
              catch{vetoed=true;return false;}
            }});
          }catch(error){
            if(vetoed)throw new Error('Sample slot or device session changed before DELETE was sent; reload and confirm again.',{cause:error});
            throw error;
          }
          assertOrigin(sessionToken,soundsParentId,slot.authorityGeneration);assertLease();
          await syncMetadataAfterMutation(soundsParentId,metadataUpdate,fileOps);
          assertOrigin(sessionToken,soundsParentId,slot.authorityGeneration);assertLease();
          // Ignore the expected FILE_DELETED event, but never clear a successor.
          if(replacementRevisions.get(slot.id)!==replacementRevision)throw changed();
          sampleStore.removeFile(slot.nodeId||slot.id);
          setGlobalProgress('DELETE',((index+1)/canonicalTargets.length)*100);
        }
        await assertSlotsDeleted(canonicalTargets.map(slot=>slot.id),fileOps);
        assertOrigin(sessionToken,soundsParentId,canonicalTargets[0].authorityGeneration);assertLease();
        renderDeviceStats(getSoundsMetadata(),sampleStore.countOccupied());
        return true;
      });
    }catch(error){
      if(isConnected()&&getDeviceSessionToken()===sessionToken){
        try{await readDevice();}catch(syncError){logTechnical('RESYNC AFTER DELETE ERROR',syncError);}
      }
      throw error;
    }finally{
      hideGlobalProgress();
      setMutating(false);
    }
  };

  return{deleteSamples,assertDeleteTargetUnchanged,captureDeleteIntent,observeFileEvent,observeRuntime};
}
