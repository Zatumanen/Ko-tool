import{
  connectEp133,isConnected,markDeviceUnsafe,getConnectedDeviceInfo,getDeviceSessionToken,onFileEvent,waitForFileEvent,
  listDirectory,getFile,getFileMetadata,getFileInfo,uploadSampleToSlot,withFileTransaction,
  listProjectArchivesReadOnly,readProjectArchiveReadOnly,uploadProjectArchive,
  getProjectRecoveryCheckpoint,listProjectRecoveryCheckpoints,deleteProjectRecoveryCheckpoint,
  restoreProjectRecoveryCheckpoint,
  deleteFile,moveFile,setFileMetadata,startPlayback,stopPlayback,normalizeFileName,
  prepareSampleTransferMetadata,prepareSampleLocalMetadata,createTransferFileName
}from '../index.js?v=20261001-1';
import{deviceRuntime,getDeviceRuntimeSnapshot,onDeviceRuntimeChange}from '../deviceRuntime.js';
import{TE_SYSEX_FILE_EVENT_METADATA_UPDATED}from '../constants.js';
import{createSampleMemory,resolveSampleTabs}from '../sampleMemory.js?v=20261001-1';
import{getEpDeviceProfile}from '../deviceProfile.js?v=20261001-1';
import{createSamplePropertiesController}from './samplePropertiesController.js?v=20261001-1';
import{createPadMetadataReader,getPadReadAvailability}from '../padMetadataReadOnly.js';
import{createReadOnlyPadPropertiesController}from './padPropertiesReadOnlyController.js';
import{createSampleStore}from '../sampleStore.js?v=20261001-1';
import{createSessionGuard}from './sessionGuard.js?v=20261001-1';
import{createFeedbackController}from './feedback.js?v=20261001-1';
import{createDiagnosticLog,installMyEpDiagnosticExport}from './diagnosticLog.js?v=20261114-1';
import{buildFileItemFromInfo}from './fileModel.js?v=20261001-1';
import{createFileEventController}from './fileEvents.js?v=20261001-1';
import{createConnectionLifecycle}from './connectionLifecycle.js?v=20261001-1';
import{createSampleLibrarySyncController}from './sampleLibrarySync.js?v=20261001-1';
import{createSampleReadController}from './sampleReadController.js?v=20261001-1';
import{createSampleDeleteController}from './sampleDeleteController.js?v=20261001-1';
import{createSampleUploadController}from './sampleUploadController.js?v=20261001-1';
import{chooseSampleUploadTargets}from './sampleUploadChoice.js?v=20261001-1';
import{captureSampleFolderDrop,discoverSampleFolderFiles}from './sampleFolderDiscovery.js';
import{createSampleFolderIngress}from './sampleFolderIngress.js';
import{createSampleMoveController}from './sampleMoveController.js?v=20261001-1';
import{verifyNativeProjectSlotMove}from '../sampleMoveProjectVerification.js?v=20261021-1';
import{createSampleCopyController}from './sampleCopyController.js?v=20261001-1';
import{createSampleRenameController}from './sampleRenameController.js?v=20261001-1';
import{createDevicePadSelectionController}from './devicePadSelectionController.js?v=20261001-1';
import{createSampleTransferCoordinator}from './sampleTransferCoordinator.js?v=20261001-1';
import{createSampleVerificationController}from './sampleVerification.js?v=20261001-1';
import{createDeviceView}from './deviceView.js?v=20261001-1';
import{createProjectReadOnlyController}from './projectReadOnlyController.js?v=20261001-1';
import{createVerifiedProjectEditorController}from './projectEditorController.js?v=20261001-1';
import{createProjectSequencerController}from './projectSequencerController.js?v=20261001-1';
import{createBackupRestoreController}from './backupRestoreController.js?v=20261001-1';
import{outputFileName}from '../../output-name.js';

const DEFAULT_SERVICES=Object.freeze({
  connectEp133,isConnected,markDeviceUnsafe,getConnectedDeviceInfo,getDeviceSessionToken,onFileEvent,waitForFileEvent,
  listDirectory,getFile,getFileMetadata,getFileInfo,uploadSampleToSlot,withFileTransaction,
  listProjectArchivesReadOnly,readProjectArchiveReadOnly,uploadProjectArchive,
  getProjectRecoveryCheckpoint,listProjectRecoveryCheckpoints,deleteProjectRecoveryCheckpoint,restoreProjectRecoveryCheckpoint,
  deleteFile,moveFile,setFileMetadata,startPlayback,stopPlayback,normalizeFileName,
  prepareSampleTransferMetadata,prepareSampleLocalMetadata,createTransferFileName,
  getDeviceRuntimeSnapshot,onDeviceRuntimeChange,
  assertCanStartFileRead:()=>deviceRuntime.assertCanStartFileOperation({mode:'read'})
});

