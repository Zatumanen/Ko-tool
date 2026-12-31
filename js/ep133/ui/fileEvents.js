import{
  TE_SYSEX_FILE_EVENT_METADATA_UPDATED,TE_SYSEX_FILE_EVENT_FILE_ADDED,
  TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_DELETED,
  TE_SYSEX_FILE_EVENT_FILE_MOVED
}from '../constants.js?v=20261001-1';

export function createFileEventController({
  isConnected,getDeviceSessionToken=()=>null,
  sampleStore,
  getSoundsParentId,
  getSoundsMetadata,
  getCurrentPropertySlotId,
  withFileTransaction,
  getFileInfo,
  getFileMetadata,
  fileItemFromInfo,
  applySoundsMetadata,
  renderProperties,
  invalidateReplacementProperties,
  renderDeviceStats,
  closeProperties,
  logTechnical
}={}){
  const runEventReadTransaction=operation=>typeof withFileTransaction==='function'
    ?withFileTransaction('FILE event reconciliation',operation)
    :operation({getFileInfo,getFileMetadata});
  // FILE reads yield to later notifications and can finish after a library
  // reset or reconnect. Only the newest observation of each node may publish.
  const nodeRevisions=new Map();
  let inventoryRevision=0;
  sampleStore?.subscribe?.(event=>{
    if(event.type==='inventory-reset'||event.type==='cleared'){
      inventoryRevision++;
      nodeRevisions.clear();
    }
  });
  const observeNodes=ids=>{
    const session=getDeviceSessionToken(),inventory=inventoryRevision;
    const revisions=new Map();
    for(const id of new Set(ids)){
      const revision=(nodeRevisions.get(id)||0)+1;
      nodeRevisions.set(id,revision);revisions.set(id,revision);
    }
    const ownsSession=()=>isConnected?.()&&getDeviceSessionToken()===session&&inventory===inventoryRevision;
    return{session,ownsSession,current:id=>ownsSession()&&nodeRevisions.get(id)===revisions.get(id)};
  };
  const pendingIdentity=new Map();
  const hasPendingIdentity=nodeId=>{
    const id=Number(nodeId),marker=pendingIdentity.get(id);
    if(!marker)return false;
    if(marker.observation.session===getDeviceSessionToken())return true;
    pendingIdentity.delete(id);return false;
  };
  const captureObservedIdentity=nodeId=>{
    const id=Number(nodeId),session=getDeviceSessionToken(),inventory=inventoryRevision,revision=nodeRevisions.get(id)||0;
    const admitted=isConnected?.()&&!hasPendingIdentity(id);
    return()=>!!(admitted&&isConnected?.()&&getDeviceSessionToken()===session&&inventoryRevision===inventory&&
      (nodeRevisions.get(id)||0)===revision&&!hasPendingIdentity(id));
  };
  const markPendingIdentity=(nodeId,observation)=>{
    if(nodeId<1||nodeId>999)return;
    const marker={observation,finish:null,metadataRevision:0};
    pendingIdentity.set(nodeId,marker);
    sampleStore.retireIdentity?.(nodeId);
    marker.finish=invalidateReplacementProperties?.(nodeId);
  };
  const readIdentityMetadata=async(nodeId,observation,fileOps)=>{
    const marker=pendingIdentity.get(nodeId);
    // Metadata events received while a structural reconciliation is pending
    // cannot identify the occupant themselves. If one arrives during GET,
    // take one newer authoritative read; continued changes stay fail-closed.
    let revision=marker?.metadataRevision;
    let metadata=await fileOps.getFileMetadata(nodeId);
    if(!observation.current(nodeId))return null;
    if(marker&&marker.metadataRevision!==revision){
      revision=marker.metadataRevision;
      metadata=await fileOps.getFileMetadata(nodeId);
      if(!observation.current(nodeId)||marker.metadataRevision!==revision)return null;
    }
    return metadata;
  };
  const finishIdentity=(nodeId,observation)=>{
    const marker=pendingIdentity.get(nodeId);
    if(!marker||marker.observation!==observation||!observation.current(nodeId))return;
    pendingIdentity.delete(nodeId);marker.finish?.();
  };
  // A full explicit inventory read is an alternate route out of a failed
  // reconciliation. Its authority covers only the exact pending markers that
  // existed when that read started, not events observed during hydration.
  const captureInventoryReconciliation=()=>({session:getDeviceSessionToken(),inventory:inventoryRevision,pending:new Map(pendingIdentity)});
  const completeInventoryReconciliation=checkpoint=>{
    if(!isConnected?.()||checkpoint?.session!==getDeviceSessionToken()||checkpoint?.inventory!==inventoryRevision)return;
    for(const [id,marker]of checkpoint.pending){
      if(pendingIdentity.get(id)!==marker||marker.observation.session!==checkpoint.session)continue;
      const slot=sampleStore.getSlot(id);
      if(!slot?.file||(slot.verification?.file==='verified'&&slot.verification?.metadata==='verified')){
        pendingIdentity.delete(id);marker.finish?.();
      }else sampleStore.retireIdentity?.(id);
    }
  };
  const pendingNativeMoveEvents=new Map();
  const pendingUploadEvents=new Map();
  const nativeMoveEventKey=(oldNodeId,newNodeId)=>Number(oldNodeId)+':'+Number(newNodeId);
  const suppressionFor=(map,key)=>{
    const marker=map.get(key);
    if(!marker)return false;
    if(marker.session===getDeviceSessionToken())return true;
    map.delete(key);return false;
  };

  const suppressNativeMoveEvent=(oldNodeId,newNodeId)=>{
    const key=nativeMoveEventKey(oldNodeId,newNodeId);
    const marker={session:getDeviceSessionToken()};
    pendingNativeMoveEvents.set(key,marker);
    return()=>{
      setTimeout(()=>{
        if(pendingNativeMoveEvents.get(key)===marker)pendingNativeMoveEvents.delete(key);
      },1000);
    };
  };
  const clearNativeMoveSuppression=(oldNodeId,newNodeId)=>
    pendingNativeMoveEvents.delete(nativeMoveEventKey(oldNodeId,newNodeId));
  const markUploadPending=nodeId=>pendingUploadEvents.set(Number(nodeId),{session:getDeviceSessionToken()});
  const clearUploadPending=nodeId=>pendingUploadEvents.delete(Number(nodeId));

  const syncMovedFile=async({oldNodeId,parentId,nodeId},observation)=>{
    const oldId=Number(oldNodeId),newId=Number(nodeId),destinationParentId=Number(parentId);
    const sourceCurrent=()=>observation.current(oldId);
    const destinationCurrent=()=>observation.current(newId);
    const files=sampleStore.getFiles();
    const oldItem=files.find(item=>Number(item.nodeId)===oldId)||null;
    const oldWasSound=!!oldItem&&/^\/sounds\/[^/]+$/.test(oldItem.fileName||'');
    markPendingIdentity(oldId,observation);
    if(newId!==oldId)markPendingIdentity(newId,observation);
    const renderStats=()=>renderDeviceStats?.(getSoundsMetadata?.()||{},sampleStore.countOccupied());
    // The destination may be superseded while the source's move is still its
    // latest event. Retire only that source (e.g. MOVE followed by DELETE of
    // the destination); never touch a newly occupied source or destination.
    const retireSource=()=>{
      if(!sourceCurrent()||oldId===newId)return;
      sampleStore.removeFile(oldId);
      finishIdentity(oldId,observation);
      if(oldWasSound)renderStats();
    };
    let result;
    try{
      result=await runEventReadTransaction(async fileOps=>{
        if(!destinationCurrent())return null;
        const info=await fileOps.getFileInfo(newId);
        if(!destinationCurrent())return null;
        const item=fileItemFromInfo(info);
        if(!item)return null;
        const newIsSound=
          destinationParentId===Number(getSoundsParentId?.())&&
          /^\/sounds\/[^/]+$/.test(item.fileName||'')&&
          newId>=1&&newId<=999;
        let metadata=null,metadataError=null;
        if(newIsSound){
          try{metadata=await readIdentityMetadata(newId,observation,fileOps);}
          catch(error){metadataError=error;}
        }
        return{item,newIsSound,metadata,metadataError};
      });
    }catch(error){
      if(!destinationCurrent()){retireSource();return;}
      throw error;
    }
    if(!destinationCurrent()){retireSource();return;}
    if(!result)return;
    const{item,newIsSound,metadata,metadataError}=result;
    if(newIsSound&&metadataError)logTechnical?.('MOVED SAMPLE METADATA '+newId,metadataError);
    // Never use the old source's cached metadata as proof of the new slot.
    const resolvedMetadata=metadata;
    if(newIsSound&&sourceCurrent()){
      sampleStore.moveLocal(oldId,item,{
        metadata:resolvedMetadata,
        verification:resolvedMetadata?'verified':'unknown'
      });
    }else{
      if(sourceCurrent())sampleStore.removeFile(oldId);
      sampleStore.upsertFile(item,{preserveMetadata:false,verification:resolvedMetadata?'verified':'unknown'});
      if(newIsSound&&resolvedMetadata)sampleStore.setMetadata(newId,resolvedMetadata);
    }

    if(oldId!==newId)finishIdentity(oldId,observation);
    if(!newIsSound||metadata)finishIdentity(newId,observation);
    else sampleStore.retireIdentity?.(newId);
    if(oldWasSound||newIsSound)renderStats();
  };

  const handleFileEvent=async event=>{
    if(!event?.data||!isConnected?.()||!sampleStore)return;
    const payload=event.data;
    let observation;
    try{
      if(event.type===TE_SYSEX_FILE_EVENT_METADATA_UPDATED){
        if(Number(payload.nodeId)===Number(getSoundsParentId?.())){
          applySoundsMetadata?.(payload.metadata||{});
        }else if(Number(payload.nodeId)>=1&&Number(payload.nodeId)<=999){
          const nodeId=Number(payload.nodeId);
          if(hasPendingIdentity(nodeId)){
            pendingIdentity.get(nodeId).metadataRevision++;
            return;
          }
          sampleStore.mergeMetadata(nodeId,payload.metadata||{});
          if(getCurrentPropertySlotId?.()===nodeId)
            renderProperties?.(sampleStore.getSlot(nodeId));
        }
        return;
      }

      if(event.type===TE_SYSEX_FILE_EVENT_FILE_ADDED||event.type===TE_SYSEX_FILE_EVENT_FILE_UPDATED){
        const nodeId=Number(payload.nodeId);
        if(!Number.isInteger(nodeId))return;
        observation=observeNodes([nodeId]);
        const current=()=>observation.current(nodeId);
        // Observe even an own upload: its later verified local commit must not
        // be overwritten by an earlier external reconciliation.
        if(suppressionFor(pendingUploadEvents,nodeId))return;
        const previous=sampleStore.getSlot(nodeId);
        markPendingIdentity(nodeId,observation);
        // INFO/metadata cannot establish PCM integrity after a failed readback.
        if(previous?.verification?.file==='unverified')return;
        sampleStore.invalidateMetadata(nodeId);
        const result=await runEventReadTransaction(async fileOps=>{
          if(!current())return null;
          const info=await fileOps.getFileInfo(nodeId);
          if(!current())return null;
          const item=fileItemFromInfo(info);
          if(!item)return null;
          let metadata=null,metadataError=null;
          if(/^\/sounds\/[^/]+$/.test(item.fileName)&&item.nodeId>=1&&item.nodeId<=999){
            try{metadata=await readIdentityMetadata(item.nodeId,observation,fileOps);}
            catch(error){metadataError=error;}
          }
          return{item,metadata,metadataError};
        });
        if(!current()||!result)return;
        const{item,metadata,metadataError}=result;
        if(sampleStore.getSlot(nodeId)?.verification?.file==='unverified')return;
        sampleStore.upsertFile(item,{preserveMetadata:false});
        if(/^\/sounds\/[^/]+$/.test(item.fileName)&&item.nodeId>=1&&item.nodeId<=999){
          if(metadata){
            sampleStore.setMetadata(item.nodeId,metadata);
            if(item.nodeId===nodeId)finishIdentity(nodeId,observation);
          }else{
            sampleStore.retireIdentity?.(nodeId);
            if(metadataError)logTechnical?.('SAMPLE EVENT METADATA '+item.nodeId,metadataError);
          }
          renderDeviceStats?.(getSoundsMetadata?.()||{},sampleStore.countOccupied());
        }else finishIdentity(nodeId,observation);
        return;
      }

      if(event.type===TE_SYSEX_FILE_EVENT_FILE_DELETED){
        const nodeId=Number(payload.nodeId);
        if(!Number.isInteger(nodeId))return;
        observation=observeNodes([nodeId]);
        const existing=sampleStore.getFiles().find(item=>Number(item.nodeId)===nodeId);
        // DELETE is an authoritative absence observation for this node.
        markPendingIdentity(nodeId,observation);
        sampleStore.removeFile(nodeId);
        finishIdentity(nodeId,observation);
        if(existing&&/^\/sounds\/[^/]+$/.test(existing.fileName)&&nodeId>=1&&nodeId<=999){
          renderDeviceStats?.(getSoundsMetadata?.()||{},sampleStore.countOccupied());
          if(getCurrentPropertySlotId?.()===nodeId)closeProperties?.();
        }
        return;
      }

      if(event.type===TE_SYSEX_FILE_EVENT_FILE_MOVED){
        const oldId=Number(payload.oldNodeId),newId=Number(payload.nodeId),parentId=Number(payload.parentId);
        if(!Number.isInteger(oldId)||!Number.isInteger(newId)||!Number.isInteger(parentId))return;
        observation=observeNodes([oldId,newId]);
        const key=nativeMoveEventKey(oldId,newId);
        if(suppressionFor(pendingNativeMoveEvents,key))return;
        await syncMovedFile(payload,observation);
      }
    }catch(error){
      if(!observation||observation.ownsSession())logTechnical?.('FILE EVENT',error);
    }
  };

  return{
    suppressNativeMoveEvent,
    clearNativeMoveSuppression,
    markUploadPending,
    clearUploadPending,
    hasPendingIdentity,captureObservedIdentity,captureInventoryReconciliation,completeInventoryReconciliation,
    handleFileEvent
  };
}
