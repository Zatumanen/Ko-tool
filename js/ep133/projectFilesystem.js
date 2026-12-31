import{
  parseProjectArchive,validateProjectArchive,compareProjectArchiveMembers,preflightProjectSampleDependencies
}from './projectArchive.js?v=20261001-1';
import{buildProjectWriteDiff,assertProjectWriteNativePreservation}from './projectWriteDiff.js?v=20261008-1';
import{
  assertProjectTransportSupported,assertProjectAuthoringSupported,assertProjectReloadSupported
}from './projectProfile.js?v=20261001-1';
import{readProjectModel}from './projectReader.js?v=20261001-1';
import{createProjectRuntimeGate}from './projectRuntime.js?v=20261001-1';
import{createProjectRecoveryCheckpoint,crc32Hex}from './projectRecovery.js?v=20261001-1';
import{requireLiveRecoveryIdentityProof,readLiveRecoveryIdentityProof,assertRecoveryIdentityMatch}from './recoveryIdentityProof.js';
import{createProjectTransactionJournal}from './projectTransactionJournal.js?v=20261001-1';
import{getDeviceRuntimeSnapshot}from './deviceRuntime.js';

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const positiveActive=value=>{
  const number=Number(value);
  return Number.isInteger(number)&&number>0?number:null;
};
const crcEqual=(actual,expected)=>String(actual||'').toLowerCase()===String(expected||'').toLowerCase();

export function assertProjectWriteActiveGuard({
  destinationFid,activeProjectFid,requireInactive=false,expectedActiveProjectFid=null
}={}){
  const destination=Number(destinationFid),active=Number(activeProjectFid);
  if(!Number.isInteger(destination)||destination<=0)
    throw new Error('Project write guard requires a valid destination FID.');
  if(!Number.isInteger(active)||active<=0)
    throw new Error('Project write guard requires a valid active project FID.');
  if(requireInactive&&active===destination)
    throw new Error('Refusing project write: destination project is currently active.');
  if(expectedActiveProjectFid!=null&&active!==Number(expectedActiveProjectFid))
    throw new Error('Refusing project write: active project changed after preflight.');
  return active;
}

