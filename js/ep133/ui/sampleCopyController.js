import{createSampleWriteOrigin}from './sampleWriteOrigin.js?v=20261001-1';
import{verifySamplePcm}from './samplePcmVerification.js?v=20261001-1';
import{
  TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,
  TE_SYSEX_FILE_EVENT_FILE_DELETED,TE_SYSEX_FILE_EVENT_FILE_MOVED
}from '../constants.js?v=20261001-1';

class CopySourceChanged extends Error{}

const reportedSampleCrc=value=>{
  if(typeof value!=='number'&&(typeof value!=='string'||!value.trim()))return null;
  const crc=Number(value);
  return Number.isInteger(crc)&&crc>=0&&crc<=0xffffffff?crc:null;
};

export function createSampleCopyController({
  sampleStore,
  getSoundsParentId,getSoundsMetadata,getActiveDeviceProfile,
  isConnected,withFileTransaction,captureBatchSession,assertBatchSession,getDeviceSessionToken,getDeviceRuntimeSnapshot,
  hasPendingIdentity=()=>false,
  setMutating,setGlobalProgress,hideGlobalProgress,
  assertSlotsEmpty,refreshSoundsRuntimeMetadata,
  getFile,getFileMetadata,listDirectory,
  prepareSampleTransferMetadata,createTransferFileName,
  uploadSampleToSlot,waitForMetadataUpdate,syncMetadataAfterMutation,
  getFileInfo,fileItemFromInfo,
  prepareSampleLocalMetadata,renderDeviceStats,
  deleteFile,readDevice,markDeviceUnsafe,logTechnical
}={}){
  const originGuard=createSampleWriteOrigin({captureBatchSession,assertBatchSession,getSoundsParentId,isConnected,getDeviceRuntimeSnapshot});
  const runCopyTransaction=operation=>typeof withFileTransaction==='function'
    ?withFileTransaction('sample copy transaction',operation,{strict:true})
    :operation({getFile,getFileMetadata,uploadSampleToSlot,getFileInfo,deleteFile,listDirectory});
  const assertSampleFitsAvailableMemory=async(byteLength,fileOps=null)=>{
    const latest=await refreshSoundsRuntimeMetadata(fileOps);
    const freeSpace=Number(latest?.free_space_in_bytes);
    if(Number.isFinite(freeSpace)&&freeSpace>=0&&Number(byteLength)>freeSpace)
      throw new Error('Not enough free sample memory on the connected EP.');
  };

  // Observe accepted device events immediately, before reconciliation takes the FILE lease.
  const occupancyRevisions=new Map(),replacementRevisions=new Map(),activeAddExpectations=new Map();
  const lastChange=new Map(); // Bounded by sample slots 1–999; keep no names, PCM or raw frames.
  const occupancyRevision=id=>occupancyRevisions.get(id)||0;
  const observeFileEvent=event=>{
    const type=event?.type;
    if(![TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,
      TE_SYSEX_FILE_EVENT_FILE_DELETED,TE_SYSEX_FILE_EVENT_FILE_MOVED].includes(type))return;
    const ids=type===TE_SYSEX_FILE_EVENT_FILE_MOVED?[event.data?.oldNodeId,event.data?.nodeId]:[event.data?.nodeId];
    for(const value of ids){
      const id=Number(value);
      if(!Number.isInteger(id)||id<1||id>999)continue;
      const own=activeAddExpectations.get(id);
      let reason;
      if(type===TE_SYSEX_FILE_EVENT_FILE_ADDED){
        const mismatch=[];
        if(own){
          if(Number(event.data.parentId)!==own.parentId)mismatch.push('parentId');
          if(Number(event.data.fileSize)!==own.size)mismatch.push('size');
          if(event.data.name!==own.name)mismatch.push('name');
          if(!own.seen&&!mismatch.length){own.seen=true;continue;}
        }
        reason='FILE_ADDED: '+(!own?'outside expected window':mismatch.length?'mismatch '+mismatch.join(', '):'repeated matching add');
      }else reason=type===TE_SYSEX_FILE_EVENT_FILE_UPDATED?'FILE_UPDATED':
        type===TE_SYSEX_FILE_EVENT_FILE_DELETED?'FILE_DELETED':'FILE_MOVED';
      lastChange.set(id,reason);
      occupancyRevisions.set(id,occupancyRevision(id)+1);
      if(type!==TE_SYSEX_FILE_EVENT_FILE_DELETED)replacementRevisions.set(id,occupancyRevision(id));
    }
  };
  const copyTransfer=async(plan,sourceById,sources)=>{
    const origin=originGuard.capture(),sessionToken=origin.session;
    if((sources||[]).some(item=>item.node?.isReadable!==true))
      throw new Error('One or more source samples cannot be read.');

    const soundsParentId=origin.parentId;
    const profile=getActiveDeviceProfile();
    const created=[],verifiedCopies=new Map(),expectedAdds=new Map();
    const revisions=new Map(plan.flatMap(({sourceId,targetId})=>[[sourceId,occupancyRevision(sourceId)],[targetId,occupancyRevision(targetId)]]));
    if(plan.some(({sourceId,targetId})=>hasPendingIdentity(sourceId)||hasPendingIdentity(targetId)))
      throw new Error('Wait for sample identity reconciliation before COPY.');
    const finishAddExpectation=id=>{
      if(activeAddExpectations.get(id)===expectedAdds.get(id))activeAddExpectations.delete(id);
      expectedAdds.delete(id);
    };
    const finishAllAddExpectations=()=>{for(const id of expectedAdds.keys())finishAddExpectation(id);};
    let needsResync=false;
    let unverifiedReadback=false;

    setMutating(true);
    try{
      const result=await runCopyTransaction(async fileOps=>{
        const lease=originGuard.captureLease();
        const assertOriginalLease=()=>{originGuard.assertOrigin(origin);originGuard.assertLease(lease);};
        try{
      assertOriginalLease();
      await assertSlotsEmpty(plan.map(pair=>pair.targetId),fileOps);

      for(let index=0;index<plan.length;index++){
        assertBatchSession(sessionToken);
        const pair=plan[index];
        const source=sourceById.get(pair.sourceId);
        const target=sampleStore.getSlot(pair.targetId);
        if(!source||!target)throw new Error('Invalid transfer plan.');
        const assertSourceCurrent=()=>{
          assertOriginalLease();
          if(hasPendingIdentity(pair.sourceId)||occupancyRevision(pair.sourceId)!==revisions.get(pair.sourceId))
            throw new CopySourceChanged('COPY source sample changed before upload; select the sample again.');
        };
        assertSourceCurrent();

        const operationLabel='COPYING';
        sampleStore.setOperation(target.id,{
          status:'uploading',
          label:operationLabel,
          progress:0
        });

        const downloaded=await fileOps.getFile(source.nodeId||source.id,(done,total)=>{
          const local=total?done/total:0;
          setGlobalProgress('COPY',((index+local*.35)/plan.length)*100);
        });
        assertBatchSession(sessionToken);

        const bytes=downloaded?.data instanceof Uint8Array
          ?downloaded.data
          :new Uint8Array(downloaded?.data||[]);
        if(!bytes.byteLength)throw new Error('The device returned an empty sample.');

        const sourceMetadata=await fileOps.getFileMetadata(source.nodeId||source.id);
        assertSourceCurrent();
        // Destination PCM equality cannot detect that the dragged source was replaced while waiting.
        const intendedCrc=source.verification?.file==='verified'&&source.verification?.metadata==='verified'
          ?reportedSampleCrc(source.meta?.crc):null;
        const observedCrc=reportedSampleCrc(sourceMetadata?.crc);
        if(intendedCrc!==null&&observedCrc!==null&&intendedCrc!==observedCrc)
          throw new CopySourceChanged('COPY source sample changed before upload; select the sample again.');

        const metadata=prepareSampleTransferMetadata(sourceMetadata,{
          allowedPlayModes:profile.playModes
        });
        const displayName=metadata?.name||downloaded?.name||source.file?.name||'sample';
        const transferName=createTransferFileName(source.id,target.id);
        const expectedMetadata={...metadata,name:displayName};

        await assertSampleFitsAvailableMemory(bytes.byteLength,fileOps);
        await assertSlotsEmpty([target.id],fileOps);

        const revision=revisions.get(target.id);
        const assertTargetCurrent=()=>{
          assertOriginalLease();
          if(occupancyRevision(target.id)!==revision)
            throw new Error('COPY destination changed before the copy could be verified. Last observed event: '+lastChange.get(target.id)+'.');
        };
        const metadataUpdate=waitForMetadataUpdate(soundsParentId);
        assertSourceCurrent();assertTargetCurrent();
        let dispatchVeto=null,dispatchStarted=false;
        const canDispatchObservedSamplePutInit=()=>{
          try{
            assertSourceCurrent();assertTargetCurrent();
            if(dispatchStarted||hasPendingIdentity(target.id)||sampleStore.getSlot(target.id)?.file)
              throw new Error('COPY destination changed before FILE_PUT INIT was sent.');
            // Own ADDED is possible only once the native INIT is actually about to send.
            const add={name:transferName,parentId:soundsParentId,size:bytes.byteLength,seen:false};
            expectedAdds.set(target.id,add);activeAddExpectations.set(target.id,add);dispatchStarted=true;
            return true;
          }catch(error){dispatchVeto=error;return false;}
        };
        const canDispatchObservedProperty=()=>{
          try{assertTargetCurrent();return true;}catch(error){dispatchVeto=error;return false;}
        };
        let fileId;
        try{fileId=await fileOps.uploadSampleToSlot({
          canDispatchObservedSamplePutInit,canDispatchObservedProperty,
          data:bytes,
          filename:transferName,
          // Device metadata already contains an extensionless EP sample name.
          metadataNameIsPrepared:true,
          parentId:soundsParentId,
          destinationId:target.id,
          metadata:expectedMetadata,
          allowedPlayModes:profile.playModes,
          allowAdvancedMetadata:profile.advancedSampleMetadataWrites,
          barWriteMode:'preserve',
          onCreated:id=>{
            const createdId=Number(id)||target.id;
            if(!created.includes(createdId))created.push(createdId);
          },
          onProgress:(done,total)=>{
            assertTargetCurrent();
            const local=total?done/total:0;
            const rowProgress=Math.round(local*100);
            sampleStore.setOperation(target.id,{
              status:'uploading',
              label:operationLabel,
              progress:rowProgress
            });
            setGlobalProgress('COPY',((index+.35+local*.55)/plan.length)*100);
          }
        });}catch(error){throw dispatchVeto||error;}

        assertTargetCurrent();
        await syncMetadataAfterMutation(soundsParentId,metadataUpdate,fileOps);

        if(Number(fileId)!==Number(target.id))
          throw new Error('The device wrote a sample to an unexpected slot.');

        assertTargetCurrent();
        const info=await fileOps.getFileInfo(fileId);
        assertTargetCurrent();
        const item=fileItemFromInfo(info);
        if(!item||Number(item.nodeId)!==Number(target.id))
          throw new Error('The destination slot could not be verified.');

        // FILE_INFO proves the slot exists, not that FILE_PUT preserved PCM.
        // Read back the full destination stream under the same strict FILE lease.
        // Byte equality also detects every difference that a CRC could detect,
        // without trusting a device-reported checksum or risking a collision.
        setGlobalProgress('VERIFY',((index+.9)/plan.length)*100);
        try{
          await verifySamplePcm(fileOps,fileId,bytes,{
            assertSession:assertTargetCurrent,
            onProgress:(done,total)=>{
              const local=total?done/total:0;
              setGlobalProgress('VERIFY',((index+.9+local*.05)/plan.length)*100);
            }
          });
        }catch(error){
          unverifiedReadback=true;
          // The destination may contain data. Never delete/retry it on an
          // ambiguous readback failure; require an explicit recovery decision.
          if(getDeviceSessionToken()===sessionToken){
            sampleStore.upsertFile(item,{state:'unverified',verification:'unverified',preserveMetadata:false});
            markDeviceUnsafe?.('COPY destination PCM readback was not verified.');
          }
          throw new Error('COPY PCM verification failed: '+String(error?.message||error),{cause:error});
        }

        assertTargetCurrent();
        finishAddExpectation(target.id);
        sampleStore.upsertFile(item,{state:'ready',verification:'verified',preserveMetadata:false});

        const localMetadata=prepareSampleLocalMetadata(expectedMetadata,{
          allowedPlayModes:profile.playModes,
          allowAdvancedMetadata:profile.advancedSampleMetadataWrites,
          barWriteMode:'preserve',nameIsPrepared:true
        });
        sampleStore.setMetadata(target.id,localMetadata,{verification:'expected'});
        if(Number(info.parentId)===soundsParentId&&Number(info.fileSize)===bytes.byteLength&&info.fileName===transferName)
          verifiedCopies.set(fileId,{revision,bytes,fileName:transferName,name:localMetadata?.name});

        // Destination verified under the lease; UI success waits for durable journal completion.
        sampleStore.setOperation(target.id,{status:'verifying',label:'VERIFYING',progress:100});
        setGlobalProgress('COPY',((index+.95)/plan.length)*100);
      }

      renderDeviceStats(getSoundsMetadata(),sampleStore.countOccupied());
      return{targetIds:plan.map(pair=>pair.targetId)};
        }catch(error){
      finishAllAddExpectations();
      const retained=[],unconfirmed=[];
      if(!unverifiedReadback){
        for(const id of [...created].reverse()){
          if(error instanceof CopySourceChanged||unconfirmed.length||!isConnected()){
            retained.push(id);
            continue;
          }
          let deleteRequested=false,deleteVetoed=false;
          try{
            const copy=verifiedCopies.get(id);
            const assertSameOccupant=()=>{
              assertOriginalLease();
              if(!copy||occupancyRevision(id)!==copy.revision)
                throw new Error('COPY destination changed or was never verified.');
            };
            assertSameOccupant();
            const info=await fileOps.getFileInfo(id);
            assertSameOccupant();
            const item=fileItemFromInfo(info);
            if(!copy.fileName||!copy.name||Number(info?.nodeId)!==id||Number(info?.parentId)!==soundsParentId||
              info.fileName!==copy.fileName||Number(info.fileSize)!==copy.bytes.byteLength||item?.isDeletable!==true)
              throw new Error('COPY destination no longer matches the verified file.');
            const metadata=await fileOps.getFileMetadata(id);
            assertSameOccupant();
            if(metadata?.name!==copy.name)throw new Error('COPY destination name changed.');
            await verifySamplePcm(fileOps,id,copy.bytes,{assertSession:assertSameOccupant});
            const rollbackMetadataUpdate=waitForMetadataUpdate(soundsParentId);
            assertSameOccupant();
            const replacementRevision=replacementRevisions.get(id);
            deleteRequested=true;
            await fileOps.deleteFile(id,{canDispatchObservedCopyRollback:()=>{
              try{assertSameOccupant();return true;}catch{deleteVetoed=true;return false;}
            }});
            await syncMetadataAfterMutation(soundsParentId,rollbackMetadataUpdate,fileOps);
            const assertRollbackDirectory=()=>{
              assertOriginalLease();
              if(!soundsParentId||Number(getSoundsParentId())!==soundsParentId)
                throw new Error('COPY cleanup could not verify the current /sounds directory.');
            };
            assertRollbackDirectory();
            // Read without projecting any entries into the store until the originating session is verified.
            const files=await fileOps.listDirectory(soundsParentId,'/sounds');
            assertRollbackDirectory();
            if(!Array.isArray(files)||files.some(file=>!Number.isInteger(file?.nodeId)||file.nodeId<1||file.nodeId>65535||
              !/^\/sounds\/[^/]+$/.test(file.fileName)||!['file','folder'].includes(file.fileType))||
              files.some(file=>file.nodeId===id)||replacementRevisions.get(id)!==replacementRevision)
              throw new Error('COPY cleanup could not verify destination absence.');
            if(occupancyRevision(id)===copy.revision)sampleStore.removeFile(id);
          }catch(rollbackError){
            (deleteRequested&&!deleteVetoed?unconfirmed:retained).push(id);
            logTechnical('TRANSFER ROLLBACK SLOT '+id,rollbackError);
          }
        }
      }

      if(unverifiedReadback&&getDeviceSessionToken()===sessionToken){
        for(const id of created){
          sampleStore.setOperation(id,{status:'failed',label:'UNVERIFIED',progress:0});
        }
      }else if(!unverifiedReadback&&getDeviceSessionToken()===sessionToken)sampleStore.clearOperations();

      needsResync=!unverifiedReadback;

      if(retained.length||unconfirmed.length){
        const slots=ids=>ids.sort((a,b)=>a-b).map(id=>String(id).padStart(3,'0')).join(', ');
        const kept=retained.length?' COPY slots '+slots(retained)+' were not automatically deleted.':'';
        const unknown=unconfirmed.length?' COPY cleanup was not confirmed for slots '+slots(unconfirmed)+'.':'';
        throw new Error(String(error?.message||error)+kept+unknown+' Review the current library.',{cause:error});
      }
      throw error;
        }
      });
      // FILE operation and journal have succeeded for the verified original
      // copies. A later observed replacement is not ours to roll back, and must
      // not be selected or advertised as the current successful copy.
      try{
        originGuard.assertOrigin(origin);
        if(plan.some(({targetId})=>occupancyRevision(targetId)!==revisions.get(targetId)))
          throw new Error('COPY destination state changed after verified write and before completion. Review the current library; no automatic cleanup was attempted.');
      }catch(error){
        if(getDeviceSessionToken()===sessionToken){sampleStore.clearOperations();needsResync=true;}
        throw error;
      }
      for(const id of result.targetIds){
        sampleStore.setOperation(id,{status:'complete',label:'COPIED',progress:100});
        sampleStore.clearOperation(id);
      }
      setGlobalProgress('COPY',100);
      return result;
    }catch(error){
      if(needsResync&&isConnected()&&getDeviceSessionToken()===sessionToken){
        try{await readDevice();}
        catch(syncError){logTechnical('RESYNC AFTER TRANSFER ERROR',syncError);}
      }
      throw error;
    }finally{
      finishAllAddExpectations();
      hideGlobalProgress();
      setMutating(false);
    }
  };

  return{copyTransfer,assertSampleFitsAvailableMemory,observeFileEvent,observeRuntime:originGuard.observeRuntime};
}
