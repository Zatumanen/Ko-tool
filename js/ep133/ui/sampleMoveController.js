import{
  TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_DELETED,
  TE_SYSEX_FILE_EVENT_FILE_MOVED,TE_SYSEX_FILE_EVENT_METADATA_UPDATED
}from '../constants.js?v=20261001-1';

const sampleCrc=value=>{
  if(typeof value!=='number'&&!(typeof value==='string'&&/^\d+$/.test(value)))return null;
  const n=Number(value);
  return Number.isInteger(n)&&n>=0&&n<=0xffffffff?n:null;
};
const moveChanged=()=>new Error('Sample MOVE source, destination or FILE authority changed; reload and select again.');

export function createSampleMoveController({
  sampleStore,
  getSoundsParentId,getSoundsMetadata,
  fileItemFromInfo,
  remapCurrentPropertySlot,renderDeviceStats,
  withFileTransaction,captureBatchSession,assertBatchSession,getDeviceSessionToken,getDeviceRuntimeSnapshot,
  hasPendingIdentity=()=>false,
  isConnected,setMutating,setGlobalProgress,hideGlobalProgress,markDeviceUnsafe,verifyNativeProjectSlotMove,
  suppressNativeMoveEvent,clearNativeMoveSuppression,
  readDevice,logTechnical
}={}){
  const applyNativeMoveLocally=(source,target,moved)=>{
    const oldId=Number(moved.oldFileId);
    const newId=Number(moved.newFileId);
    const oldMeta=moved.metadata||source.meta||sampleStore.getMetadata(oldId)||null;
    const item=fileItemFromInfo(moved.info);
    if(!item||Number(item.nodeId)!==newId)
      throw new Error('The native FILE_MOVE destination could not be resolved.');

    sampleStore.moveLocal(oldId,item,{
      metadata:oldMeta,
      state:'ready',
      verification:'verified'
    });

    remapCurrentPropertySlot(oldId,newId);
    renderDeviceStats(getSoundsMetadata(),sampleStore.countOccupied());
  };

  const runMoveTransaction=(operation,plan,onMovePreflight,onProjectRead)=>{
    if(typeof withFileTransaction!=='function')
      throw new Error('MOVE requires a strict FILE transaction with project dependency preflight.');
    Object.defineProperty(operation,'sampleDependencyGuard',{
      value:Object.freeze({
        slots:Object.freeze(plan.map(pair=>pair.sourceId)),
        moves:Object.freeze(plan.map(pair=>Object.freeze({sourceId:pair.sourceId,targetId:pair.targetId}))),
        operation:'move',
        nativeFirmwareMove:true,
        onMovePreflight,
        onProjectRead
      })
    });
    return withFileTransaction('sample move transaction',operation,{strict:true});
  };

  // Accepted raw observations retire even identical-looking occupants before
  // their asynchronous directory reconciliation can acquire the FILE lease.
  const revisions=new Map(),expectedMoves=new Map();
  const revision=id=>revisions.get(id)||0;
  let authorityGeneration=0;
  const observeRuntime=snapshot=>{
    if(snapshot?.connection?.status!=='connected'||snapshot?.ownership?.status!=='owned'||
      snapshot?.safety?.status!=='safe'||snapshot?.recovery?.hydrated!==true)authorityGeneration++;
  };
  const observeFileEvent=event=>{
    const type=event?.type,data=event?.data||{};
    const structural=[TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,
      TE_SYSEX_FILE_EVENT_FILE_DELETED,TE_SYSEX_FILE_EVENT_FILE_MOVED].includes(type);
    const metadataIdentity=type===TE_SYSEX_FILE_EVENT_METADATA_UPDATED&&
      (Object.hasOwn(data.metadata||{},'name')||Object.hasOwn(data.metadata||{},'crc'));
    if(!structural&&!metadataIdentity)return;
    if(type===TE_SYSEX_FILE_EVENT_FILE_MOVED){
      const expected=expectedMoves.get(Number(data.oldNodeId));
      if(expected&&!expected.seen&&expected.session===getDeviceSessionToken()&&
        Number(data.nodeId)===expected.targetId&&Number(data.parentId)===expected.parentId){
        expected.seen=true;return; // exact first correlated event after native dispatch
      }
    }
    if(metadataIdentity){
      const patch=data.metadata||{},id=Number(data.nodeId);
      // A matching metadata echo on an already dispatched destination is
      // not a structural replacement. Never ignore a differing CRC/name.
      for(const expected of expectedMoves.values()){
        if(expected.targetId===id&&expected.session===getDeviceSessionToken()&&
          (!Object.hasOwn(patch,'crc')||sampleCrc(patch.crc)===expected.sourceCrc)&&
          (!Object.hasOwn(patch,'name')||patch.name===expected.sourceName))return;
      }
    }
    const ids=type===TE_SYSEX_FILE_EVENT_FILE_MOVED?[data.oldNodeId,data.nodeId]:[data.nodeId];
    for(const value of ids){
      const id=Number(value);
      if(Number.isInteger(id)&&id>=1&&id<=999)revisions.set(id,revision(id)+1);
    }
  };

  const nativeMoveTransfer=async(plan,sourceById,{hasPendingIdentity:pendingFromTransfer}={})=>{

    // An immutable execution plan must match the exact sources scanned by the guard.
    plan=plan.map(pair=>Object.freeze({...pair}));
    let mutationStarted=false;
    let verifiedPreflight=null;
    const projectSnapshots=new Map();
    const sessionToken=captureBatchSession();
    const soundsParentId=Number(getSoundsParentId())||0,originAuthority=authorityGeneration;
    const pending=id=>hasPendingIdentity(id)!==false||
      (typeof pendingFromTransfer==='function'&&pendingFromTransfer(id)!==false);
    const markers=[];
    const assertOrigin=()=>{
      assertBatchSession(sessionToken);
      if(!isConnected()||getDeviceSessionToken()!==sessionToken||
        Number(getSoundsParentId())!==soundsParentId||authorityGeneration!==originAuthority)throw moveChanged();
      if(getDeviceRuntimeSnapshot){
        const state=getDeviceRuntimeSnapshot();
        if(state.connection?.status!=='connected'||state.connection.device?.identityVerified!==true||
          state.ownership?.status!=='owned'||state.safety?.status!=='safe'||state.recovery?.hydrated!==true)
          throw moveChanged();
      }
    };
    const closeMarkers=success=>{
      for(const marker of markers){
        if(expectedMoves.get(marker.sourceId)!==marker)continue;
        expectedMoves.delete(marker.sourceId);
        if(success)marker.release?.();
        else clearNativeMoveSuppression(marker.sourceId,marker.targetId);
      }
    };

    setMutating(true);
    setGlobalProgress('MOVE',0);
    try{
      assertOrigin();
      // Keep user gesture identity and both endpoint generations immutable
      // before project preflight, scheduler wait, journal writes or FILE_INIT.
      const captured=new Map();
      for(const pair of plan){
        const source=sourceById.get(pair.sourceId),target=sampleStore.getSlot(pair.targetId);
        if(!source?.file||!target||pending(pair.sourceId)||pending(pair.targetId))throw moveChanged();
        if(target.file)throw new Error('Target sample slot is no longer empty.');
        captured.set(pair.sourceId,{
          source:Object.freeze({...source,file:Object.freeze({...source.file}),
            meta:source.meta?Object.freeze({...source.meta}):null,
            verification:Object.freeze({...source.verification})}),
          sourceRevision:revision(pair.sourceId),targetRevision:revision(pair.targetId),
          originalCrc:sampleCrc(source.meta?.crc)
        });
      }
      const assertPlanRevisions=()=>{
        assertOrigin();
        for(const pair of plan){
          const expected=captured.get(pair.sourceId);
          if(revision(pair.sourceId)!==expected.sourceRevision||revision(pair.targetId)!==expected.targetRevision||
            pending(pair.sourceId)||pending(pair.targetId))throw moveChanged();
        }
      };
      return await runMoveTransaction(async fileOps=>{
        const lease=getDeviceRuntimeSnapshot?.()?.operation?.active;
        const assertLease=()=>{
          if(!getDeviceRuntimeSnapshot)return;
          const state=getDeviceRuntimeSnapshot();
          if(!lease||lease.mode!=='mutation'||lease.label!=='sample move transaction'||
            state.operation?.active?.id!==lease.id||state.connection?.epoch!==lease.epoch||
            state.connection?.status!=='connected'||state.ownership?.status!=='owned'||
            state.safety?.status!=='safe'||state.recovery?.hydrated!==true)throw moveChanged();
        };
        try{
          for(let index=0;index<plan.length;index++){
            const pair=plan[index],expected=captured.get(pair.sourceId),source=expected.source;
            const target=sampleStore.getSlot(pair.targetId);
            const assertPair=()=>{
              assertPlanRevisions();assertLease();
              const current=sampleStore.getSlot(pair.sourceId),destination=sampleStore.getSlot(pair.targetId);
              if(!current?.file||current.node?.isMovable!==true||
                current.verification?.file==='unverified'||
                Number(current.nodeId||current.id)!==Number(source.nodeId||source.id)||
                current.file.name!==source.file.name||current.file.size!==source.file.size||
                current.meta?.name!==source.meta?.name||sampleCrc(current.meta?.crc)!==expected.originalCrc||
                !destination||destination.file)throw moveChanged();
            };
            assertPair();
            const sourceNodeId=Number(source.nodeId||source.id);
            const expectedSourceCrc=source.verification?.file==='verified'&&
              source.verification?.metadata==='verified'?expected.originalCrc:null;

            sampleStore.setOperation(target.id,{status:'moving',label:'MOVING',progress:0});
            setGlobalProgress('MOVE',30+(index/plan.length)*65);
            if(verifiedPreflight&&!verifiedPreflight.nativeFirmwareMove&&
               typeof verifyNativeProjectSlotMove!=='function')
              throw new Error('Verified firmware MOVE requires project TAR readback verification.');
            let moved,marker,vetoed=false;
            try{
              // Even a timeout after dispatch may mean hardware changed every
              // project. Only open suppression for this exact native send,
              // never for an external lookalike during FILE_INIT or a queue.
              moved=await fileOps.moveFile(sourceNodeId,soundsParentId,target.id,{
                verifyCrc:true,expectedSourceCrc,expectedObservedSourceCrc:expected.originalCrc,
                canDispatchObservedMove:sourceCrc=>{
                  try{
                    assertPair();
                    if(expected.originalCrc!==null&&sampleCrc(sourceCrc)!==expected.originalCrc)throw moveChanged();
                    const release=suppressNativeMoveEvent(sourceNodeId,target.id);
                    marker={sourceId:sourceNodeId,targetId:target.id,parentId:soundsParentId,session:sessionToken,
                      sourceName:source.meta?.name,sourceCrc:sampleCrc(sourceCrc),seen:false,release};
                    expectedMoves.set(sourceNodeId,marker);markers.push(marker);
                    mutationStarted=true;
                    return true;
                  }catch{vetoed=true;return false;}
                }
              });
              if(!marker)throw new Error('Native MOVE dispatch was not confirmed by its originating guard.');
            }catch(error){
              if(marker){
                clearNativeMoveSuppression(sourceNodeId,target.id);
                if(expectedMoves.get(sourceNodeId)===marker)expectedMoves.delete(sourceNodeId);
                marker.release=null;
              }
              if(vetoed)throw moveChanged();
              throw error;
            }

            assertPair();
            setGlobalProgress('VERIFY',30+((index+0.55)/plan.length)*65);
            if(moved.crcVerified!==true)
              throw new Error('Native FILE_MOVE CRC verification failed for slot '+source.id+' -> '+target.id+'.');

            // For the exact verified firmware, re-read every affected saved TAR.
            // No project upload, pad METADATA_SET or manual remap is performed.
            if(verifiedPreflight&&!verifiedPreflight.nativeFirmwareMove){
              const affected=new Set(verifiedPreflight.references
                .filter(reference=>reference.slot===pair.sourceId)
                .map(reference=>reference.project));
              let verified=0;
              for(const project of affected){
                assertPair();
                const snapshot=projectSnapshots.get(project);
                if(!snapshot)throw new Error('MOVE project P'+project+' preflight snapshot missing.');
                const readback=verifiedPreflight.verifiedFastRead&&
                  typeof fileOps.getFileInInitializedSession==='function'
                  ?await fileOps.getFileInInitializedSession(snapshot.nodeId)
                  :await fileOps.getFile(snapshot.nodeId);
                assertPair();
                const verification=verifyNativeProjectSlotMove(snapshot.data,readback.data,{
                  project,sourceId:pair.sourceId,targetId:pair.targetId
                });
                snapshot.data=verification.data;
                verified++;
                setGlobalProgress('VERIFY',30+((index+0.55+0.4*verified/affected.size)/plan.length)*65);
              }
            }

            assertPair();
            applyNativeMoveLocally(source,target,moved);
            sampleStore.setOperation(target.id,{status:'complete',label:'MOVED',progress:100});
            setGlobalProgress('VERIFY',30+((index+1)/plan.length)*65);
          }
          assertPlanRevisions();assertLease();
          for(const pair of plan)sampleStore.clearOperation(pair.targetId);
          setGlobalProgress('VERIFY',100);
          closeMarkers(true); // finish while this batch still owns the lease
          return{targetIds:plan.map(pair=>pair.targetId)};
        }catch(error){
          closeMarkers(false); // a failed batch must not hide a later event
          const sameSession=isConnected()&&getDeviceSessionToken()===sessionToken;
          if(sameSession)sampleStore.clearOperations();
          if(mutationStarted){
            const reason='Native MOVE may have changed sample slots and saved projects; '+
              'verification or execution failed. Do not retry or reverse MOVE automatically. '+
              String(error?.message||error);
            if(sameSession&&typeof markDeviceUnsafe==='function'){
              try{markDeviceUnsafe(reason);}
              catch(lockError){logTechnical('MOVE SAFETY LOCK FAILED',lockError);}
            }
            throw new Error(reason,{cause:error});
          }
          throw error;
        }
      },plan,preflight=>{
        verifiedPreflight=preflight;
        for(const snapshot of preflight.projectSnapshots){
          projectSnapshots.set(snapshot.project,{
            project:snapshot.project,nodeId:snapshot.nodeId,data:snapshot.data.slice()
          });
        }
      },(done,total)=>{
        setGlobalProgress('CHECK PROJECTS',total?30*done/total:30);
      });
    }finally{
      closeMarkers(false);
      hideGlobalProgress();
      setMutating(false);
    }
  };
  return{nativeMoveTransfer,applyNativeMoveLocally,observeFileEvent,observeRuntime};
}