export function createProjectFilesystem({
  runFileOperation,
  withStrictFirmwareDebugGuard,
  getConnectedDeviceInfo,
  markDeviceUnsafe,
  isDeviceUnsafe,
  initRead,
  initFileSystem,
  listDirectory,
  listDeviceFiles,
  getFile,
  putFile,
  getFileMetadata,
  setFileMetadata,
  recoveryStore,
  onRecoveryEvent
}={}){
  const required={
    runFileOperation,withStrictFirmwareDebugGuard,getConnectedDeviceInfo,markDeviceUnsafe,isDeviceUnsafe,
    initRead,initFileSystem,listDirectory,listDeviceFiles,getFile,putFile,getFileMetadata,setFileMetadata
  };
  for(const[name,value]of Object.entries(required))
    if(typeof value!=='function')throw new TypeError('Project filesystem dependency '+name+' is required.');
  for(const method of ['saveCheckpoint','updateCheckpoint','getCheckpoint','listCheckpoints','deleteCheckpoint'])
    if(typeof recoveryStore?.[method]!=='function')
      throw new TypeError('Project filesystem recoveryStore.'+method+' is required.');

  const emitRecoveryEvent=event=>{
    if(typeof onRecoveryEvent!=='function')return;
    try{onRecoveryEvent(Object.freeze({...event}));}
    catch(error){console.warn('Project recovery event handler failed',error);}
  };
  const projectRuntimeGate=createProjectRuntimeGate();
  const transactionJournal=createProjectTransactionJournal({recoveryStore});
  const updateRecoveryCheckpoint=async(id,patch)=>{
    try{return await recoveryStore.updateCheckpoint(id,patch);}
    catch{return null;}
  };

  const connectedProjectProfile=(mode='transport')=>{
    const info=getConnectedDeviceInfo();
    if(!info)throw new Error('EP-series device is not connected.');
    const firmware=String(info.metadata?.os_version||info.metadata?.sw_version||'');
    if(mode==='authoring')return assertProjectAuthoringSupported(info.sku,firmware);
    if(mode==='reload')return assertProjectReloadSupported(info.sku,firmware);
    return assertProjectTransportSupported(info.sku,firmware);
  };

  const getProjectRuntimeSettleState=()=>projectRuntimeGate.getState();
  const assertProjectRuntimeSettled=(label='project operation')=>projectRuntimeGate.assertSettled(label);
  const resetProjectRuntime=()=>projectRuntimeGate.reset();

  const resolveProjectsDirectory=async()=>{
    await initRead();
    const root=await listDirectory(0,'/');
    const parent=root.find(item=>item.fileName==='/projects'&&item.fileType==='folder');
    if(!parent)throw new Error('EP-series /projects node is not available.');
    return parent;
  };

  const listProjectArchivesReadOnly=async()=>runFileOperation(async()=>{
    assertProjectRuntimeSettled('project read');
    const profile=connectedProjectProfile('transport');
    const parent=await resolveProjectsDirectory();
    const activeProjectFid=await getActiveNode(parent.nodeId);
    const projects=await listDirectory(parent.nodeId,'/projects');
    return{
      profile:{
        id:profile.id,sku:profile.sku,firmware:profile.firmware,
        projectTransport:profile.projectTransport,
        evidence:profile.evidence?.projectTransport||null
      },
      parentFid:parent.nodeId,
      activeProjectFid,
      projects:projects
        .filter(item=>item.fileType==='folder'&&/^\/projects\/\d{2}$/.test(item.fileName))
        .map(item=>({
          project:item.fileName.slice(-2),
          nodeId:item.nodeId,
          fileName:item.fileName,
          size:Number(item.fileSize)||0,
          active:Number(item.nodeId)===Number(activeProjectFid)
        }))
        .sort((a,b)=>a.project.localeCompare(b.project))
    };
  });

  const readProjectArchiveReadOnly=async(projectNumber,{onProgress}={})=>runFileOperation(async()=>{
    assertProjectRuntimeSettled('project read');
    const profile=connectedProjectProfile('transport');
    if(profile.id!=='ep133'&&profile.id!=='ep40')
      throw new Error('Project semantic reader is enabled only for EP-133 and EP-40.');
    const project=String(projectNumber).padStart(2,'0');
    if(!/^\d{2}$/.test(project))throw new Error('Project number must be 00..99.');
    const parent=await resolveProjectsDirectory();
    const projects=await listDirectory(parent.nodeId,'/projects');
    const node=projects.find(item=>item.fileName===`/projects/${project}`&&item.fileType==='folder');
    if(!node)throw new Error(`EP-series project ${project} is not available.`);
    const archive=await getFile(node.nodeId,onProgress);
    const model=readProjectModel(archive.data,{profile});
    const root=await listDirectory(0,'/');
    const sounds=root.find(item=>item.fileName==='/sounds'&&item.fileType==='folder');
    const occupiedSampleSlots=sounds
      ?(await listDirectory(sounds.nodeId,'/sounds'))
        .map(item=>Number(item.nodeId))
        .filter(slot=>Number.isInteger(slot)&&slot>=1&&slot<=999)
      :[];
    const dependencies=preflightProjectSampleDependencies(
      archive.data,occupiedSampleSlots,{profile,strict:false}
    );
    return{
      project,nodeId:node.nodeId,name:archive.name||`P${project}.tar`,
      size:Number(archive.size)||archive.data.byteLength,
      active:Number(node.nodeId)===Number(await getActiveNode(parent.nodeId)),
      profile:{
        id:profile.id,sku:profile.sku,firmware:profile.firmware,
        projectTransport:profile.projectTransport,
        evidence:profile.evidence?.projectTransport||null
      },
      dependencies,
      model
    };
  });

  const getActiveNode=async nodeId=>{
    const metadata=await getFileMetadata(nodeId,'active');
    return positiveActive(metadata?.active);
  };

  const readProjectWriteCandidate=async file=>{
    const match=String(file?.name||'').match(/\w*P(\d{2})\.tar$/);
    if(!match?.[1])throw new Error(`${file?.name||'file'} is not a valid project archive`);
    const project=match[1];
    const data=new Uint8Array(await file.arrayBuffer());
    if(data.byteLength===0)throw new Error('Cannot upload an empty project archive.');
    const deviceInfo=getConnectedDeviceInfo();
    if(!deviceInfo)throw new Error('EP-series device is not connected.');
    const profile=connectedProjectProfile('transport');
    if(profile.projectAuthoring)validateProjectArchive(data,{profile});
    else parseProjectArchive(data);
    return{project,data,deviceInfo,profile};
  };

  const staleEditorSource=()=>new Error('Project changed on device since editing began. No changes were written. Close the editor, refresh the project and reapply your edits.');
  const assertEditorArchive=(editSource,project,destinationFid,bytes)=>{
    if(editSource.project!==project||editSource.fileId!==destinationFid||
       editSource.size!==bytes.byteLength||!crcEqual(editSource.crc32,crc32Hex(bytes)))throw staleEditorSource();
  };

  const resolveProjectWritePreflight=async({
    project,data,profile,requireInactive=false,expectedActiveProjectFid=null,plannedSampleSlots=[],editSource=null
  }={})=>{
    await initRead();
    const root=await listDirectory(0,'/');
    const parent=root.find(item=>item.fileName==='/projects'&&item.fileType==='folder');
    if(!parent)throw new Error('EP-series /projects node is not available.');
    const sounds=root.find(item=>item.fileName==='/sounds'&&item.fileType==='folder');
    const occupiedSampleSlots=sounds
      ?(await listDirectory(sounds.nodeId,'/sounds'))
        .map(item=>Number(item.nodeId))
        .filter(id=>Number.isInteger(id)&&id>=1&&id<=999)
      :[];
    // Only the read-only preview supplies projected slots. The writer uses the actual directory.
    occupiedSampleSlots.push(...plannedSampleSlots);
    const sampleDependencies=profile.projectAuthoring
      ?preflightProjectSampleDependencies(data,occupiedSampleSlots,{profile,strict:true})
      :{referencedSampleSlots:null,missingSampleSlots:null,allSamplesAvailable:null,semanticPreflight:false};
    const projects=await listDirectory(parent.nodeId,'/projects');
    const destination=projects.find(item=>item.fileName===`/projects/${project}`&&item.fileType==='folder');
    if(!destination)throw new Error(`EP-series project ${project} is not available.`);
    const backup=await getFile(destination.nodeId);
    if(editSource!=null)assertEditorArchive(editSource,project,destination.nodeId,backup.data);
    if(profile.projectAuthoring)validateProjectArchive(backup.data,{profile});
    else parseProjectArchive(backup.data);
    let activeProjectBeforeWrite=null;
    if(requireInactive||expectedActiveProjectFid!=null){
      activeProjectBeforeWrite=assertProjectWriteActiveGuard({
        destinationFid:destination.nodeId,
        activeProjectFid:await getActiveNode(parent.nodeId),
        requireInactive,
        expectedActiveProjectFid
      });
    }
    const diff=buildProjectWriteDiff(backup.data,data);
    if(profile.projectAuthoring)assertProjectWriteNativePreservation(diff);
    return{parent,destination,backup,sampleDependencies,activeProjectBeforeWrite,diff};
  };

  const captureProjectActivation=async(projectId,projectsNodeId)=>{
    const groupRootId=projectId+100;
    const activeProject=await getActiveNode(projectsNodeId);
    const activeGroup=await getActiveNode(groupRootId);
    const activePad=activeGroup?await getActiveNode(activeGroup):null;
    return{activeProject,activeGroup,activePad,groupRootId};
  };

  const reloadProject=async(projectId,projectsNodeId,{cycle=true,activeGroup=null,activePad=null}={})=>{
    const groupRootId=projectId+100;
    let cycledProject=null;
    if(cycle){
      const projects=await listDirectory(projectsNodeId,'/projects');
      cycledProject=projects.find(item=>item.fileType==='folder'&&Number(item.nodeId)!==Number(projectId))?.nodeId||null;
      if(cycledProject){
        await setFileMetadata(projectsNodeId,{active:cycledProject});
        const cycleReadback=await getActiveNode(projectsNodeId);
        if(cycleReadback!==cycledProject)
          throw new Error(`EP project cycle readback active=${cycleReadback}, expected ${cycledProject}.`);
        await sleep(200);
      }
    }

    await setFileMetadata(projectsNodeId,{active:projectId});
    const activeProject=await getActiveNode(projectsNodeId);
    if(activeProject!==projectId)
      throw new Error(`EP project reload readback active=${activeProject}, expected ${projectId}.`);

    let groupReadback=null,padReadback=null;
    if(positiveActive(activeGroup)){
      await setFileMetadata(groupRootId,{active:activeGroup});
      groupReadback=await getActiveNode(groupRootId);
      if(groupReadback!==activeGroup)
        throw new Error(`EP group reload readback active=${groupReadback}, expected ${activeGroup}.`);
    }
    if(positiveActive(activePad)&&positiveActive(activeGroup)){
      await setFileMetadata(activeGroup,{active:activePad});
      padReadback=await getActiveNode(activeGroup);
      if(padReadback!==activePad)
        throw new Error(`EP pad reload readback active=${padReadback}, expected ${activePad}.`);
    }
    const runtimeSettle=projectRuntimeGate.markReload();
    return{
      activeProjectFid:activeProject,
      activeGroupFid:groupReadback,
      activePadFid:padReadback,
      cycledProjectFid:cycledProject,
      runtimeSettle
    };
  };

  const reloadProjectArchive=async(projectNumber,{cycle=true}={})=>
    runFileOperation(()=>withStrictFirmwareDebugGuard(async()=>{
      assertProjectRuntimeSettled('project reload');
      connectedProjectProfile('reload');
      const project=String(projectNumber).padStart(2,'0');
      await initRead();
      const root=await listDirectory(0,'/');
      const parent=root.find(item=>item.fileName==='/projects'&&item.fileType==='folder');
      if(!parent)throw new Error('EP-series /projects node is not available.');
      const projects=await listDirectory(parent.nodeId,'/projects');
      const destination=projects.find(item=>item.fileName===`/projects/${project}`&&item.fileType==='folder');
      if(!destination)throw new Error(`EP-series project ${project} is not available.`);
      const state=await captureProjectActivation(destination.nodeId,parent.nodeId);
      return reloadProject(destination.nodeId,parent.nodeId,{
        cycle,activeGroup:state.activeGroup,activePad:state.activePad
      });
    },'project reload'),'project reload',{mode:'mutation'});

  const previewProjectArchiveWrite=async(file,{
    requireInactive=false,expectedActiveProjectFid=null,plannedSampleSlots=[],editSource=null,assertSession=null
  }={})=>runFileOperation(async()=>{
    assertSession?.();
    assertProjectRuntimeSettled('project write preview');
    const prepared=await readProjectWriteCandidate(file);
    assertSession?.();
    const preflight=await resolveProjectWritePreflight({
      project:prepared.project,data:prepared.data,profile:prepared.profile,
      requireInactive,expectedActiveProjectFid,plannedSampleSlots,editSource
    });
    assertSession?.();
    const originalCrc32=crc32Hex(preflight.backup.data);
    const candidateCrc32=crc32Hex(prepared.data);
    return Object.freeze({
      project:prepared.project,
      fileId:preflight.destination.nodeId,
      parentFid:preflight.parent.nodeId,
      profile:Object.freeze({
        id:prepared.profile.id,sku:prepared.profile.sku,firmware:prepared.profile.firmware,
        projectAuthoring:prepared.profile.projectAuthoring
      }),
      original:Object.freeze({
        name:preflight.backup.name||prepared.project,
        size:Number(preflight.backup.size)||preflight.backup.data.byteLength,
        crc32:originalCrc32
      }),
      candidate:Object.freeze({
        name:String(file?.name||('P'+prepared.project+'.tar')),
        size:prepared.data.byteLength,
        crc32:candidateCrc32
      }),
      activeProjectBeforeWrite:preflight.activeProjectBeforeWrite,
      sampleDependencies:preflight.sampleDependencies,
      diff:preflight.diff
    });
  });

  // A live proof is issued only for a GREET connection; even a same-unit
  // reconnect has a new issued object. Bind its owner's generation and (in
  // the writer) the active FILE lease as well. This does not widen transport.
  const captureProjectOrigin=(proof,{withLease=false}={})=>{
    const opening=getDeviceRuntimeSnapshot();
    return ()=>{
      const current=getDeviceRuntimeSnapshot();
      if(readLiveRecoveryIdentityProof(getConnectedDeviceInfo())!==proof||
        (opening.connection.status==='connected'&&(
          current.connection.status!=='connected'||current.connection.epoch!==opening.connection.epoch||
          current.ownership.status!=='owned'||current.ownership.generation!==opening.ownership.generation||
          (withLease&&(current.operation.generation!==opening.operation.generation||
            current.operation.active?.id!==opening.operation.active?.id)))))
        throw new Error('Project recovery identity or origin session changed; verify again on the original EP.');
    };
  };

  const uploadProjectArchive=async(file,{
    onProgress,timeout=15000,cycleReload=true,performReload=true,onBackup,
    requireInactive=false,expectedActiveProjectFid=null,
    expectedOriginalCrc32=null,expectedCandidateCrc32=null,editSource=null,assertSession=null
  }={})=>runFileOperation(()=>withStrictFirmwareDebugGuard(async()=>{
    assertSession?.();
    const openingProof=requireLiveRecoveryIdentityProof(getConnectedDeviceInfo());
    const assertOrigin=captureProjectOrigin(openingProof,{withLease:true});
    const assertWriteSession=()=>{assertSession?.();assertOrigin();};
    assertWriteSession();
    assertProjectRuntimeSettled('project write');
    const prepared=await readProjectWriteCandidate(file);
    const{project,data,deviceInfo,profile}=prepared;
    assertWriteSession();
    const preflight=await resolveProjectWritePreflight({
      project,data,profile,requireInactive,expectedActiveProjectFid,editSource
    });
    const{
      parent,destination,backup,sampleDependencies,activeProjectBeforeWrite,diff
    }=preflight;

    assertWriteSession(); // Revalidate after queued FILE preflight, before a recovery checkpoint.
    const candidateCrc32=crc32Hex(data);
    const originalCrc32=crc32Hex(backup.data);
    if(expectedCandidateCrc32!=null&&!crcEqual(candidateCrc32,expectedCandidateCrc32))
      throw new Error('Refusing project write: candidate changed after diff preview.');
    if(expectedOriginalCrc32!=null&&!crcEqual(originalCrc32,expectedOriginalCrc32))
      throw new Error('Refusing project write: project changed on device after diff preview. Re-run preview.');

    const activation=profile.projectReloadVerified&&performReload
      ?await captureProjectActivation(destination.nodeId,parent.nodeId)
      :{activeProject:null,activeGroup:null,activePad:null,groupRootId:null};

    assertWriteSession();
    const recoveryCheckpoint=createProjectRecoveryCheckpoint({
      device:deviceInfo,
      projectNumber:project,
      destinationFid:destination.nodeId,
      parentFid:parent.nodeId,
      backup,
      candidate:data,
      activation,
      operation:'project-write'
    });
    await recoveryStore.saveCheckpoint(recoveryCheckpoint);
    await transactionJournal.completePhase(recoveryCheckpoint.id,'PRECHECK',{
      project,
      destinationFid:destination.nodeId,
      projectAuthoring:profile.projectAuthoring,
      sampleDependencies:{
        referenced:sampleDependencies.referencedSampleSlots?.length??null,
        missing:sampleDependencies.missingSampleSlots?.length??null
      },
      activeProjectBeforeWrite,
      previewCrcVerified:expectedOriginalCrc32!=null||expectedCandidateCrc32!=null
    });
    await transactionJournal.beginPhase(recoveryCheckpoint.id,'CHECKPOINT',{
      originalCrc32:recoveryCheckpoint.original.crc32,
      candidateCrc32:recoveryCheckpoint.candidate.crc32
    });

    let mutationAttempted=false;
    let candidateWritten=false;
    let phase='CHECKPOINT';
    const isSessionCurrent=()=>{
      try{assertWriteSession();return true;}
      catch{return false;}
    };
    const requireRecovery=async error=>{
      const reason=String(error?.message||error);
      const requiredCheckpoint=await updateRecoveryCheckpoint(recoveryCheckpoint.id,{
        status:'requires-recovery',error:reason
      });
      try{await transactionJournal.markRequiresRecovery(recoveryCheckpoint.id,{phase});}catch{}
      if(requiredCheckpoint&&isSessionCurrent())emitRecoveryEvent({
        type:'required',status:'requires-recovery',checkpointId:recoveryCheckpoint.id,
        projectNumber:project,reason
      });
    };
    try{
      await onBackup?.({
        project,name:backup.name,size:backup.size,data:backup.data.slice(),
        recoveryCheckpointId:recoveryCheckpoint.id
      });
      await transactionJournal.completePhase(recoveryCheckpoint.id,'CHECKPOINT',{
        originalBytes:backup.data.byteLength
      });

      phase='WRITE';
      await transactionJournal.beginPhase(recoveryCheckpoint.id,'WRITE',{
        bytes:data.byteLength,
        destinationFid:destination.nodeId
      });
      // A local checkpoint can wait on IndexedDB. Re-read only for authoring
      // drafts, under the same FILE lease; Restore has a separate contract.
      assertWriteSession();
      if(editSource!=null){
        const currentParent=await resolveProjectsDirectory();
        assertWriteSession();
        if(currentParent.nodeId!==parent.nodeId)throw staleEditorSource();
        const currentProjects=await listDirectory(currentParent.nodeId,'/projects');
        assertWriteSession();
        const entry=currentProjects.find(item=>item.fileName===`/projects/${project}`&&item.fileType==='folder');
        if(!entry||entry.nodeId!==editSource.fileId)throw staleEditorSource();
        const current=await getFile(entry.nodeId);
        assertWriteSession();
        assertEditorArchive(editSource,project,entry.nodeId,current.data);
        const currentActiveFid=await getActiveNode(currentParent.nodeId);
        assertWriteSession();
        assertProjectWriteActiveGuard({
          destinationFid:entry.nodeId,activeProjectFid:currentActiveFid,
          requireInactive,expectedActiveProjectFid
        });
      }
      assertWriteSession(); // Last session check before dispatch; FILE has no compare-and-swap.
      mutationAttempted=true;
      await putFile({
        data,filename:project,parentId:parent.nodeId,destinationId:destination.nodeId,
        metadata:null,onProgress,timeout,isDirectory:true
      });
      candidateWritten=true;
      await updateRecoveryCheckpoint(recoveryCheckpoint.id,{status:'candidate-written'});
      assertWriteSession();
      await initFileSystem();
      await transactionJournal.completePhase(recoveryCheckpoint.id,'WRITE',{bytes:data.byteLength});

      phase='READBACK';
      await transactionJournal.beginPhase(recoveryCheckpoint.id,'READBACK',{
        destinationFid:destination.nodeId
      });
      assertWriteSession();
      const readback=await getFile(destination.nodeId);
      assertWriteSession();
      if(profile.projectAuthoring)validateProjectArchive(readback.data,{profile});
      else parseProjectArchive(readback.data);
      const readbackCrc32=crc32Hex(readback.data);
      if(!crcEqual(readbackCrc32,candidateCrc32))
        throw new Error('Project readback CRC mismatch after write.');
      const verification=compareProjectArchiveMembers(data,readback.data);
      await transactionJournal.completePhase(recoveryCheckpoint.id,'READBACK',{
        bytes:readback.data.byteLength,
        candidateCrc32,
        readbackCrc32,
        crcVerified:true
      });

      phase='RELOAD';
      let reload=null;
      if(profile.projectReloadVerified&&performReload){
        await transactionJournal.beginPhase(recoveryCheckpoint.id,'RELOAD',{
          cycle:cycleReload
        });
        assertWriteSession();
        reload=await reloadProject(destination.nodeId,parent.nodeId,{
          cycle:cycleReload,
          activeGroup:activation.activeGroup,
          activePad:activation.activePad
        });
        await transactionJournal.completePhase(recoveryCheckpoint.id,'RELOAD',{
          activeProjectFid:reload.activeProjectFid
        });
      }else{
        await transactionJournal.skipPhase(recoveryCheckpoint.id,'RELOAD',{
          reason:performReload?'reload-not-hardware-verified':'reload-disabled'
        });
      }

      phase='VERIFY';
      await transactionJournal.beginPhase(recoveryCheckpoint.id,'VERIFY');
      assertWriteSession();
      const activationVerified=reload
        ?Number(reload.activeProjectFid)===Number(destination.nodeId)
        :null;
      await transactionJournal.completePhase(recoveryCheckpoint.id,'VERIFY',{
        matchedMembers:verification.matched??null,
        firmwareAddedMembers:verification.added??null,
        candidateCrc32,
        readbackCrc32,
        crcVerified:true,
        activationVerified
      });
      const verifiedCheckpoint=await updateRecoveryCheckpoint(recoveryCheckpoint.id,{
        status:'verified',
        verifiedAt:new Date().toISOString()
      });
      if(verifiedCheckpoint&&isSessionCurrent())emitRecoveryEvent({
        type:'resolved',status:'verified',checkpointId:recoveryCheckpoint.id,projectNumber:project
      });
      return{
        project,
        fileId:destination.nodeId,
        verification,
        reload,
        diff,
        readbackCrc32,
        sampleDependencies,
        activeProjectBeforeWrite,
        backup:{name:backup.name,size:backup.size},
        recoveryCheckpoint:{
          id:recoveryCheckpoint.id,
          status:verifiedCheckpoint?.status||'candidate-written'
        },
        transactionJournal:await transactionJournal.getJournal(recoveryCheckpoint.id)
      };
    }catch(error){
      try{await transactionJournal.failPhase(recoveryCheckpoint.id,phase,error);}
      catch{}

      if(!mutationAttempted){
        await updateRecoveryCheckpoint(recoveryCheckpoint.id,{
          status:'aborted',
          error:String(error?.message||error)
        });
        try{await transactionJournal.markAborted(recoveryCheckpoint.id,{phase});}catch{}
        throw error;
      }

      if(!candidateWritten||!isSessionCurrent()||isDeviceUnsafe()){
        await requireRecovery(error);
        throw error;
      }
      try{
        await transactionJournal.beginPhase(recoveryCheckpoint.id,'ROLLBACK',{
          failedPhase:phase
        });
        assertWriteSession();
        await putFile({
          data:backup.data,filename:project,parentId:parent.nodeId,destinationId:destination.nodeId,
          metadata:null,timeout,isDirectory:true
        });
        assertWriteSession();
        await initFileSystem();
        assertWriteSession();
        const restored=await getFile(destination.nodeId);
        assertWriteSession();
        compareProjectArchiveMembers(backup.data,restored.data);
        if(profile.projectReloadVerified&&performReload)await reloadProject(
          destination.nodeId,parent.nodeId,{
            cycle:cycleReload,
            activeGroup:activation.activeGroup,
            activePad:activation.activePad
          }
        );
        error.projectRollbackSucceeded=true;
        await transactionJournal.completePhase(recoveryCheckpoint.id,'ROLLBACK',{
          restoredBytes:restored.data.byteLength
        });
        const rolledBackCheckpoint=await updateRecoveryCheckpoint(recoveryCheckpoint.id,{
          status:'rolled-back',
          rollbackAt:new Date().toISOString(),
          error:String(error?.message||error)
        });
        if(rolledBackCheckpoint&&isSessionCurrent())emitRecoveryEvent({
          type:'resolved',status:'rolled-back',checkpointId:recoveryCheckpoint.id,projectNumber:project
        });
      }catch(rollbackError){
        error.projectRollbackSucceeded=false;
        error.rollbackError=rollbackError;
        try{await transactionJournal.failPhase(recoveryCheckpoint.id,'ROLLBACK',rollbackError,{failedPhase:phase});}
        catch{}
        if(!isSessionCurrent()){
          await requireRecovery(error);
          throw error;
        }
        const failedRollbackCheckpoint=await updateRecoveryCheckpoint(recoveryCheckpoint.id,{
          status:'rollback-failed',
          rollbackAt:new Date().toISOString(),
          error:String(error?.message||error),
          rollbackError:String(rollbackError?.message||rollbackError)
        });
        if(failedRollbackCheckpoint&&isSessionCurrent())emitRecoveryEvent({
          type:'required',status:'rollback-failed',checkpointId:recoveryCheckpoint.id,
          projectNumber:project,reason:String(rollbackError?.message||rollbackError)
        });
        if(isSessionCurrent())markDeviceUnsafe(
          'Project rollback failed after a project write verification error: '+
          String(rollbackError?.message||rollbackError)
        );
      }
      throw error;
    }
  },'project write transaction'),'project write transaction',{mode:'mutation'});

  const getProjectRecoveryCheckpoint=id=>recoveryStore.getCheckpoint(id);
  const listProjectRecoveryCheckpoints=()=>recoveryStore.listCheckpoints();
  const deleteProjectRecoveryCheckpoint=id=>recoveryStore.deleteCheckpoint(id);
  const getProjectTransactionJournal=id=>transactionJournal.getJournal(id);

  const restoreProjectRecoveryCheckpoint=async(id,options={})=>{
    options.assertSession?.();
    const checkpoint=await recoveryStore.getCheckpoint(id);
    if(!checkpoint)throw new Error('Project recovery checkpoint was not found: '+String(id||''));
    const status=String(checkpoint.status||'');
    if(!['requires-recovery','rollback-failed','verified','rolled-back','candidate-written'].includes(status))
      throw new Error('Project recovery checkpoint cannot be restored from status '+status+'.');
    const openingProof=assertRecoveryIdentityMatch(checkpoint.device,getConnectedDeviceInfo(),'Recovery checkpoint');
    const assertOrigin=captureProjectOrigin(openingProof);
    const assertRecoverySession=()=>{
      options.assertSession?.();
      const info=getConnectedDeviceInfo();
      if(!info)throw new Error('EP-series device is not connected.');
      assertRecoveryIdentityMatch(checkpoint.device,info,'Recovery checkpoint');
      assertOrigin();
    };
    assertRecoverySession();
    const original=checkpoint.original?.data instanceof Uint8Array
      ?checkpoint.original.data.slice()
      :new Uint8Array(checkpoint.original?.data||[]);
    if(!original.byteLength)throw new Error('Recovery checkpoint original archive is missing.');
    if(crc32Hex(original)!==String(checkpoint.original?.crc32||''))
      throw new Error('Recovery checkpoint original archive checksum mismatch.');
    const projectNumber=String(checkpoint.project?.number||'');
    if(!/^\d{2}$/.test(projectNumber))throw new Error('Recovery checkpoint project number is invalid.');
    const storedProject=/P(\d{2})\.tar$/i.exec(String(checkpoint.original?.name||''))?.[1];
    if(storedProject&&storedProject!==projectNumber)
      throw new Error('Recovery archive filename conflicts with the checkpoint project.');
    const file={
      name:'P'+projectNumber+'.tar',
      size:original.byteLength,
      type:'application/x-tar',
      async arrayBuffer(){return original.buffer.slice(original.byteOffset,original.byteOffset+original.byteLength);}
    };
    const result=await uploadProjectArchive(file,{
      ...options,
      assertSession:assertRecoverySession,
      recoverySourceCheckpointId:checkpoint.id
    });
    assertRecoverySession();
    const restoredCheckpoint=await recoveryStore.updateCheckpoint(checkpoint.id,{
      status:'restored',transactionStatus:'succeeded',
      restoredAt:new Date().toISOString()
    });
    let sameSession=true;
    try{assertRecoverySession();}catch{sameSession=false;}
    if(sameSession)emitRecoveryEvent({
      type:'resolved',status:'restored',checkpointId:checkpoint.id,
      projectNumber,restoredByCheckpointId:result?.recoveryCheckpoint?.id||null
    });
    return{...result,recoverySourceCheckpoint:restoredCheckpoint};
  };

  const downloadProjectArchive=async(path,onProgress)=>
    runFileOperation(async()=>{
      await initRead();
      const files=await listDeviceFiles();
      const node=files.find(item=>item.fileName===path);
      if(!node)throw new Error(`EP-series project path not found: ${path}`);
      return getFile(node.nodeId,onProgress);
    });

  return{
    resetProjectRuntime,
    getProjectRuntimeSettleState,
    assertProjectRuntimeSettled,
    listProjectArchivesReadOnly,
    readProjectArchiveReadOnly,
    reloadProjectArchive,
    previewProjectArchiveWrite,
    uploadProjectArchive,
    downloadProjectArchive,
    getProjectRecoveryCheckpoint,
    listProjectRecoveryCheckpoints,
    deleteProjectRecoveryCheckpoint,
    getProjectTransactionJournal,
    restoreProjectRecoveryCheckpoint
  };
}
