import{
  TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,
  TE_SYSEX_FILE_EVENT_FILE_DELETED,TE_SYSEX_FILE_EVENT_FILE_MOVED
}from '../constants.js?v=20261001-1';

export function createSampleRenameController({
  sampleStore,isConnected,isSynchronized,getActiveDeviceProfile,
  captureBatchSession,assertBatchSession,
  withFileTransaction,normalizeFileName
}={}){
  if(typeof withFileTransaction!=='function'||typeof captureBatchSession!=='function'||
    typeof assertBatchSession!=='function'||typeof getActiveDeviceProfile!=='function')
    throw new TypeError('Sample Rename requires a strict FILE lease, session guard and firmware authority.');

  const requireRenameAuthority=slotId=>{
    if(!isConnected?.()||!isSynchronized?.())throw new Error('Sample library is not ready.');
    // FILE_INFO isWritable authorizes a raw slot operation, not this semantic
    // metadata mutation. Firmware evidence must explicitly grant the latter.
    if(getActiveDeviceProfile()?.advancedSampleMetadataWrites!==true)
      throw new Error('Sample metadata writes are not hardware-verified for this firmware.');
    const canonical=sampleStore?.getSlot?.(slotId);
    if(!canonical?.file)throw new Error('This sample is no longer available.');
    if(canonical.node?.isWritable!==true)throw new Error('This sample is not writable.');
    return canonical;
  };

  const occupancyRevisions=new Map(),pendingReplacements=new Map(),intents=new WeakMap();
  const occupancyRevision=id=>occupancyRevisions.get(id)||0;
  const observeFileEvent=event=>{
    const type=event?.type;
    if(![TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,
      TE_SYSEX_FILE_EVENT_FILE_DELETED,TE_SYSEX_FILE_EVENT_FILE_MOVED].includes(type))return;
    const ids=type===TE_SYSEX_FILE_EVENT_FILE_MOVED?[event.data?.oldNodeId,event.data?.nodeId]:[event.data?.nodeId];
    for(const value of ids){
      const id=Number(value);
      if(!Number.isInteger(id)||id<1||id>999)continue;
      occupancyRevisions.set(id,occupancyRevision(id)+1);
    }
  };
  // Only the external reconciliation path enters this state. Own upload events
  // are skipped there, though the raw observation still retires older drafts.
  const beginObservedReplacement=id=>{
    let sessionToken;
    try{sessionToken=captureBatchSession();}catch{return ()=>{};}
    const pending={sessionToken,revision:occupancyRevision(id)};
    pendingReplacements.set(id,pending);
    return ()=>{
      if(pendingReplacements.get(id)!==pending||occupancyRevision(id)!==pending.revision)return;
      try{assertBatchSession(sessionToken);}catch{return;}
      pendingReplacements.delete(id);
    };
  };
  const hasPendingReplacement=(id,sessionToken)=>{
    const pending=pendingReplacements.get(id);
    if(!pending)return false;
    if(pending.sessionToken===sessionToken)return true;
    pendingReplacements.delete(id);
    return false;
  };

  const verifiedCrc=slot=>slot.verification?.metadata==='verified'&&slot.meta?.crc!=null?String(slot.meta.crc):null;
  const fingerprint=slot=>({
    path:String(slot.file?.path||slot.file?.name||''),size:Number(slot.file?.size)||0,crc:verifiedCrc(slot)
  });
  const captureRenameIntent=slot=>{
    const sessionToken=captureBatchSession();
    const canonical=requireRenameAuthority(slot?.id);
    if(hasPendingReplacement(canonical.id,sessionToken))throw new Error('Sample slot changed; wait for the replacement to finish loading.');
    if(slot?.file?.path&&slot.file.path!==canonical.file.path)
      throw new Error('Sample slot changed before Rename editing began.');
    const expected={sessionToken,slotId:canonical.id,nodeId:canonical.nodeId,revision:occupancyRevision(canonical.id),...fingerprint(canonical)};
    const intent=Object.freeze({});
    intents.set(intent,expected);
    return intent;
  };

  const rename=async(slot,value,intent=undefined)=>{
    const expected=intents.get(intent===undefined?captureRenameIntent(slot):intent);
    if(!expected||expected.slotId!==Number(slot?.id))throw new Error('Sample slot changed before Rename.');
    const {sessionToken,slotId}=expected;
    const canonical=requireRenameAuthority(slotId);
    const assertIntendedOccupant=phase=>{
      assertBatchSession(sessionToken);
      if(hasPendingReplacement(slotId,sessionToken)||occupancyRevision(slotId)!==expected.revision)
        throw new Error('Sample slot changed '+phase+'.');
      const live=requireRenameAuthority(slotId),current=fingerprint(live);
      if(live.nodeId!==expected.nodeId||current.path!==expected.path||current.size!==expected.size||
        (current.crc!==null&&expected.crc!==null&&current.crc!==expected.crc))
        throw new Error('Sample slot changed '+phase+'.');
      return live;
    };
    assertIntendedOccupant('before Rename');
    const name=normalizeFileName?.(value);
    if(!name)return null;
    const canDispatch=()=>{
      try{assertIntendedOccupant('before Rename was sent');return true;}catch{return false;}
    };
    const assertReadback=metadata=>{
      assertIntendedOccupant('after Rename readback');
      if(String(metadata?.name||'')!==name)
        throw new Error('The EP did not confirm the requested sample name. Readback: '+String(metadata?.name||'<missing>')+'.');
    };

    const readback=await withFileTransaction('sample rename transaction',async fileOps=>{
      const live=assertIntendedOccupant('while Rename was queued');
      await fileOps.setFileMetadata(live.nodeId||live.id,{name},{
        canDispatchObservedProperty:canDispatch
      });
      assertBatchSession(sessionToken);
      const metadata=await fileOps.getFileMetadata(live.nodeId||live.id);
      assertReadback(metadata);
      return metadata;
    },{strict:true});
    // Journal finalization can yield after verification; do not publish over a replacement.
    assertReadback(readback);
    sampleStore.setMetadata(canonical.id,readback,{verification:'verified'});
    return String(readback.name);
  };

  return{rename,captureRenameIntent,observeFileEvent,beginObservedReplacement};
}