export function createEpWorkspace({
  dom,services={},showError,
  documentRef=globalThis.document,windowRef=globalThis.window
}={}){
  if(!dom)throw new TypeError('EP workspace requires a DOM registry.');
  const api={...DEFAULT_SERVICES,...services};
  const{
    connectEp133,isConnected,markDeviceUnsafe,getConnectedDeviceInfo,getDeviceSessionToken,onFileEvent,waitForFileEvent,
    listDirectory,getFile,getFileMetadata,getFileInfo,uploadSampleToSlot,withFileTransaction,
    listProjectArchivesReadOnly,readProjectArchiveReadOnly,uploadProjectArchive,
    getProjectRecoveryCheckpoint,listProjectRecoveryCheckpoints,deleteProjectRecoveryCheckpoint,restoreProjectRecoveryCheckpoint,
    deleteFile,moveFile,setFileMetadata,startPlayback,stopPlayback,normalizeFileName,
    prepareSampleTransferMetadata,prepareSampleLocalMetadata,createTransferFileName,
    getDeviceRuntimeSnapshot,onDeviceRuntimeChange,assertCanStartFileRead
  }=api;
  const{
    open,panel,close,title,list,tabs,search,searchClear,searchCount,
    deviceHead,deviceName,connectionOverlay,statusEl,memoryStats,memoryMeter,sampleCount,txIndicator,rxIndicator,
    properties,propertiesGrid,globalProgress,globalProgressLabel,globalProgressFill,globalProgressText,
    confirmDialog,confirmMessage,confirmOk,confirmCancel,
    samplesPanel,projectsPanel,samplesViewButton,projectsViewButton,
    projectList,projectInspector,projectRefresh,projectAutoRefresh,projectEdit,
    projectEditorDialog,projectEditorClose,projectEditorForm,projectEditorSummary,projectEditorSave,projectEditorCancel,
    projectSequencer,sequencerDialog,sequencerClose,sequencerPattern,sequencerBars,sequencerPageLabel,
    sequencerPrevPage,sequencerNextPage,sequencerGrid,sequencerNotes,sequencerAutomation,sequencerPatternSummary,
    sequencerSave,sequencerCancel,sequencerNewPattern,sequencerNewPatternBars,sequencerCreatePattern,
    sequencerDefaultVelocity,sequencerDefaultDuration,sequencerSceneIndex,sequencerSceneA,sequencerSceneB,
    sequencerSceneC,sequencerSceneD,sequencerSceneNum,sequencerSceneDen,sequencerApplyScene,
    sequencerCurrentScene,sequencerSong,sequencerApplySong,
    projectBackup,projectRecovery,backupDialog,backupClose,backupProject,backupProjectSamples,backupDevice,
    restoreFile,restoreSummary,restoreProjectSelect,restoreRun,recoveryList,recoveryDetail,recoveryRestore,recoveryDownload,recoveryDelete
  }=dom;

  const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,c=>({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  }[c]));
  const humanError=message=>String(message||'OPERATION FAILED.').toUpperCase();
  const diagnostics=createDiagnosticLog();
  const logTechnical=(label,error)=>{
    // Diagnostic export never stores this label, Error, stack or details.
    try{diagnostics.logError(label,error);}catch{/* Observer only. */}
    const detail=String(error?.stack||error?.message||error||'unknown error');
    console.error(label,error);
    const log=documentRef?.getElementById?.('log-tab');
    if(log)log.insertAdjacentHTML('beforeend','<div><i class="fas fa-exclamation-triangle"></i> MY EP · '+escapeHtml(label)+' · '+escapeHtml(detail)+'</div>');
  };
  const logUploadTiming=({slot,preparationTiming:t,preflightMs,preparingMs,uploadingMs,verifyingMs})=>{
    const log=documentRef?.getElementById?.('log-tab');
    if(!log)return;
    const seconds=value=>(Math.max(0,Number(value)||0)/1000).toFixed(2)+'s';
    const row=documentRef.createElement('div');
    row.textContent='MY EP · SLOT '+String(slot).padStart(3,'0')+
      ' · PREFLIGHT (BATCH) '+seconds(preflightMs)+
      ' · PREPARING '+seconds(preparingMs)+
      ' · UPLOADING '+seconds(uploadingMs)+
      ' · VERIFY '+seconds(verifyingMs)+
      (t?' · '+t.path.toUpperCase()+' '+t.sourceHz+'→'+t.targetHz+' Hz · READ '+seconds(t.readMs)+
        ' · INSPECT '+seconds(t.inspectMs)+' · DECODE '+seconds(t.decodeMs)+' · SRC '+seconds(t.resampleMs):'');
    log.append(row);
  };
  const reportError=(message,error)=>{
    logTechnical(message,error);
    // An unresolved journal or a failed local recovery scan intentionally
    // prevents normal bootstrap and project reads. Keep local Recovery
    // reachable instead of covering it with a misleading retry dialog.
    const recoveryReadBlocked=runtimeSnapshot?.status==='recovery-required'||
      (runtimeSnapshot?.status==='blocked'&&runtimeSnapshot.recovery?.hydrated===false&&
        String(runtimeSnapshot.safety?.reason||'').startsWith('Local recovery scan failed'));
    if(recoveryReadBlocked&&
      (message==='COULD NOT READ EP SAMPLE LIBRARY.'||message==='COULD NOT READ PROJECTS.')){
      setLibraryStaleAfterCopy(true);
      return;
    }
    const reason=String(error?.message||'').trim();
    // Do not hide the reason a guarded action was refused. Show it as plain
    // text; technical stacks and transport packets remain only in Logs.
    showError?.(humanError(message)+(reason?'\n'+reason.slice(0,260):'')+
      '\nCheck the device status and Logs tab before retrying.');
  };

  const deviceView=createDeviceView({
    title,deviceName,deviceHead,connectionOverlay,status:statusEl,
    memoryStats,memoryMeter,sampleCount,txIndicator,rxIndicator,
    getDeviceProfile:getEpDeviceProfile
  });
  let libraryStaleAfterCopy=false;
  const copyStaleStatus=()=>{
    if(runtimeSnapshot?.status==='blocked'&&runtimeSnapshot.recovery?.hydrated===false&&
      String(runtimeSnapshot.safety?.reason||'').startsWith('Local recovery scan failed'))
      return 'SAMPLE LIBRARY STALE · KEEP JOURNALS · WRITES BLOCKED · PROJECTS → RECOVERY';
    if(runtimeSnapshot?.status==='recovery-required'){
      if(runtimeSnapshot.recovery?.hydrated===true&&runtimeSnapshot.connection?.device?.recoveryProofAvailable===true&&
        runtimeSnapshot.recovery?.transaction?.source==='sample')
        return 'SAMPLE LIBRARY STALE · RECOVERY REQUIRED · PROJECTS → RECOVERY → VERIFY DEVICE STATE';
      if(runtimeSnapshot.recovery?.transaction?.source==='project')
        return 'SAMPLE LIBRARY STALE · KEEP CHECKPOINT · PROJECTS → RECOVERY';
      return 'SAMPLE LIBRARY STALE · KEEP JOURNALS · WRITES BLOCKED · PROJECTS → RECOVERY';
    }
    return 'SAMPLE LIBRARY STALE · RECONNECT TO REFRESH';
  };
  const setStatus=text=>deviceView.setStatus(libraryStaleAfterCopy?copyStaleStatus():text);
  const setLibraryStaleAfterCopy=value=>{
    const enteringStale=value&&!libraryStaleAfterCopy;
    libraryStaleAfterCopy=value;
    list.toggleAttribute('data-stale-inventory',value);
    statusEl?.classList.toggle('ep133-visually-hidden',!value);
    if(value)setStatus('');
    if(enteringStale)list.dispatchEvent(new Event('ko:sample-inventory-stale'));
  };
  const setConnectionOverlay=text=>deviceView.setConnectionOverlay(text);
  const renderDeviceStats=(metadata,count)=>deviceView.renderStats(metadata,count);

  let synchronized=false;
  let metadataHydrating=false;
  let mutating=false;
  let legacyConnectionUnsafe=false;
  let activeDeviceProfile=deviceView.getActiveProfile();
  let propertiesController=null;
  let sampleDeleteController=null;
  let sampleMoveController=null;
  let sampleUploadController=null,sampleCopyController=null;
  let padReadController=null;
  let memory=null;
  let runtimeSnapshot=getDeviceRuntimeSnapshot();
  try{diagnostics.logRuntime(runtimeSnapshot);}catch{/* Observer only. */}
  const runtimeUnsafe=()=>runtimeSnapshot?.status==='unsafe';
  const runtimeReady=()=>runtimeSnapshot?.status==='ready';
  const sampleStore=createSampleStore();
  const{captureBatchSession,assertBatchSession}=createSessionGuard(getDeviceSessionToken);
  // The folder picker is asynchronous local input discovery. Its intent
  // must not acquire a fresh device/session or slot after discovery.
  const folderReady=()=>isConnected()&&synchronized&&!metadataHydrating&&!mutating&&
    !legacyConnectionUnsafe&&!libraryStaleAfterCopy&&runtimeReady()&&
    runtimeSnapshot?.connection?.status==='connected'&&
    runtimeSnapshot?.connection?.device?.recoveryProofAvailable===true&&
    runtimeSnapshot?.ownership?.status==='owned'&&runtimeSnapshot?.safety?.status==='safe'&&
    runtimeSnapshot?.recovery?.hydrated===true&&panel.style.display!=='none'&&
    !samplesPanel?.hidden&&documentRef?.visibilityState!=='hidden';
  const repitchForIngress=()=>repitchCheckbox?.isConnected===true&&repitchCheckbox.checked===true;
  const folderIngress=createSampleFolderIngress({
    capture:slot=>{
      if(!folderReady()||sampleUploadController?.hasPendingAdmission()||
        confirmDialog?.hidden===false||memory?.getSlot(slot?.id)!==slot)
        throw new Error('Finish the current operation and drop the folder again.');
      const parentId=sampleStore.getSoundsParentId();
      if(!parentId)throw new Error('Sample library is not ready.');
      return Object.freeze({slot,session:captureBatchSession(),epoch:runtimeSnapshot.connection.epoch,
        parentId,repitch:repitchForIngress()});
    },
    isCurrent:origin=>folderReady()&&
      getDeviceSessionToken()===origin.session&&runtimeSnapshot.connection.epoch===origin.epoch&&
      sampleStore.getSoundsParentId()===origin.parentId&&memory?.getSlot(origin.slot.id)===origin.slot&&
      repitchForIngress()===origin.repitch
  });
  const unsubscribeFolderStore=sampleStore.subscribe(folderIngress.invalidate);
  const onFolderVisibility=()=>{if(documentRef?.visibilityState==='hidden')folderIngress.invalidate();};
  windowRef?.addEventListener?.('pagehide',folderIngress.invalidate);
  documentRef?.addEventListener?.('visibilitychange',onFolderVisibility);
  documentRef?.addEventListener?.('drop',folderIngress.invalidate,true);
  const waitForMetadataUpdate=nodeId=>waitForFileEvent(
    event=>event?.type===TE_SYSEX_FILE_EVENT_METADATA_UPDATED&&Number(event?.data?.nodeId)===Number(nodeId),
    {timeout:500}
  );
  const applySoundsMetadata=(metadata,{complete=false}={})=>{
    const soundsMetadata=sampleStore.mergeSoundsMetadata(metadata||{},{complete});
    if(complete||Object.prototype.hasOwnProperty.call(metadata||{},'tabs')){
      memory?.setTabs(resolveSampleTabs(metadata?.tabs,activeDeviceProfile.fallbackTabs),undefined,{keepSelectedVisible:true});
    }
    renderDeviceStats(soundsMetadata,sampleStore.countOccupied());
    return soundsMetadata;
  };
  const syncMetadataAfterMutation=async(nodeId,eventPromise,fileOps=null)=>{
    const event=await eventPromise;
    const readMetadata=fileOps?.getFileMetadata||getFileMetadata;
    const metadata=event?.data?.metadata||await readMetadata(nodeId);
    if(Number(nodeId)===Number(sampleStore.getSoundsParentId()))return applySoundsMetadata(metadata,{complete:!event?.data?.metadata});
    if(Number(nodeId)>=1&&Number(nodeId)<=999){
      sampleStore.setMetadata(Number(nodeId),metadata||{});
      propertiesController?.renderIfCurrent(Number(nodeId));
    }
    return metadata;
  };

  const updatePadReadAvailability=()=>{
    if(dom.padOpen)dom.padOpen.disabled=!(isConnected()&&synchronized&&!metadataHydrating&&!mutating&&
      runtimeReady()&&!legacyConnectionUnsafe);
  };
  const updateMutationAvailability=()=>{
    if(!folderReady())folderIngress.invalidate();
    memory?.setMutationsEnabled?.(!!(runtimeReady()&&runtimeSnapshot?.connection?.device?.recoveryProofAvailable===true&&synchronized&&!metadataHydrating&&!mutating));
    updatePadReadAvailability();
  };
  const setMutating=value=>{
    mutating=!!value;
    updateMutationAvailability();
  };
  const updateIdentityStatusAvailability=()=>{
    deviceView.setIdentityStatusAvailable(!legacyConnectionUnsafe&&
      runtimeSnapshot?.status!=='disconnected'&&!runtimeUnsafe());
  };
  const unsubscribeRuntime=onDeviceRuntimeChange(snapshot=>{
    runtimeSnapshot=snapshot;
    // Any runtime transition while a local admission is pending invalidates
    // it, including readiness/identity changes that return to the same value.
    folderIngress.invalidate();
    sampleDeleteController?.observeRuntime(snapshot);
    sampleMoveController?.observeRuntime(snapshot);
    sampleUploadController?.observeRuntime(snapshot);
    sampleCopyController?.observeRuntime(snapshot);
    if(libraryStaleAfterCopy)setStatus('');
    updateIdentityStatusAvailability();
    try{diagnostics.logRuntime(snapshot);}catch{/* Observer only. */}
    updateMutationAvailability();
    if(snapshot?.status==='disconnected'||snapshot?.status==='unsafe'){
      propertiesController?.reset();padReadController?.invalidate();
    }
  });

  const{setGlobalProgress,hideGlobalProgress,getGlobalProgressRevision,confirmAction,resolveConfirm}=createFeedbackController({
    globalProgress,globalProgressLabel,globalProgressFill,globalProgressText,
    confirmDialog,confirmMessage,confirmOk,confirmCancel
  });
  const disposeDiagnosticExport=installMyEpDiagnosticExport({
    documentRef,panel,diagnostics,confirmAction,onError:reportError
  });

  // REPITCH is session-local. Tests without a real My EP toolbar retain the
  // legacy direct-upload behavior; production checkbox starts ON.
  const repitchLabel=documentRef?.createElement?.('label')||null;
  const repitchCheckbox=documentRef?.createElement?.('input')||null;
  if(repitchLabel&&repitchCheckbox){
    repitchCheckbox.type='checkbox';
    repitchCheckbox.id='ep133-repitch-enabled';
    repitchCheckbox.checked=true;
    repitchCheckbox.addEventListener?.('input',folderIngress.invalidate);
    repitchCheckbox.addEventListener?.('change',folderIngress.invalidate);
    repitchCheckbox.setAttribute('aria-label','Automatically REPITCH new uploads ×2 with −12 compensation');
    repitchLabel.className='ep133-repitch-toggle';
    repitchLabel.title='When enabled, raw audio is accelerated ×2. Verified SpeedUpperCut audio is not processed twice.';
    repitchLabel.style.cssText='display:inline-flex;align-items:center;gap:5px;white-space:nowrap;cursor:pointer;font-size:11px;';
    repitchLabel.append(repitchCheckbox,' REPITCH ×2 / −12');
    samplesPanel?.querySelector?.('.ep133-sample-nav')?.append?.(repitchLabel);
  }

  let projectEditorController=null;
  let projectSequencerController=null;
  const projectReadOnlyController=createProjectReadOnlyController({
    samplesPanel,projectsPanel,
    samplesButton:samplesViewButton,projectsButton:projectsViewButton,onModeChange:folderIngress.invalidate,
    projectList,projectInspector,refreshButton:projectRefresh,autoRefreshButton:projectAutoRefresh,
    listProjectArchivesReadOnly,readProjectArchiveReadOnly,
    getSampleSlot:slot=>sampleStore.getSlot(slot),
    onProjectLoaded:result=>{
      projectEditorController?.setProject(result);
      projectSequencerController?.setProject(result);
    },
    onProjectCleared:()=>{
      projectEditorController?.setProject(null);
      projectSequencerController?.setProject(null);
    },
    // Pending reads retire new entry authority without touching any draft.
    onReadPendingChange:pending=>{
      projectEditorController?.setReadPending(pending);
      projectSequencerController?.setReadPending(pending);
    },
    canReadProjects:()=>projectEditorDialog?.hidden!==false&&sequencerDialog?.hidden!==false,
    isConnected,setStatus,setGlobalProgress,hideGlobalProgress,reportError,
    getDeviceSession:getDeviceSessionToken,
    canAutoRefresh:()=>!!(
      isConnected()&&synchronized&&runtimeReady()&&!mutating&&!metadataHydrating&&
      panel.style.display!=='none'&&documentRef?.visibilityState!=='hidden'&&
      projectEditorDialog?.hidden!==false&&sequencerDialog?.hidden!==false&&
      backupDialog?.hidden!==false&&confirmDialog?.hidden!==false&&dom.padDialog?.hidden!==false
    ),
    logAutoError:logTechnical,
    setIntervalFn:windowRef?.setInterval?.bind(windowRef),
    clearIntervalFn:windowRef?.clearInterval?.bind(windowRef)
  });

  projectEditorController=createVerifiedProjectEditorController({
    dialog:projectEditorDialog,openButton:projectEdit,closeButton:projectEditorClose,
    form:projectEditorForm,summaryEl:projectEditorSummary,
    saveButton:projectEditorSave,cancelButton:projectEditorCancel,
    uploadProjectArchive,captureBatchSession,assertBatchSession,confirmAction,setStatus,setGlobalProgress,hideGlobalProgress,
    refreshProjects:()=>projectReadOnlyController.refresh(),reportError
  });

  projectSequencerController=createProjectSequencerController({
    dialog:sequencerDialog,openButton:projectSequencer,closeButton:sequencerClose,
    patternSelect:sequencerPattern,barsInput:sequencerBars,pageLabel:sequencerPageLabel,
    prevPageButton:sequencerPrevPage,nextPageButton:sequencerNextPage,
    grid:sequencerGrid,rawEvents:sequencerNotes,automationPanel:sequencerAutomation,
    patternSummary:sequencerPatternSummary,saveButton:sequencerSave,cancelButton:sequencerCancel,
    newPatternInput:sequencerNewPattern,newPatternBars:sequencerNewPatternBars,newPatternButton:sequencerCreatePattern,
    defaultVelocity:sequencerDefaultVelocity,defaultDuration:sequencerDefaultDuration,
    sceneIndexInput:sequencerSceneIndex,sceneA:sequencerSceneA,sceneB:sequencerSceneB,
    sceneC:sequencerSceneC,sceneD:sequencerSceneD,
    sceneNumerator:sequencerSceneNum,sceneDenominator:sequencerSceneDen,sceneApplyButton:sequencerApplyScene,
    currentSceneInput:sequencerCurrentScene,songInput:sequencerSong,songApplyButton:sequencerApplySong,
    uploadProjectArchive,captureBatchSession,assertBatchSession,confirmAction,setStatus,setGlobalProgress,hideGlobalProgress,
    refreshProjects:()=>projectReadOnlyController.refresh(),reportError
  });

  const fileItemFromInfo=info=>buildFileItemFromInfo(info,sampleStore.getFiles());
  const sampleVerification=createSampleVerificationController({sampleStore,listDirectory});
  const{assertSlotsEmpty,assertSlotsDeleted}=sampleVerification;
  const getDroppedFiles=event=>{
    const sourceWindows=[windowRef,windowRef?.opener].filter(Boolean);
    const multi=event.dataTransfer?.getData('application/x-speeduppercut-results');
    let ids=[];
    if(multi){
      try{
        const parsed=JSON.parse(multi);
        if(Array.isArray(parsed))ids=parsed.filter(id=>typeof id==='string');
      }catch{}
    }
    if(!ids.length){
      const resultId=event.dataTransfer?.getData('application/x-speeduppercut-result');
      if(resultId)ids=[resultId];
    }
    if(ids.length){
      const files=[...new Set(ids)].map(id=>
        sourceWindows.map(w=>w.__speedUpperCutFiles?.get(id)).find(Boolean)
      ).filter(item=>item?.result?.blob instanceof Blob).map(item=>
        new File([item.result.blob],item.outputName||outputFileName(item.file.name),{type:'audio/wav'})
      );
      if(files.length)return files;
    }
    return Array.from(event.dataTransfer?.files||[]);
  };
  const getClipboardAudioFiles=event=>Array.from(event.clipboardData?.items||[])
    .filter(item=>String(item.type||'').includes('audio'))
    .map(item=>item.getAsFile?.())
    .filter(Boolean);

  propertiesController=createSamplePropertiesController({
    properties,propertiesGrid,sampleStore,
    getActiveDeviceProfile:()=>activeDeviceProfile,
    isConnected,isSynchronized:()=>synchronized,
    isMetadataHydrating:()=>metadataHydrating,isMutating:()=>mutating,
    withFileTransaction,captureBatchSession,assertBatchSession,
    showError:message=>showError?.(message),logTechnical,escapeHtml
  });
  const closeProperties=()=>propertiesController.close();
  const openProperties=(slot,event)=>propertiesController.open(slot,event);
  const padReader=createPadMetadataReader({withFileTransaction,getConnectedDeviceInfo,
    captureSession:captureBatchSession,assertSession:assertBatchSession,
    assertReadable:()=>{
      if(!isConnected()||!synchronized||metadataHydrating||mutating||runtimeUnsafe()||legacyConnectionUnsafe||propertiesController.hasPendingWrites())
        throw Error('Pad READ requires a synchronized, safe device with no pending library write.');
    }
  });
  padReadController=createReadOnlyPadPropertiesController({dom,reader:padReader,
    getAvailability:()=>getPadReadAvailability(getConnectedDeviceInfo()),
    captureSession:captureBatchSession,assertSession:assertBatchSession,documentRef});
  const openPadProperties=()=>{
    if(dom.padOpen?.disabled)return;
    closeProperties();void padReadController.openFromSample();
  };
  dom.padOpen?.addEventListener('click',openPadProperties);
  const getRenameProfile=()=>{
    const info=getConnectedDeviceInfo();
    if(!info)return null;
    const firmware=String(info.metadata?.os_version||info.metadata?.sw_version||'');
    return getEpDeviceProfile(info.sku,firmware);
  };
  const sampleRenameController=createSampleRenameController({
    sampleStore,isConnected,isSynchronized:()=>synchronized,
    getActiveDeviceProfile:getRenameProfile,captureBatchSession,assertBatchSession,
    withFileTransaction,normalizeFileName
  });

  const sampleReadController=createSampleReadController({
    sampleStore,getMemory:()=>memory,isConnected,getDeviceSessionToken,
    hasPendingIdentity:id=>fileEventController.hasPendingIdentity(id),
    captureObservedIdentity:id=>fileEventController.captureObservedIdentity(id),
    startPlayback,stopPlayback,withFileTransaction,getFile,getFileMetadata,onFileEvent,
    captureBatchSession,assertBatchSession,setGlobalProgress,hideGlobalProgress,reportError
  });
  const stopCurrentPreview=()=>sampleReadController.stopPreview();
  const stopPreviewInBackground=()=>{void stopCurrentPreview().catch(error=>logTechnical('STOP PREVIEW',error));};
  // Partial FILE_LIST rows are visible during bootstrap, but must not queue
  // playback or downloads behind an incomplete/possibly stale listing.
  const requireLibraryReady=()=>{
    if(!synchronized)throw new Error(libraryStaleAfterCopy?copyStaleStatus():'Wait until the EP sample library has finished reading.');
  };
  const auditionSample=slot=>{
    if(!synchronized)return Promise.reject(new Error('Sample library is still reading.'));
    return sampleReadController.audition(slot);
  };
  sampleDeleteController=createSampleDeleteController({
    sampleStore,getSoundsParentId:()=>sampleStore.getSoundsParentId(),
    getSoundsMetadata:()=>sampleStore.getSoundsMetadata(),isConnected,
    isSynchronized:()=>synchronized,
    hasPendingPropertyWrites:()=>propertiesController.hasPendingWrites(),
    hasPendingIdentity:id=>fileEventController.hasPendingIdentity(id),
    confirmAction,withFileTransaction,captureBatchSession,assertBatchSession,getDeviceSessionToken,getDeviceRuntimeSnapshot,
    setMutating,setGlobalProgress,hideGlobalProgress,getFileInfo,getFileMetadata,deleteFile,
    waitForMetadataUpdate,syncMetadataAfterMutation,assertSlotsDeleted,renderDeviceStats,
    readDevice:()=>readDevice(),logTechnical
  });
  // A selected sample may still be auditioning. Stop it before opening a
  // guarded FILE delete transaction; do not overlap playback and mutation.
  const deleteSamples=async targets=>{
    if(!targets?.length||!isConnected()||!synchronized)return false;
    const intent=sampleDeleteController.captureDeleteIntent(targets);
    if(!intent)return false;
    await stopCurrentPreview();
    return sampleDeleteController.deleteSamples(targets,intent);
  };
  const fileEventController=createFileEventController({
    isConnected,getDeviceSessionToken,sampleStore,getSoundsParentId:()=>sampleStore.getSoundsParentId(),
    getSoundsMetadata:()=>sampleStore.getSoundsMetadata(),
    getCurrentPropertySlotId:()=>propertiesController.getCurrentSlotId(),
    withFileTransaction,getFileInfo,getFileMetadata,fileItemFromInfo,applySoundsMetadata,
    renderProperties:slot=>propertiesController.render(slot),
    invalidateReplacementProperties:slotId=>{
      const finishProperties=propertiesController.invalidateReplacedSlot(slotId);
      const finishRename=sampleRenameController.beginObservedReplacement(slotId);
      return ()=>{finishProperties();finishRename();};
    },
    renderDeviceStats,closeProperties,logTechnical
  });
  const{suppressNativeMoveEvent,clearNativeMoveSuppression,markUploadPending,clearUploadPending}=fileEventController;
  const refreshSoundsRuntimeMetadata=async(fileOps=null)=>{
    const soundsParentId=sampleStore.getSoundsParentId();
    if(!soundsParentId)return sampleStore.getSoundsMetadata();
    const readMetadata=fileOps?.getFileMetadata||getFileMetadata;
    const latest=await readMetadata(soundsParentId);
    return latest&&typeof latest==='object'
      ?applySoundsMetadata(latest,{complete:true}):sampleStore.getSoundsMetadata();
  };
  sampleUploadController=createSampleUploadController({
    sampleStore,getMemory:()=>memory,getSoundsParentId:()=>sampleStore.getSoundsParentId(),
    getSoundFormats:()=>sampleStore.getSoundFormats(),getSoundsMetadata:()=>sampleStore.getSoundsMetadata(),
    setSoundsMetadata:value=>sampleStore.setSoundsMetadata(value),getActiveDeviceProfile:()=>activeDeviceProfile,
    isConnected,isSynchronized:()=>synchronized,isDeviceUnsafe:()=>runtimeUnsafe()||legacyConnectionUnsafe,
    captureBatchSession,assertBatchSession,getDeviceSessionToken,markDeviceUnsafe,setMutating,setGlobalProgress,hideGlobalProgress,
    getDeviceConnectionEpoch:()=>getDeviceRuntimeSnapshot().connection.epoch,
    getDeviceRuntimeSnapshot,hasPendingIdentity:id=>fileEventController.hasPendingIdentity(id),
    withFileTransaction,assertSlotsEmpty,refreshSoundsRuntimeMetadata,
    uploadSampleToSlot,prepareSampleLocalMetadata,normalizeFileName,fileItemFromInfo,getFileInfo,getFileMetadata,getFile,
    renderDeviceStats,markUploadPending,clearUploadPending,waitForMetadataUpdate,deleteFile,
    syncMetadataAfterMutation,assertSlotsDeleted,logTechnical,
    onUploadTiming:logUploadTiming,showError:message=>showError?.(message),
    chooseUploadTargets:options=>chooseSampleUploadTargets({documentRef,...options}),
    getRepitchEnabled:()=>repitchCheckbox?.isConnected===true&&repitchCheckbox.checked===true,
    confirmAmbiguousRepitch:({count,total,signal})=>confirmAction(
      'REPITCH: '+count+' of '+total+' WAV files contain PITCH -12 with no verified ×2 provenance. '+
      'UPLOAD THESE '+count+' FILES WITHOUT ×2 (format conversion may still occur)? '+
      'Cancel to stop the whole batch with no device writes.',
      {confirmLabel:'UPLOAD WITHOUT ×2',signal}
    )
  });
  const uploadFilesToSlot=(slot,files)=>sampleUploadController.uploadFilesToSlot(slot,files);
  const uploadDroppedFiles=(slot,event)=>{
    const transfer=event.dataTransfer;
    // Internal prepared-result payloads keep their existing synchronous path.
    const prepared=transfer?.getData('application/x-speeduppercut-result')||
      transfer?.getData('application/x-speeduppercut-results');
    // Genuine SpeedUpperCut drags contain only string IDs. Never let a
    // stale/foreign marker suppress native directory discovery or load just
    // one loose file from an otherwise unreviewed mixed drop.
    const mixedPreparedDrop=prepared&&(transfer?.files?.length||
      Array.from(transfer?.items||[]).some(item=>item?.kind==='file')||
      Array.from(transfer?.types||[]).includes('Files'));
    if(mixedPreparedDrop)throw new Error('Mixed prepared-result and native file drop. Drop prepared results or local files/folders separately.');
    if(prepared)return uploadFilesToSlot(slot,getDroppedFiles(event));
    const folder=captureSampleFolderDrop(transfer);
    if(!folder)return uploadFilesToSlot(slot,getDroppedFiles(event));
    return folderIngress.run(slot,async token=>{
      const {files,sourcePaths,excludedCount}=await discoverSampleFolderFiles(folder,{
        assertCurrent:token.assertCurrent,signal:token.signal});
      token.assertCurrent();
      return sampleUploadController.uploadFilesToSlot(slot,files,{folderIngress:token,
        sourcePaths:new Map(files.map((file,index)=>[file,sourcePaths[index]])),excludedCount});
    });
  };

  sampleMoveController=createSampleMoveController({
    sampleStore,getSoundsParentId:()=>sampleStore.getSoundsParentId(),getSoundsMetadata:()=>sampleStore.getSoundsMetadata(),
    fileItemFromInfo,remapCurrentPropertySlot:(oldId,newId)=>propertiesController.remapCurrentSlot(oldId,newId),
    renderDeviceStats,withFileTransaction,captureBatchSession,assertBatchSession,getDeviceSessionToken,getDeviceRuntimeSnapshot,
    hasPendingIdentity:id=>fileEventController.hasPendingIdentity(id),isConnected,setMutating,setGlobalProgress,hideGlobalProgress,markDeviceUnsafe,verifyNativeProjectSlotMove,suppressNativeMoveEvent,clearNativeMoveSuppression,
    moveFile,readDevice:()=>readDevice(),logTechnical
  });
  sampleCopyController=createSampleCopyController({
    sampleStore,getSoundsParentId:()=>sampleStore.getSoundsParentId(),getSoundsMetadata:()=>sampleStore.getSoundsMetadata(),
    getActiveDeviceProfile:()=>activeDeviceProfile,isConnected,withFileTransaction,captureBatchSession,assertBatchSession,getDeviceSessionToken,
    getDeviceRuntimeSnapshot,hasPendingIdentity:id=>fileEventController.hasPendingIdentity(id),
    setMutating,setGlobalProgress,hideGlobalProgress,assertSlotsEmpty,refreshSoundsRuntimeMetadata,
    getFile,getFileMetadata,prepareSampleTransferMetadata,createTransferFileName,uploadSampleToSlot,
    waitForMetadataUpdate,syncMetadataAfterMutation,getFileInfo,fileItemFromInfo,prepareSampleLocalMetadata,
    renderDeviceStats,deleteFile,readDevice:()=>resyncAfterCopy(),markDeviceUnsafe,logTechnical
  });
  const sampleTransferCoordinator=createSampleTransferCoordinator({
    sampleStore,getActiveDeviceProfile:()=>activeDeviceProfile,isConnected,isSynchronized:()=>synchronized,
    getSoundsParentId:()=>sampleStore.getSoundsParentId(),hasPendingPropertyWrites:()=>propertiesController.hasPendingWrites(),
    hasPendingIdentity:id=>fileEventController.hasPendingIdentity(id),
    moveTransfer:(plan,sourceById,authority)=>sampleMoveController.nativeMoveTransfer(plan,sourceById,authority),
    copyTransfer:(plan,sourceById,sources)=>sampleCopyController.copyTransfer(plan,sourceById,sources)
  });
  const transactionalTransfer=(sources,dropSlot,options)=>sampleTransferCoordinator.transfer(sources,dropSlot,options);

  memory=createSampleMemory({
    listEl:list,tabsEl:tabs,searchEl:search,searchClearEl:searchClear,searchCountEl:searchCount,
    onSelect:slot=>{closeProperties();updatePadReadAvailability();setStatus(slot?'SLOT '+String(slot.id).padStart(3,'0')+' SELECTED':'');},
    onPlay:auditionSample,onDelete:deleteSamples,captureRenameIntent:slot=>sampleRenameController.captureRenameIntent(slot),
    onRename:(slot,value,intent)=>sampleRenameController.rename(slot,value,intent),
    onDownload:slot=>{requireLibraryReady();return sampleReadController.downloadOne(slot);},
    onDownloadMany:selectedSlots=>{requireLibraryReady();return sampleReadController.downloadMany(selectedSlots);},
    canRename:()=>getRenameProfile()?.advancedSampleMetadataWrites===true,onTransfer:transactionalTransfer,
    onDrop:uploadDroppedFiles,onDropAttempt:()=>!folderIngress.conflict(),
    onInternalDragAttempt:()=>!folderIngress.conflict(),onIntentChange:folderIngress.invalidate,onContext:(slot,event)=>openProperties(slot,event),
    onDragStart:closeProperties,getDeviceSession:getDeviceSessionToken,onUserError:(message,error)=>reportError(message,error)
  });
  sampleStore.bindMemory(memory);
  updateMutationAvailability();

  const sampleLibrarySync=createSampleLibrarySyncController({
    captureBatchSession,assertBatchSession,getMemory:()=>memory,getActiveDeviceProfile:()=>activeDeviceProfile,
    sampleStore,withFileTransaction,listDirectory,getFileMetadata,
    setSynchronized:value=>{synchronized=!!value;updateMutationAvailability();},
    setMetadataHydrating:value=>{metadataHydrating=!!value;updateMutationAvailability();},
    setSoundsMetadata:value=>sampleStore.setSoundsMetadata(value),updateMutationAvailability,closeProperties,
    setGlobalProgress,hideGlobalProgress,getGlobalProgressRevision,renderDeviceStats,setStatus,reportError,logTechnical
  });
  const readDevice=async()=>{
    setLibraryStaleAfterCopy(false);
    const reading=sampleLibrarySync.readDevice();
    const checkpoint=fileEventController.captureInventoryReconciliation();
    const result=await reading;
    if(result)fileEventController.completeInventoryReconciliation(checkpoint);
    return result;
  };
  const resyncAfterCopy=()=>{
    // The failed strict COPY has already journaled any residual writes.
    // If Recovery now denies even a FILE read, don't clear the last inventory
    // for a bootstrap that the existing FILE admission cannot start.
    if(runtimeSnapshot?.status==='recovery-required'){
      try{assertCanStartFileRead();}
      catch{
        synchronized=false;
        closeProperties();
        setLibraryStaleAfterCopy(true);
        updateMutationAvailability();
        return;
      }
    }
    return readDevice();
  };

  const backupRestoreController=createBackupRestoreController({
    dialog:backupDialog,openButton:projectBackup,recoveryButton:projectRecovery,closeButton:backupClose,
    backupProjectButton:backupProject,backupProjectSamplesButton:backupProjectSamples,backupDeviceButton:backupDevice,
    restoreInput:restoreFile,restoreSummary,restoreProjectSelect,restoreButton:restoreRun,
    recoveryList,recoveryDetail,recoveryRestoreButton:recoveryRestore,recoveryDownloadButton:recoveryDownload,recoveryDeleteButton:recoveryDelete,
    getSelectedProject:()=>projectReadOnlyController.getState().selectedProject,getConnectedDeviceInfo,
    captureBatchSession,assertBatchSession,
    getActiveDeviceProfile:()=>activeDeviceProfile,sampleStore,withFileTransaction,uploadProjectArchive,restoreProjectRecoveryCheckpoint,
    listProjectRecoveryCheckpoints,getProjectRecoveryCheckpoint,deleteProjectRecoveryCheckpoint,prepareSampleTransferMetadata,
    readDevice:()=>readDevice(),refreshProjects:()=>projectReadOnlyController.refresh(),markDeviceUnsafe,
    confirmAction,setStatus,setGlobalProgress,hideGlobalProgress,reportError
  });

  const devicePadSelectionController=createDevicePadSelectionController({
    isConnected,isSynchronized:()=>synchronized,getMemory:()=>memory,
    sampleStore,withFileTransaction,getFileInfo,getFileMetadata,listDirectory,
    captureBatchSession,assertBatchSession,logTechnical
  });
  onFileEvent(event=>{
    folderIngress.invalidate();
    backupRestoreController.observeFileEvent(event);
    sampleCopyController.observeFileEvent(event);
    sampleMoveController.observeFileEvent(event);
    sampleUploadController.observeFileEvent(event);
    sampleDeleteController.observeFileEvent(event);
    sampleRenameController.observeFileEvent(event);
    void fileEventController.handleFileEvent(event);
    devicePadSelectionController.handleFileEvent(event);
  });

  const renderConnection=state=>{
    setLibraryStaleAfterCopy(false);
    legacyConnectionUnsafe=!!state?.unsafe;
    updateIdentityStatusAvailability();
    activeDeviceProfile=deviceView.renderIdentity(state);
    propertiesController?.reset();
    padReadController?.invalidate();
    const unsafe=runtimeUnsafe()||legacyConnectionUnsafe;
    if(unsafe){
      backupRestoreController.discardPreparedBackup();
      backupRestoreController.invalidateRestorePreflight();
      metadataHydrating=false;synchronized=false;updateMutationAvailability();
      stopPreviewInBackground();closeProperties();hideGlobalProgress();
      panel.classList.add('device-disconnected');
      setConnectionOverlay('POWER CYCLE EP · THEN RELOAD');
      setStatus('EP FILE SAFETY LOCK · POWER CYCLE DEVICE AND RELOAD PAGE');
      if(state?.unsafeReason)logTechnical('EP FILE SAFETY LOCK',state.unsafeReason);
      return;
    }
    if(state?.connected){
      panel.classList.remove('device-disconnected');setConnectionOverlay('');setStatus('CONNECTED');return;
    }
    metadataHydrating=false;synchronized=false;updateMutationAvailability();
    devicePadSelectionController.reset();
    stopPreviewInBackground();closeProperties();hideGlobalProgress();panel.classList.add('device-disconnected');
    const hadConnection=deviceView.hasEverConnected();
    setConnectionOverlay(hadConnection?'DEVICE DISCONNECTED':'CONNECT EP SERIES');
    if(!hadConnection)renderDeviceStats({},0);
    sampleStore.clear();projectReadOnlyController.reset();projectEditorController.close();projectSequencerController.close();
    backupRestoreController.invalidateRestorePreflight();backupRestoreController.close();
    setStatus(hadConnection?'DEVICE DISCONNECTED':'CONNECT EP SERIES');
  };

  const connectionLifecycle=createConnectionLifecycle({
    connectEp133,isConnected,isUnsafe:()=>runtimeUnsafe()||legacyConnectionUnsafe,
    setConnectionOverlay,setSessionNotice:message=>setStatus(message),showError:message=>showError?.(message),logTechnical,
    onDiagnosticError:(stage,error)=>{try{diagnostics.logError(stage,error);}catch{/* Observer only. */}}
  });
  connectionLifecycle.start();

  const closePanel=()=>{
    folderIngress.invalidate();
    closeProperties();padReadController.close();stopPreviewInBackground();panel.style.display='none';panel.setAttribute('aria-hidden','true');
  };
  const openPanel=()=>{
    folderIngress.invalidate();
    connectionLifecycle.arm();panel.style.display='flex';panel.setAttribute('aria-hidden','false');
    if(!isConnected())void connectionLifecycle.autoConnect();
  };
  const handleConnection=state=>{
    folderIngress.invalidate();
    renderConnection(state);
    if(state?.connected&&!state?.unsafe){
      void readDevice();
      if(projectReadOnlyController.getState().mode==='projects')void projectReadOnlyController.refresh();
    }
  };
  const handlePaste=event=>{
    if(folderIngress.conflict())return;
    if(dom.padDialog?.hidden===false||panel.style.display==='none'||!synchronized||mutating)return;
    const files=getClipboardAudioFiles(event);const slot=memory.getSelected();
    if(files.length&&slot)void uploadFilesToSlot(slot,files).catch(error=>reportError('COULD NOT UPLOAD SAMPLE.',error));
  };
  const handlePointerDown=event=>{
    const target=event.target;
    const insideProperties=properties?.contains(target);
    if(properties&&!properties.hidden&&!insideProperties&&!target.closest?.('.ep133-sample-row'))closeProperties();
    const insideDialog=(folderIngress.isPending()&&target.closest?.('.ep133-upload-choice-dialog'))||[confirmDialog,projectEditorDialog,sequencerDialog,backupDialog,dom.padDialog]
      .some(dialog=>dialog&&!dialog.hidden&&dialog.contains(target))||target.closest?.('#waveform-editor');
    if(panel.style.display!=='none'&&!panel.contains(target)&&!insideProperties&&!insideDialog&&memory?.getSelectedSlots().length)
      memory.selectSlots([],{preview:false,navigate:false});
  };
  const handleKeyDown=event=>{
    if(event.key!=='Escape'||event.defaultPrevented)return;
    if(dom.padDialog&&!dom.padDialog.hidden){event.preventDefault();padReadController.close();return;}
    if(confirmDialog&&!confirmDialog.hidden){event.preventDefault();resolveConfirm(false);return;}
    if(projectEditorDialog&&!projectEditorDialog.hidden){event.preventDefault();projectEditorController.close();return;}
    if(sequencerDialog&&!sequencerDialog.hidden){event.preventDefault();projectSequencerController.close();return;}
    if(backupDialog&&!backupDialog.hidden){event.preventDefault();backupRestoreController.close();return;}
    if(properties&&!properties.hidden){event.preventDefault();closeProperties();return;}
    if(panel.style.display!=='none'){event.preventDefault();closePanel();}
  };
  const handleMidiActivity=({direction})=>deviceView.pulseMidiActivity(direction);
  const dispose=()=>{folderIngress.invalidate();unsubscribeFolderStore();windowRef?.removeEventListener?.('pagehide',folderIngress.invalidate);documentRef?.removeEventListener?.('visibilitychange',onFolderVisibility);documentRef?.removeEventListener?.('drop',folderIngress.invalidate,true);dom.padOpen?.removeEventListener('click',openPadProperties);repitchLabel?.remove?.();disposeDiagnosticExport();padReadController.dispose();propertiesController.reset();devicePadSelectionController.reset();projectReadOnlyController.dispose?.();unsubscribeRuntime?.();connectionLifecycle.dispose?.();};

  renderConnection({connected:false});
  return Object.freeze({
    openPanel,closePanel,closeProperties,handleConnection,handlePaste,handlePointerDown,handleKeyDown,handleMidiActivity,dispose,
    isSynchronized:()=>synchronized,isMutating:()=>mutating
  });
}
