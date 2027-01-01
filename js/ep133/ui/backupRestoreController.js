import{BACKUP_SAMPLE_RESTORE_LABEL}from '../sampleTransactionContract.js?v=20261008-1';
import{
  createEpBackupBundle,readEpBackupBundleFile,buildBundleProjectRestorePlan
}from '../backupBundle.js?v=20261001-1';
import{getEpProjectProfile}from '../projectProfile.js?v=20261001-1';
import{assertOfficialEpPakExportDevice,createOfficialEpPak}from '../officialPak.js?v=20261022-1';
import{inspectOfficialPak,readOfficialPakZip}from '../officialPakReader.js?v=20261022-1';
import{stageOfficialPakRestoreReadOnly}from '../officialPakRestoreStaging.js?v=20261117-1';
import{buildOfficialPakPreviewPlan}from '../officialPakPreviewPlan.js?v=20261114-1';
import{preflightProjectSampleDependencies,validateProjectArchive}from '../projectArchive.js?v=20261001-1';
import{crc32Hex,isDeletableProjectRecovery}from '../projectRecovery.js?v=20261001-1';
import{classifyRecoveryDevice}from '../recoveryIdentityProof.js';
import{unresolvedProject}from '../recoveryJournalStatus.js';

import{
  TE_SYSEX_FILE_EVENT_METADATA_UPDATED,TE_SYSEX_FILE_EVENT_FILE_ADDED,
  TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_DELETED,TE_SYSEX_FILE_EVENT_FILE_MOVED
}from '../constants.js?v=20261001-1';
const snapshotChanges=new Set([TE_SYSEX_FILE_EVENT_METADATA_UPDATED,TE_SYSEX_FILE_EVENT_FILE_ADDED,
  TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_DELETED,TE_SYSEX_FILE_EVENT_FILE_MOVED]);

const PROJECT_TAR_LIMIT=128*1024*1024;
const bytes=value=>value instanceof Uint8Array?value:new Uint8Array(value||[]);
const safeProject=value=>{
  const project=String(value||'').padStart(2,'0');
  if(!/^\d{2}$/.test(project))throw new Error('Select a valid project first.');
  return project;
};
const pad=value=>String(value).padStart(3,'0');
const disputedProjectStatus=record=>unresolvedProject(record)&&
  !['requires-recovery','rollback-failed','candidate-written'].includes(String(record?.status||''));
const projectRecoveryDisplayStatus=record=>disputedProjectStatus(record)
  ?'RECOVERY REQUIRED':String(record?.status||'unknown').toUpperCase();
const projectCheckpointRestorable=(record,binding)=>binding==='matched'&&!disputedProjectStatus(record)&&
  ['requires-recovery','rollback-failed','verified','rolled-back','candidate-written'].includes(String(record?.status||''));
class BackupCancelledError extends Error{
  constructor(){super('Backup cancelled by user');this.name='BackupCancelledError';}
}
const dateStamp=()=>new Date().toISOString().replace(/[:.]/g,'-');
const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
}[char]));

const defaultSaveBlob=async(blob,name)=>{
  if(globalThis.showSaveFilePicker){
    try{
      const handle=await globalThis.showSaveFilePicker({suggestedName:name});
      const writable=await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return 'saved';
    }catch(error){
      if(error?.name==='AbortError')return false;
      // A rejected picker is not proof of permission to save via another path.
      // Surface the error in the dialog; never silently claim the file was saved.
      throw error;
    }
  }
  const url=URL.createObjectURL(blob);
  const anchor=document.createElement('a');
  anchor.href=url;anchor.download=name;anchor.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
  return 'handoff'; // The browser accepted a download gesture, not a disk-write receipt.
};

const makeProjectFile=(project,data,name=null)=>{
  const bytesValue=bytes(data).slice();
  const fileName=name||('P'+project+'.tar');
  if(typeof File==='function')return new File([bytesValue],fileName,{type:'application/x-tar'});
  return{
    name:fileName,size:bytesValue.byteLength,type:'application/x-tar',
    async arrayBuffer(){return bytesValue.buffer.slice(bytesValue.byteOffset,bytesValue.byteOffset+bytesValue.byteLength);}
  };
};

const sameBytes=(a,b)=>{
  const left=bytes(a),right=bytes(b);
  if(left.byteLength!==right.byteLength)return false;
  for(let index=0;index<left.length;index++)if(left[index]!==right[index])return false;
  return true;
};

export function createBackupRestoreController({
  dialog,openButton,recoveryButton,closeButton,
  backupProjectButton,backupProjectSamplesButton,backupDeviceButton,
  restoreInput,restoreSummary,restoreProjectSelect,restoreButton,
  recoveryList,recoveryDetail,recoveryRestoreButton,recoveryDownloadButton,recoveryDeleteButton,
  getSelectedProject=()=>null,
  getConnectedDeviceInfo=()=>null,
  getActiveDeviceProfile=()=>null,
  captureBatchSession,assertBatchSession,
  sampleStore,
  withFileTransaction,
  uploadProjectArchive,
  restoreProjectRecoveryCheckpoint,
  listProjectRecoveryCheckpoints,getProjectRecoveryCheckpoint,deleteProjectRecoveryCheckpoint,
  prepareSampleTransferMetadata,
  readDevice=async()=>{},
  refreshProjects=async()=>{},
  confirmAction=async()=>true,
  setStatus=()=>{},setGlobalProgress=()=>{},hideGlobalProgress=()=>{},
  reportError=()=>{},saveBlob=defaultSaveBlob
}={}){
  if(!dialog||typeof withFileTransaction!=='function'||typeof uploadProjectArchive!=='function'||
    typeof captureBatchSession!=='function'||typeof assertBatchSession!=='function')
    throw new TypeError('Backup/restore controller dependencies are incomplete.');

  let restoreSource=null;
  let restorePlan=null;
  let restoreSelectionRequest=0,restoreConfirmation=null;
  let selectedRecoveryId=null;
  let recoveryDownloadView=0,recoveryDownloadPending=false,recoveryDownloadProgress=null;
  let busy=false;
  const pakPreviewInput=dialog.querySelector('#ep133-pak-preview-file');
  const pakPreviewSummary=dialog.querySelector('#ep133-pak-preview-summary');
  const officialProjectButton=dialog.querySelector('#ep133-backup-official-project');
  const officialDeviceButton=dialog.querySelector('#ep133-backup-official-device');
  let preparedBackup=null;
  let backupInProgress=false;
  let cancelRequested=false;
  const cancelBackupButton=dialog.querySelector?.('#ep133-backup-cancel')||null;
  const savePreparedButton=dialog.querySelector('#ep133-backup-save-prepared');
  const discardPreparedButton=dialog.querySelector('#ep133-backup-discard-prepared');
  let readingSnapshot=false,snapshotChanged=false,snapshotSoundsRoot=null,snapshotScope=null;
  const observeFileEvent=event=>{
    if(!readingSnapshot||!snapshotChanges.has(event?.type))return;
    // A plain project TAR contains no sample bytes or library metadata.
    if(snapshotScope==='project'&&snapshotSoundsRoot!=null&&(
      ((event.type===TE_SYSEX_FILE_EVENT_FILE_ADDED||event.type===TE_SYSEX_FILE_EVENT_FILE_UPDATED)
        &&event?.data?.parentId===snapshotSoundsRoot)||
      (event.type===TE_SYSEX_FILE_EVENT_METADATA_UPDATED&&event?.data?.nodeId===snapshotSoundsRoot)))return;
    snapshotChanged=true;
  };
  const assertBackupContinuing=()=>{
    if(cancelRequested)throw new BackupCancelledError();
    if(snapshotChanged)throw new Error('Device files or metadata changed during the backup read. No archive was saved.');
  };
  const requestBackupCancellation=()=>{
    if(!backupInProgress||cancelRequested)return;
    cancelRequested=true;
    if(cancelBackupButton){
      cancelBackupButton.disabled=true;
      cancelBackupButton.textContent='CANCELLING…';
    }
    const currentStep=backupProgress.phase==='BUILDING ARCHIVE'?'ARCHIVE STEP':'DEVICE REQUEST';
    updateBackupProgress('CANCELLING',{
      detail:'FINISHING CURRENT '+currentStep+' · NO PARTIAL ARCHIVE WILL BE SAVED'
    },'cancelling');
  };
  const progressPanel=dialog.querySelector?.('#ep133-backup-operation')||null;
  const phaseElement=dialog.querySelector?.('#ep133-backup-phase')||null;
  const countsElement=dialog.querySelector?.('#ep133-backup-counts')||null;
  const currentElement=dialog.querySelector?.('#ep133-backup-current')||null;
  const detailElement=dialog.querySelector?.('#ep133-backup-detail')||null;
  const progressFill=dialog.querySelector?.('#ep133-backup-progress-fill')||null;
  let backupProgress={phase:'PREPARING',projectDone:0,projectTotal:0,
    sampleDone:0,sampleTotal:0,current:'—',detail:'',percent:0};
  const resetRecoveryDownloadView=()=>{
    ++recoveryDownloadView;
    if(progressPanel&&recoveryDownloadProgress===backupProgress)progressPanel.hidden=true;
    recoveryDownloadProgress=null;
  };
  const updateBackupProgress=(phase,updates={},state='running')=>{
    if(backupInProgress&&cancelRequested&&state==='running'){
      phase='CANCELLING';
      state='cancelling';
      updates={...updates,detail:'FINISHING CURRENT DEVICE REQUEST · NO PARTIAL ARCHIVE WILL BE SAVED'};
    }
    backupProgress={...backupProgress,phase,...updates};
    if(!progressPanel)return;
    progressPanel.hidden=false;
    progressPanel.dataset.state=state;
    if(phaseElement)phaseElement.textContent=state==='failed'?'FAILED':phase;
    if(countsElement)countsElement.textContent=
      'PROJECTS '+backupProgress.projectDone+'/'+backupProgress.projectTotal+
      ' · SAMPLES '+backupProgress.sampleDone+'/'+backupProgress.sampleTotal;
    if(currentElement)currentElement.textContent=backupProgress.current||'—';
    if(detailElement)detailElement.textContent=backupProgress.detail||'';
    if(progressFill)progressFill.style.width=
      Math.max(0,Math.min(100,Number(backupProgress.percent)||0))+'%';
  };
  const failBackup=(error)=>{
    const reason=String(error?.message||error||'Unknown backup error');
    updateBackupProgress('RESULT',{detail:reason},'failed');
  };
  const finishBackup=(outcome)=>{
    const saved=outcome==='saved'||outcome===true;
    const cancelled=outcome===false;
    updateBackupProgress('RESULT',{
      percent:100,
      current:cancelled?'NO FILE SAVED':backupProgress.current,
      detail:saved?'FILE WRITTEN · FILE HANDLE CLOSED':
        cancelled?'CANCELLED BY USER · NO FILE SAVED':
          'DOWNLOAD HANDED TO BROWSER · VERIFY FILE IN DOWNLOADS'
    },cancelled?'cancelled':'done');
    return saved;
  };
  const revealPreparedBackup=backup=>{
    preparedBackup=backup;
    if(savePreparedButton)savePreparedButton.hidden=false;
    if(discardPreparedButton)discardPreparedButton.hidden=false;
  };
  const clearPreparedBackup=()=>{
    const hadBackup=!!preparedBackup;
    preparedBackup=null;
    if(savePreparedButton)savePreparedButton.hidden=true;
    if(discardPreparedButton)discardPreparedButton.hidden=true;
    return hadBackup;
  };
  const discardPreparedBackup=()=>{
    if(!clearPreparedBackup())return;
    updateBackupProgress('DISCARDED',{
      current:'NO FILE SAVED',detail:'PREPARED BACKUP DISCARDED · NO FILE SAVED'
    },'cancelled');
  };
  const writePreparedBackup=async({blob,name,successStatus})=>{
    updateBackupProgress('DOWNLOAD HANDOFF',{current:name,detail:'REQUESTING FILE SAVE',percent:99});
    const outcome=await saveBlob(blob,name);
    if(finishBackup(outcome))setStatus(successStatus);
    return outcome;
  };
  const handoffBackup=async backup=>{
    assertBatchSession(backup.sessionToken);
    backupInProgress=false;
    if(cancelBackupButton)cancelBackupButton.hidden=true;
    if(typeof globalThis.showSaveFilePicker!=='function'){
      await writePreparedBackup(backup);
      return;
    }
    if(globalThis.navigator?.userActivation?.isActive===false){
      revealPreparedBackup(backup);
      updateBackupProgress('READY TO SAVE',{
        current:backup.name,detail:'BACKUP PREPARED · NO FILE SAVED · SELECT SAVE PREPARED BACKUP',percent:99
      },'ready');
      return;
    }
    const retainAfterRefusal=()=>{
      if(dialog.hidden)return;
      try{assertBatchSession(backup.sessionToken);}
      catch{return;}
      revealPreparedBackup(backup);
    };
    let needsRetry=true;
    try{needsRetry=(await writePreparedBackup(backup))===false;}
    finally{
      // Preserve the original failure or cancellation; offer a new explicit
      // click for these bytes, not another read or an implicit download.
      if(needsRetry)retainAfterRefusal();
    }
  };
  const savePreparedBackup=async()=>{
    if(busy||!preparedBackup||dialog.hidden)return;
    const backup=preparedBackup;
    try{assertBatchSession(backup.sessionToken);}
    catch(error){clearPreparedBackup();throw error;}
    setBusy(true);
    try{
      const outcome=await writePreparedBackup(backup);
      if(outcome!==false&&preparedBackup===backup)clearPreparedBackup();
    }finally{
      // A cancelled picker or failed write keeps the same bytes for another
      // explicit attempt, but it must not keep an action from a lost EP session.
      if(preparedBackup===backup){
        try{assertBatchSession(backup.sessionToken);}
        catch{clearPreparedBackup();}
      }
      setBusy(false);
    }
  };
  const setDialogProgress=(label,percent)=>{
    setGlobalProgress(label,percent);
    updateBackupProgress(String(label),{
      current:String(label),
      detail:'DEVICE OPERATION · DO NOT DISCONNECT',
      percent:Number(percent)||0
    });
  };
  const reportDialogError=(message,error)=>{
    failBackup(error);
    // The dialog is above the global error layer. Opening a second, lower
    // modal here traps pointer/focus while hiding the actionable FAILED state.
    // Keep the error inside the active dialog and in technical logs instead.
    if(dialog.hidden)reportError(message,error);
    else{
      setStatus(String(message)+' '+String(error?.message||error));
      console.error(message,error);
    }
  };
  const setBaseDisabled=(button,value)=>{
    if(!button)return;
    button.dataset.baseDisabled=String(!!value);
    button.disabled=busy||!!value;
  };
  const setBusy=value=>{
    busy=!!value;
    for(const button of [
      backupProjectButton,backupProjectSamplesButton,backupDeviceButton,
      officialProjectButton,officialDeviceButton,savePreparedButton,discardPreparedButton,
      restoreButton,recoveryRestoreButton,recoveryDownloadButton,recoveryDeleteButton
    ])if(button)button.disabled=busy||(button.dataset.baseDisabled==='true');
    if(closeButton)closeButton.disabled=busy;
    if(restoreInput)restoreInput.disabled=busy;
    if(pakPreviewInput)pakPreviewInput.disabled=busy;
    if(restoreProjectSelect)restoreProjectSelect.disabled=busy;
  };
  const open=async(mode='backup')=>{
    if(progressPanel&&!busy&&!backupInProgress&&dialog.dataset.mode!==mode)progressPanel.hidden=true;
    resetRecoveryDownloadView();
    dialog.hidden=false;
    dialog.dataset.mode=mode;
    if(mode==='recovery')await refreshRecovery();
  };
  const close=()=>{
    if(busy)return; // Non-cancellable FILE_GET/restore cannot be interrupted by closing.
    resetRecoveryDownloadView();
    discardPreparedBackup();
    dialog.hidden=true;
  };

  const readBackupSnapshot=async(scope,projectNumber=null,format='speeduppercut')=>{
    assertBackupContinuing();
    const info=getConnectedDeviceInfo();
    if(!info)throw new Error('Connect an EP-series device first.');
    const firmware=String(info.metadata?.os_version||info.metadata?.sw_version||'');
    const profile=getEpProjectProfile(info.sku,firmware);
    if(format==='official')assertOfficialEpPakExportDevice(info);
    if(scope==='project+samples'&&!profile.projectAuthoring)
      throw new Error('Project sample dependencies are not verified for this model and firmware. Use PROJECT .TAR for the project alone or WHOLE DEVICE .ZIP for all visible projects and samples.');
    return withFileTransaction('backup snapshot',async fileOps=>{
      snapshotScope=scope;
      snapshotSoundsRoot=null;
      readingSnapshot=true;
      const plainTar=scope==='project';
      updateBackupProgress('PREPARING',{detail:plainTar?'LISTING PROJECTS · READ ONLY':'LISTING PROJECTS AND SOUNDS · READ ONLY',percent:0,current:'—'});
      const root=await fileOps.listDirectory(0,'/');
      assertBackupContinuing();
      const projectsRoot=root.find(item=>item.fileName==='/projects'&&item.fileType==='folder');
      const soundsRoot=root.find(item=>item.fileName==='/sounds'&&item.fileType==='folder');
      snapshotSoundsRoot=soundsRoot?.nodeId??null;
      if(!projectsRoot)throw new Error('EP-series /projects node is unavailable.');
      // A complete backup must distinguish an empty directory from a
      // directory that the fresh device inventory did not identify.
      if(scope==='device'){
        const soundsRootId=Number(soundsRoot?.nodeId);
        if(!Number.isInteger(soundsRootId)||soundsRootId<1||soundsRootId>0xffff)
          throw new Error('The /sounds library could not be verified. No whole-device backup was saved.');
      }
      const projectNodes=(await fileOps.listDirectory(projectsRoot.nodeId,'/projects'))
        .filter(item=>item.fileType==='folder'&&/^\/projects\/\d{2}$/.test(item.fileName))
        .sort((a,b)=>a.fileName.localeCompare(b.fileName));
      assertBackupContinuing();
      // A standalone TAR contains only the chosen project bytes, not a manifest
      // or sample payloads. Keep fresh project discovery and validation, but
      // do not make that download depend on unrelated device reads.
      const activeMeta=plainTar?null:await fileOps.getFileMetadata(projectsRoot.nodeId,'active');
      assertBackupContinuing();
      const activeFid=Number(activeMeta?.active)||null;
      const selected=projectNumber==null?null:safeProject(projectNumber);
      const nodes=scope==='device'
        ?projectNodes
        :projectNodes.filter(item=>item.fileName===`/projects/${selected}`);
      if(!nodes.length)throw new Error('Selected project is not available on the connected EP.');

      const soundNodes=!plainTar&&soundsRoot
        ?await fileOps.listDirectory(soundsRoot.nodeId,'/sounds')
        :[];
      assertBackupContinuing();
      const occupied=soundNodes.map(item=>Number(item.nodeId)).filter(id=>id>=1&&id<=999);
      const projects=[];
      const referenced=new Set();
      updateBackupProgress('READING PROJECTS',{
        projectDone:0,projectTotal:nodes.length,sampleDone:0,sampleTotal:0,
        current:'—',detail:'PROJECT COUNT IS BASED ON COMPLETED FILES',percent:0
      });
      for(let index=0;index<nodes.length;index++){
        assertBackupContinuing();
        const node=nodes[index];
        updateBackupProgress('READING PROJECTS',{
          current:'P'+node.fileName.slice(-2)+'.tar',
          detail:'READING FILE '+(index+1)+'/'+nodes.length+' · DEVICE FILE_GET'
        });
        const file=await fileOps.getFile(node.nodeId);
        assertBackupContinuing(); // Drain current FILE_GET, then stop before the next file.
        const number=node.fileName.slice(-2);
        const dependencies=profile.projectAuthoring
          ?preflightProjectSampleDependencies(file.data,occupied,{profile,strict:false})
          :{referencedSampleSlots:[],missingSampleSlots:[],allSamplesAvailable:null};
        if(scope==='project+samples')
          for(const slot of dependencies.referencedSampleSlots||[])referenced.add(slot);
        projects.push({
          project:number,data:file.data.slice(),
          active:Number(node.nodeId)===activeFid,
          dependencies
        });
        updateBackupProgress('READING PROJECTS',{
          projectDone:projects.length,percent:35*projects.length/nodes.length,
          detail:'PROJECT '+projects.length+'/'+nodes.length+' COMPLETE'
        });
      }

      assertBackupContinuing();
      const sampleNodes=scope==='device'
        ?soundNodes.filter(item=>Number(item.nodeId)>=1&&Number(item.nodeId)<=999)
        :scope==='project+samples'
          ?soundNodes.filter(item=>referenced.has(Number(item.nodeId)))
          :[];
      if(scope==='project+samples'){
        const present=new Set(sampleNodes.map(item=>Number(item.nodeId)));
        const missing=[...referenced].filter(slot=>!present.has(slot));
        if(missing.length)throw new Error('Referenced sample(s) are missing: '+missing.map(pad).join(', '));
      }
      const samples=[];
      updateBackupProgress('READING SAMPLES',{
        sampleDone:0,sampleTotal:sampleNodes.length,
        current:'—',percent:35,detail:sampleNodes.length
          ?'READING '+sampleNodes.length+' SAMPLE FILES'
          :'NO SAMPLE FILES REQUIRED'
      });
      for(let index=0;index<sampleNodes.length;index++){
        assertBackupContinuing();
        const node=sampleNodes[index];
        const slot=pad(node.nodeId);
        updateBackupProgress('READING SAMPLES',{
          current:slot+' · '+String(node.fileName||'').split('/').pop(),
          detail:'SAMPLE '+(index+1)+'/'+sampleNodes.length+' · READING FILE'
        });
        let lastDecile=-1;
        const file=await fileOps.getFile(node.nodeId,(done,total)=>{
          const decile=total>0?Math.floor(done*10/total):-1;
          if(decile===lastDecile)return;
          lastDecile=decile;
          updateBackupProgress('READING SAMPLES',{
            detail:'SAMPLE '+(index+1)+'/'+sampleNodes.length+
              ' · CURRENT FILE '+(total?Math.floor(done*100/total)+'%':'READING')
          });
        });
        assertBackupContinuing();
        updateBackupProgress('READING SAMPLES',{
          detail:'SAMPLE '+(index+1)+'/'+sampleNodes.length+' · READING METADATA'
        });
        const metadata=await fileOps.getFileMetadata(node.nodeId);
        assertBackupContinuing();
        samples.push({
          slot:Number(node.nodeId),
          name:String(metadata?.name||file.name||node.fileName||('sample-'+pad(node.nodeId))),
          data:file.data.slice(),
          metadata:metadata||{}
        });
        updateBackupProgress('READING SAMPLES',{
          sampleDone:samples.length,
          percent:35+60*samples.length/Math.max(1,sampleNodes.length),
          detail:'SAMPLE '+samples.length+'/'+sampleNodes.length+' COMPLETE'
        });
      }
      assertBackupContinuing();
      readingSnapshot=false; // All snapshot bytes are local; later device changes cannot mix them.
      return{
        info,profile,
        activeProject:projectNodes.find(node=>Number(node.nodeId)===activeFid)?.fileName?.slice(-2)||null,
        projects,samples
      };
    });
  };

  const runBackup=async(scope,format='speeduppercut')=>{
    // No project number is read before busy is established, including errors.
    if(busy)return;
    clearPreparedBackup();
    backupInProgress=true;
    cancelRequested=false;
    if(cancelBackupButton){
      cancelBackupButton.hidden=false;
      cancelBackupButton.disabled=false;
      cancelBackupButton.textContent='CANCEL BACKUP';
    }
    setBusy(true);
    backupProgress={phase:'PREPARING',projectDone:0,projectTotal:0,
      sampleDone:0,sampleTotal:0,current:'—',detail:'',percent:0};
    updateBackupProgress('PREPARING',{detail:'CHECKING CONNECTED DEVICE · READ ONLY'});
    try{
      const project=scope==='device'?null:safeProject(getSelectedProject());
      const sessionToken=captureBatchSession();
      const snapshot=await readBackupSnapshot(scope,project,format);
      assertBackupContinuing();
      if(scope==='project'){
        const record=snapshot.projects[0];
        updateBackupProgress('BUILDING ARCHIVE',{
          current:'P'+project+'.tar',detail:'PREPARING PROJECT TAR FOR SAVE',percent:97
        });
        const blob=new Blob([record.data],{type:'application/x-tar'});
        assertBackupContinuing();
        await handoffBackup({blob,name:'P'+project+'.tar',sessionToken,
          successStatus:'BACKUP P'+project+' FILE WRITTEN'});
      }else{
        updateBackupProgress('BUILDING ARCHIVE',{
          current:scope==='device'?'WHOLE DEVICE':'P'+project+' + SAMPLES',
          detail:'ASSEMBLING ZIP · ALL FILES READ',percent:97
        });
        const shouldCancel=()=>cancelRequested;
        let bundle;
        try{
          bundle=format==='official'
            ?await createOfficialEpPak({
              scope,device:snapshot.info,projects:snapshot.projects,samples:snapshot.samples,shouldCancel
            })
            :await createEpBackupBundle({
              scope,device:snapshot.info,activeProject:snapshot.activeProject,
              projects:snapshot.projects,samples:snapshot.samples,shouldCancel
            });
        }catch(error){
          if(error?.name==='AbortError')assertBackupContinuing();
          throw error;
        }
        assertBackupContinuing();
        const name=format==='official'
          ?(scope==='device'
            ?'KoTool_EP-133_device_'+dateStamp()+'.pak'
            :'KoTool_EP-133_P'+project+'_'+dateStamp()+'.ppak')
          :(scope==='device'
            ?'SpeedUpperCut_device_'+dateStamp()+'.zip'
            :'SpeedUpperCut_P'+project+'_samples_'+dateStamp()+'.zip');
        const successStatus=scope==='device'
          ?'DEVICE BACKUP FILE WRITTEN · '+snapshot.projects.length+' PROJECTS · '+snapshot.samples.length+' SAMPLES'
          :'BACKUP P'+project+' FILE WRITTEN · '+snapshot.samples.length+' SAMPLES';
        await handoffBackup({blob:bundle.blob,name,sessionToken,successStatus});
      }
    }catch(error){
      if(error instanceof BackupCancelledError){
        updateBackupProgress('CANCELLED',{
          current:'NO FILE SAVED',
          detail:'CANCELLED BY USER · NO PARTIAL ARCHIVE OR DOWNLOAD',
        },'cancelled');
        setStatus('BACKUP CANCELLED · NO FILE SAVED');
        return;
      }
      failBackup(error);
      throw error;
    }finally{
      readingSnapshot=false;
      snapshotChanged=false;
      backupInProgress=false;
      cancelRequested=false;
      if(cancelBackupButton)cancelBackupButton.hidden=true;
      hideGlobalProgress();
      setBusy(false);
    }
  };
  const backupProject=()=>runBackup('project');
  const backupBundle=scope=>runBackup(scope);
  const backupOfficialProject=()=>runBackup('project+samples','official');
  const backupOfficialDevice=()=>runBackup('device','official');

  const authoritativeBundlePlan=async(bundle,project,sessionToken)=>{
    assertBatchSession(sessionToken);
    const info=getConnectedDeviceInfo();
    if(!info)throw new Error('Connect an EP-series device first.');
    if(bundle.manifest.device?.sku&&String(bundle.manifest.device.sku)!==String(info.sku||'').toUpperCase())
      throw new Error('Backup SKU does not match the connected EP device.');
    const firmware=String(info.metadata?.os_version||info.metadata?.sw_version||'');
    const profile=getEpProjectProfile(info.sku,firmware);
    if(!profile.projectAuthoring)
      throw new Error('Project restore is not hardware-verified for the connected firmware.');
    const target=bundle.projects.find(item=>item.number===project);
    if(!target)throw new Error('Project P'+project+' is not present in the backup.');
    validateProjectArchive(target.data,{profile});
    const {referencedSampleSlots:referenced}=preflightProjectSampleDependencies(target.data,[],{profile});
    const declared=[...(target.dependencies?.referencedSampleSlots||[])].map(Number).sort((a,b)=>a-b);
    if(referenced.length!==declared.length||referenced.some((slot,index)=>slot!==declared[index]))
      throw new Error('Backup manifest does not match the project TAR sample dependencies.');
    return withFileTransaction('backup restore preflight',async fileOps=>{
      assertBatchSession(sessionToken);
      const root=await fileOps.listDirectory(0,'/');
      const soundsRoot=root.find(item=>item.fileName==='/sounds'&&item.fileType==='folder');
      if(!soundsRoot)throw new Error('EP-series /sounds node is unavailable.');
      const soundNodes=await fileOps.listDirectory(soundsRoot.nodeId,'/sounds');
      assertBatchSession(sessionToken);
      const nodeMap=new Map(soundNodes.map(item=>[Number(item.nodeId),item]));
      const authoritative=new Map();
      for(const slot of referenced){
        assertBatchSession(sessionToken);
        const node=nodeMap.get(Number(slot));
        if(!node)continue;
        const metadata=await fileOps.getFileMetadata(Number(slot));
        assertBatchSession(sessionToken);
        authoritative.set(Number(slot),{
          file:{name:node.fileName,size:Number(node.fileSize)||0},
          meta:metadata||{},
          verification:{file:'verified',metadata:'verified'}
        });
      }
      assertBatchSession(sessionToken);
      return buildBundleProjectRestorePlan(bundle,project,{
        getSampleSlot:slot=>authoritative.get(Number(slot))||null
      });
    });
  };

  const renderRestorePlan=plan=>{
    if(!restoreSummary)return;
    if(!plan){
      restoreSummary.innerHTML='<div class="ep-backup-empty">SELECT A .TAR OR SPEEDUPPERCUT BACKUP .ZIP</div>';
      setBaseDisabled(restoreButton,true);
      return;
    }
    if(plan.kind==='tar'){
      const missing=plan.preflight.missingSampleSlots||[];
      restoreSummary.innerHTML=[
        '<div class="ep-backup-plan-head"><strong>P',escapeHtml(plan.project),'</strong><span>PROJECT TAR</span></div>',
        '<div class="ep-backup-plan-row"><span>DEPENDENCIES</span><b>',
        missing.length?missing.length+' MISSING':'ALL AVAILABLE','</b></div>',
        missing.length?'<div class="ep-backup-warning">MISSING: '+missing.map(pad).join(', ')+'</div>':'',
        '<div class="ep-backup-note">RESTORE WRITES PROJECT ONLY. TARGET PROJECT MUST BE INACTIVE.</div>'
      ].join('');
      setBaseDisabled(restoreButton,missing.length>0);
      return;
    }
    const p=plan.plan;
    const rows=p.dependencies.map(item=>
      '<div class="ep-backup-dependency '+item.status+'"><span>'+pad(item.slot)+'</span><b>'+
      item.status.toUpperCase().replace('-',' ')+'</b></div>'
    ).join('');
    restoreSummary.innerHTML=[
      '<div class="ep-backup-plan-head"><strong>P',escapeHtml(plan.project),'</strong><span>',
      escapeHtml(plan.bundle.manifest.scope.toUpperCase()),'</span></div>',
      '<div class="ep-backup-plan-row"><span>RESTORE SAMPLES</span><b>',p.restore.length,'</b></div>',
      '<div class="ep-backup-plan-row"><span>ALREADY MATCH</span><b>',
      p.dependencies.filter(item=>item.status==='already-matches').length,'</b></div>',
      '<div class="ep-backup-plan-row"><span>CONFLICTS</span><b>',p.conflicts.length,'</b></div>',
      '<div class="ep-backup-plan-row"><span>MISSING FROM BACKUP</span><b>',p.missing.length,'</b></div>',
      '<div class="ep-backup-dependencies">',rows,'</div>',
      p.canRestore
        ?'<div class="ep-backup-note">SAFE RESTORE: ONLY EMPTY SAMPLE SLOTS ARE FILLED. OCCUPIED MISMATCHES ARE NEVER OVERWRITTEN.</div>'
        :'<div class="ep-backup-warning">RESTORE BLOCKED UNTIL CONFLICTS / MISSING DEPENDENCIES ARE RESOLVED.</div>'
    ].join('');
    setBaseDisabled(restoreButton,!p.canRestore);
  };

  const prepareTarRestore=async(file,sessionToken)=>{
    assertBatchSession(sessionToken);
    const match=String(file?.name||'').match(/P(\d{2})\.tar$/i);
    if(!match)throw new Error('Project TAR name must end with P00.tar .. P99.tar.');
    const project=match[1];
    const size=file.size;
    if(!Number.isSafeInteger(size)||size<1024||size>PROJECT_TAR_LIMIT||size%512!==0)
      throw new Error('Project TAR has an invalid size. Choose a 512-byte-aligned archive from 1,024 bytes to 128 MiB.');
    const data=new Uint8Array(await file.arrayBuffer());
    if(data.byteLength!==size)throw new Error('Project TAR size changed during read.');
    assertBatchSession(sessionToken);
    const info=getConnectedDeviceInfo();
    if(!info)throw new Error('Connect an EP-series device first.');
    const firmware=String(info.metadata?.os_version||info.metadata?.sw_version||'');
    const profile=getEpProjectProfile(info.sku,firmware);
    if(!profile.projectAuthoring)
      throw new Error('Project restore is not hardware-verified for the connected firmware.');
    const preflight=await withFileTransaction('project restore preflight',async fileOps=>{
      assertBatchSession(sessionToken);
      const root=await fileOps.listDirectory(0,'/');
      const sounds=root.find(item=>item.fileName==='/sounds'&&item.fileType==='folder');
      const occupied=sounds
        ?(await fileOps.listDirectory(sounds.nodeId,'/sounds')).map(item=>Number(item.nodeId)).filter(id=>id>=1&&id<=999)
        :[];
      assertBatchSession(sessionToken);
      return preflightProjectSampleDependencies(data,occupied,{profile,strict:false});
    });
    assertBatchSession(sessionToken);
    return{kind:'tar',file,project,data,preflight,sessionToken};
  };

  const invalidateRestorePreflight=()=>{
    const hadPlan=!!restorePlan;
    ++restoreSelectionRequest;
    restoreConfirmation?.abort();
    restoreSource=null;restorePlan=null;
    if(restoreInput)restoreInput.value='';
    restoreProjectSelect.innerHTML='';
    restoreProjectSelect.hidden=true;
    renderRestorePlan(null);
    if(hadPlan&&!busy&&backupProgress.detail==='RESTORE PLAN READY · NO DEVICE WRITES')
      updateBackupProgress('RESTORE PLAN EXPIRED',{
        detail:'DEVICE CONNECTION CHANGED · SELECT THE RESTORE FILE AGAIN',percent:0
      },'cancelled');
  };

  const onRestoreFile=async file=>{
    restoreSource=null;restorePlan=null;
    restoreProjectSelect.innerHTML='';
    restoreProjectSelect.hidden=true;
    renderRestorePlan(null);
    if(!file)return;
    const request=++restoreSelectionRequest;
    const sessionToken=captureBatchSession();
    const isCurrent=()=>request===restoreSelectionRequest;
    setBusy(true);setDialogProgress('READING BACKUP',15);
    try{
      if(/\.tar$/i.test(file.name)){
        const plan=await prepareTarRestore(file,sessionToken);
        if(!isCurrent())return;
        assertBatchSession(sessionToken);
        restorePlan=restoreSource=plan;
        renderRestorePlan(restorePlan);
      }else if(/\.zip$/i.test(file.name)){
        const bundle=await readEpBackupBundleFile(file);
        if(!isCurrent())return;
        assertBatchSession(sessionToken);
        restoreSource={kind:'bundle',bundle,file,sessionToken};
        for(const project of bundle.projects){
          const option=document.createElement('option');
          option.value=project.number;option.textContent='P'+project.number+(project.active?' · ACTIVE IN BACKUP':'');
          restoreProjectSelect.append(option);
        }
        if(!bundle.projects.length)throw new Error('Backup contains no projects.');
        restoreProjectSelect.hidden=bundle.projects.length<=1;
        const selected=bundle.manifest.activeProject&&bundle.projects.some(p=>p.number===bundle.manifest.activeProject)
          ?bundle.manifest.activeProject
          :bundle.projects[0].number;
        restoreProjectSelect.value=selected;
        const plan=await authoritativeBundlePlan(bundle,selected,sessionToken);
        if(!isCurrent())return;
        assertBatchSession(sessionToken);
        restorePlan={kind:'bundle',bundle,project:selected,plan,sessionToken};
        renderRestorePlan(restorePlan);
      }else throw new Error('Choose a project .tar or SpeedUpperCut .zip backup.');
      updateBackupProgress('RESULT',{detail:'RESTORE PLAN READY · NO DEVICE WRITES'},'done');
    }catch(error){
      if(isCurrent())throw error;
    }finally{
      if(isCurrent())hideGlobalProgress();
      setBusy(false);
    }
  };

  const onOfficialPakPreview=async file=>{
    if(busy||!file)return;
    // Archive previews are never accepted as restoreSource/restorePlan.
    restoreSource=null;restorePlan=null;
    if(restoreInput)restoreInput.value='';
    if(restoreProjectSelect){restoreProjectSelect.innerHTML='';restoreProjectSelect.hidden=true;}
    renderRestorePlan(null);
    if(pakPreviewSummary){
      pakPreviewSummary.textContent='VALIDATING ZIP / WAV / TAR · READ ONLY';
      pakPreviewSummary.setAttribute('aria-busy','true');
    }
    setBusy(true);
    try{
      if(!/\.pp?ak$/i.test(String(file.name||'')))
        throw new Error('Select a .pak or .ppak archive.');
      if(file.size>128*1024*1024)
        throw new Error('PAK exceeds the 128 MiB read-only preview limit.');
      const raw=new Uint8Array(await file.arrayBuffer());
      const archive=await inspectOfficialPak(raw);
      const info=getConnectedDeviceInfo();
      if(!info)throw new Error('Connect and sync a supported EP to compare archive contents.');
      // A preview assessment contains only scalar inventory descriptions.
      // Never pass it into legacy ZIP/TAR restorePlan or any FILE write path.
      const plan=buildOfficialPakPreviewPlan(archive,{
        device:info,getSlot:slot=>sampleStore?.getSlot?.(slot)||null
      });
      // Recheck all WAV PCM and project TAR fingerprints independently.
      // Do not persist staging payloads or expose FILE writes from staging.
      const staged=stageOfficialPakRestoreReadOnly(
        archive,await readOfficialPakZip(raw),{device:info}
      );
      if(staged.canRestore!==false||staged.writeAuthorized!==false||
        staged.requiresHardwareReadback!==true)
        throw new Error('Official PAK staging unexpectedly enabled restore');
      const stageSummary=staged.summary;
      const stageBlockers=staged.blockers.slice();
      const missing=plan.projects.flatMap(project=>
        project.missingInArchive.map(slot=>'P'+project.number+' → '+pad(slot)));
      const slotLabel={
        'occupied-unverified':'OCCUPIED IN UI · UNVERIFIED CONFLICT',
        'ui-empty-unverified':'EMPTY IN UI · UNVERIFIED',
        unknown:'UNKNOWN · UNVERIFIED'
      };
      const rows=[
        '<div class="ep-pak-report">',
        '<div class="ep-pak-row"><strong>FORMAT</strong><span>',archive.format.toUpperCase(),'</span></div>',
        '<div class="ep-pak-row"><strong>ARCHIVE SKU</strong><span>',escapeHtml(plan.source.sku),' / ',escapeHtml(plan.source.baseSku),'</span></div>',
        '<div class="ep-pak-row"><strong>FIRMWARE</strong><span>',escapeHtml(plan.source.firmware||'?'),'</span></div>',
        '<div class="ep-pak-row"><strong>CONNECTED DEVICE</strong><span>',
        plan.identity==='match'?'IDENTITY MATCH · NOT WRITE PERMISSION':
          plan.identity==='mismatch'?'MISMATCH · RESTORE BLOCKED':'IDENTITY UNVERIFIED','</span></div>',
        '<div class="ep-pak-row"><strong>PROJECTS</strong><span>',plan.projects.length,'</span></div>',
        '<div class="ep-pak-row"><strong>SAMPLES</strong><span>',plan.slots.length,'</span></div>',
        '<div class="ep-pak-row"><strong>CANDIDATE EMPTY SLOTS (UI)</strong><span>',plan.summary.candidateEmpty,'</span></div>',
        '<div class="ep-pak-row"><strong>OCCUPIED / POTENTIAL CONFLICTS</strong><span>',plan.summary.occupied,'</span></div>',
        '<div class="ep-pak-row"><strong>UNKNOWN SLOT STATES</strong><span>',plan.summary.unknown,'</span></div>',
        '<div class="ep-pak-row"><strong>MISSING REFERENCES IN ARCHIVE</strong><span>',plan.summary.missingReferences,'</span></div>',
        '<div class="ep-pak-row"><strong>ARCHIVED PCM BYTES (NOT FREE-SPACE CHECK)</strong><span>',
          plan.summary.requiredPcmBytes,'</span></div>',
        '<strong>OFFLINE RESTORE STAGING · INTEGRITY VERIFIED, RESTORE BLOCKED</strong>',
        '<div class="ep-pak-row"><strong>PCM/TAR RECHECK</strong><span>',
          stageSummary.sampleCount,' SAMPLES · ',stageSummary.projectCount,
          ' PROJECTS · ',stageSummary.totalPcmBytes,' PCM BYTES</span></div>',
        '<div class="ep-pak-row"><strong>STAGING PERMISSIONS</strong><span>',
          'CAN RESTORE: NO · WRITE AUTHORIZED: NO · DEVICE READBACK REQUIRED</span></div>',
        ...stageBlockers.map(w=>'<div class="ep-pak-warning">STAGING BLOCKER: '+
          escapeHtml(w)+'</div>'),
        '<strong>PROJECTS / PAD DEPENDENCIES / TARGET STATUS</strong>',
        '<div class="ep-pak-inventory">',
        plan.projects.map(p=>
          '<div>P'+escapeHtml(p.number)+' · '+p.size+' B · '+p.padAssignments+
          ' PAD ASSIGNMENTS · '+p.missingInArchive.length+
          ' MISSING IN ARCHIVE · PROJECT TARGET UNVERIFIED · '+escapeHtml(p.reason)+'</div>'
        ).join(''),
        '</div><strong>ARCHIVED SAMPLES · SLOT / NAME / DEVICE VIEW</strong>',
        '<div class="ep-pak-inventory">',
        plan.slots.map(sample=>
          '<div>'+pad(sample.slot)+' · '+escapeHtml(sample.name)+' · '+
          sample.sampleFrames+' FRAMES · '+escapeHtml(slotLabel[sample.state]||slotLabel.unknown)+
          ' · '+escapeHtml(sample.reason)+'</div>'
        ).join(''),
        '</div>',
        missing.length?'<div class="ep-pak-warning">REFERENCES MISSING IN ARCHIVE (NOT VERIFIED ON DEVICE): '+
          escapeHtml(missing.join(', '))+'</div>':'',
        ...plan.warnings.map(w=>'<div class="ep-pak-warning">'+escapeHtml(w)+'</div>'),
        '<div class="ep-pak-disabled">READ-ONLY PREVIEW · RESTORE FROM .PAK/.PPAK IS DISABLED. '+
        'NO MIDI WRITES. ANY FUTURE RESTORE NEEDS A SEPARATE VERIFIED PREFLIGHT AND OWNER APPROVAL.</div>',
        '</div>'
      ];
      if(pakPreviewSummary)pakPreviewSummary.innerHTML=rows.join('');
      updateBackupProgress('RESULT',{
        detail:'OFFICIAL ARCHIVE INSPECTED · READ ONLY · NO DEVICE WRITES',percent:100
      },'done');
    }catch(error){
      if(pakPreviewSummary)pakPreviewSummary.innerHTML=
        '<div class="ep-pak-error">PREVIEW REJECTED: '+escapeHtml(error.message||error)+
        '</div><div>NO DEVICE WRITE PERFORMED.</div>';
      updateBackupProgress('RESULT',{detail:String(error?.message||error)},'failed');
    }finally{
      if(pakPreviewSummary)pakPreviewSummary.setAttribute('aria-busy','false');
      setBusy(false);
    }
  };

  const restoreSamples=async(plan,sessionToken,approvedPlan)=>{
    assertBatchSession(sessionToken);
    if(!plan.restore.length)return[];
    const profile=getActiveDeviceProfile();
    if(!profile?.sampleTransfers)throw new Error('Sample restore is not hardware-verified for this device firmware.');
    const possibleSlots=new Set();
    try{
      const operation=async fileOps=>{
        assertBatchSession(sessionToken);
        const root=await fileOps.listDirectory(0,'/');
        const sounds=root.find(item=>item.fileName==='/sounds'&&item.fileType==='folder');
        if(!sounds)throw new Error('EP-series /sounds node is unavailable.');
        const current=await fileOps.listDirectory(sounds.nodeId,'/sounds');
        const occupied=new Set(current.map(item=>Number(item.nodeId)));
        assertBatchSession(sessionToken);
        for(const item of plan.restore)if(occupied.has(item.slot))
          throw new Error('Restore target sample slot changed: '+pad(item.slot)+'. Re-run preflight.');
        for(let index=0;index<plan.restore.length;index++){
          assertBatchSession(sessionToken);
          const item=plan.restore[index],sample=item.backupSample;
          setDialogProgress('RESTORE SAMPLE '+pad(item.slot),((index+.1)/plan.restore.length)*70);
          const metadata=prepareSampleTransferMetadata(sample.metadata||{},{
            allowedPlayModes:profile.playModes,
            allowedBarValues:profile.sampleBars?.writeValues
          });
          // PUT may complete even when its reply is lost. Slot IDs are not proof of ownership.
          possibleSlots.add(item.slot);
          const fileId=await fileOps.uploadSampleToSlot({
            data:sample.data,
            filename:sample.name||('sample-'+pad(item.slot)),
            filenameIsPrepared:true,
            metadataNameIsPrepared:true,
            parentId:sounds.nodeId,
            destinationId:item.slot,
            metadata,
            allowedPlayModes:profile.playModes,
            allowAdvancedMetadata:profile.advancedSampleMetadataWrites,
            allowedBarValues:profile.sampleBars?.writeValues,
            barWriteMode:profile.sampleBars?.authoring?'verified':'omit',
            onCreated:id=>{
              const reported=Number(id);
              if(Number.isInteger(reported)&&reported>0)possibleSlots.add(reported);
            }
          });
          assertBatchSession(sessionToken);
          if(Number(fileId)!==item.slot)throw new Error('Sample restore wrote an unexpected slot.');
          const readback=await fileOps.getFile(item.slot);
          if(crc32Hex(readback.data)!==String(sample.crc32))
            throw new Error('Sample restore readback checksum mismatch for '+pad(item.slot)+'.');
          const metadataReadback=await fileOps.getFileMetadata(item.slot);
          assertBatchSession(sessionToken);
          for(const key of ['channels','samplerate','format']){
            if(sample.metadata?.[key]!=null&&String(metadataReadback?.[key])!==String(sample.metadata[key]))
              throw new Error('Sample restore metadata mismatch for '+pad(item.slot)+' '+key+'.');
          }
        }
      };
      // Attach only the originating Restore approval; the general FILE transaction API stays unchanged.
      Object.defineProperty(operation,'assertRestoreSession',{value:()=>assertBatchSession(sessionToken)});
      await withFileTransaction(BACKUP_SAMPLE_RESTORE_LABEL,operation,{strict:true});
      return [...possibleSlots];
    }catch(error){
      if(!possibleSlots.size)throw error;
      // Preserve current occupants, even on the same EP. Do not retry or clean up by slot number.
      const slots=[...possibleSlots].map(pad).join(', ');
      const reason='Sample restore interrupted. Check slot(s) '+slots+' on the original EP; no automatic deletion or retry.';
      if(restorePlan===approvedPlan)invalidateRestorePreflight();
      throw new Error(String(error?.message||error)+' '+reason,{cause:error});
    }
  };

  const executeRestore=async()=>{
    if(!restorePlan||restoreButton.disabled||restoreConfirmation)return;
    const approvedPlan=restorePlan;
    const sessionToken=approvedPlan.sessionToken;
    const project=approvedPlan.project;
    // Don't present an obsolete plan as the current device's confirmation.
    assertBatchSession(sessionToken);
    const approval=new AbortController();
    restoreConfirmation=approval;
    let ok;
    try{
      ok=await confirmAction(
        'Restore P'+project+'? Project writes are checkpointed. Sample restore only fills empty slots and never overwrites conflicts.',
        {signal:approval.signal}
      );
    }finally{
      if(restoreConfirmation===approval)restoreConfirmation=null;
    }
    if(!ok||approval.signal.aborted)return;
    assertBatchSession(sessionToken);
    if(restorePlan!==approvedPlan)throw new Error('Restore plan changed during confirmation.');
    setBusy(true);setDialogProgress('RESTORE PRECHECK',5);
    try{
      if(approvedPlan.kind==='bundle'){
        const latest=await authoritativeBundlePlan(approvedPlan.bundle,project,sessionToken);
        if(!latest.canRestore)throw new Error('Restore preflight changed. Resolve conflicts and retry.');
        const file=makeProjectFile(project,latest.project.data);
        const assertSession=()=>assertBatchSession(sessionToken);
        const preview=latest.restore.length?await uploadProjectArchive.preview(file,{
          requireInactive:true,plannedSampleSlots:latest.restore.map(item=>item.slot),assertSession
        }):null;
        assertSession();
        const addedSamples=await restoreSamples(latest,sessionToken,approvedPlan);
        try{
          assertSession();
          setDialogProgress('RESTORE PROJECT P'+project,78);
          await uploadProjectArchive(file,{
            requireInactive:true,performReload:false,assertSession,
            expectedOriginalCrc32:preview?.original.crc32,
            expectedCandidateCrc32:preview?.candidate.crc32
          });
        }catch(error){
          if(addedSamples.length)
            throw new Error(String(error?.message||error)+' Restored samples were retained for recovery.',{cause:error});
          throw error;
        }
      }else{
        setDialogProgress('RESTORE PROJECT P'+project,40);
        assertBatchSession(sessionToken);
        await uploadProjectArchive(approvedPlan.file,{
          requireInactive:true,performReload:false,
          assertSession:()=>assertBatchSession(sessionToken)
        });
      }
      assertBatchSession(sessionToken);
      setDialogProgress('VERIFYING RESTORE',96);
      const libraryRefreshed=await readDevice();
      assertBatchSession(sessionToken);
      // Projects presents sample availability from the synchronized library.
      // Don't repaint it using the now-unverified inventory after a failed sync.
      const projectsRefreshed=libraryRefreshed===false?false:await refreshProjects();
      assertBatchSession(sessionToken);
      const missingViews=[];
      if(libraryRefreshed===false)missingViews.push('SAMPLE LIBRARY');
      if(projectsRefreshed===false)missingViews.push('PROJECTS');
      const incomplete=missingViews.length>0;
      const status='RESTORE P'+project+(incomplete?' WRITTEN · REFRESH INCOMPLETE':' VERIFIED');
      setStatus(status);
      updateBackupProgress(incomplete?'VIEW REFRESH INCOMPLETE':'RESULT',{
        detail:status+(incomplete?' · '+missingViews.join(' AND ')+' NOT REFRESHED · REFRESH THE VIEW; NO NEED TO RESTORE AGAIN':''),
        percent:100
      },'done');
      await refreshRecovery();
    }finally{hideGlobalProgress();setBusy(false);}
  };

  const renderRecovery=records=>{
    if(!recoveryList)return;
    if(!records.length){
      recoveryList.innerHTML='<div class="ep-backup-empty">NO RECOVERY CHECKPOINTS</div>';
      resetRecoveryDownloadView();
      selectedRecoveryId=null;
      renderRecoveryDetail(null);
      return;
    }
    if(!records.some(item=>item.id===selectedRecoveryId)){
      resetRecoveryDownloadView();
      selectedRecoveryId=records[0].id;
    }
    recoveryList.innerHTML=records.map(record=>
      '<button type="button" class="ep-recovery-row'+(record.id===selectedRecoveryId?' selected':'')+
      '" data-recovery-id="'+escapeHtml(record.id)+'">'+
      '<span>P'+escapeHtml(record.project?.number||'??')+'</span>'+
      '<b>'+escapeHtml(projectRecoveryDisplayStatus(record))+'</b>'+
      '<small>'+escapeHtml(String(record.updatedAt||record.createdAt||'').replace('T',' ').slice(0,19))+'</small></button>'
    ).join('');
    recoveryList.querySelectorAll('[data-recovery-id]').forEach(button=>{
      button.onclick=async()=>{
        if(selectedRecoveryId!==button.dataset.recoveryId)resetRecoveryDownloadView();
        selectedRecoveryId=button.dataset.recoveryId;
        await refreshRecovery();
      };
    });
  };

  const renderRecoveryDetail=record=>{
    if(!recoveryDetail)return;
    if(!record){
      recoveryDetail.innerHTML='<div class="ep-backup-empty">SELECT A CHECKPOINT</div>';
      setBaseDisabled(recoveryRestoreButton,true);setBaseDisabled(recoveryDownloadButton,true);setBaseDisabled(recoveryDeleteButton,true);
      return;
    }
    const journal=Array.isArray(record.journal)?record.journal:[];
    const binding=classifyRecoveryDevice(record.device,getConnectedDeviceInfo());
    recoveryDetail.innerHTML=[
      '<div class="ep-recovery-head"><strong>P',escapeHtml(record.project?.number||'??'),'</strong><b>',
      escapeHtml(projectRecoveryDisplayStatus(record)),'</b></div>',
      '<div class="ep-backup-plan-row"><span>TRANSACTION</span><b>',escapeHtml(String(record.transactionStatus||'pending').toUpperCase()),'</b></div>',
      '<div class="ep-backup-plan-row"><span>CURRENT PHASE</span><b>',escapeHtml(record.currentPhase||'—'),'</b></div>',
      '<div class="ep-backup-plan-row"><span>FAILURE PHASE</span><b>',escapeHtml(record.failurePhase||'—'),'</b></div>',
      '<div class="ep-backup-plan-row"><span>ORIGINAL CRC32</span><b>',escapeHtml(record.original?.crc32||'—'),'</b></div>',
      binding==='matched'?'':'<div class="ep-backup-empty">LOCAL CHECKPOINT · DEVICE IDENTITY NOT PROVEN FOR RESTORE. ORIGINAL TAR CAN STILL BE DOWNLOADED.</div>',
      unresolvedProject(record)&&(disputedProjectStatus(record)||binding!=='matched')
        ?'<div class="ep-backup-empty">RECOVERY REQUIRED · '+
          (disputedProjectStatus(record)?'STORED STATUS DOES NOT PROVE COMPLETION. ':'')+
          'KEEP THE CHECKPOINT AND REQUEST MANUAL RECOVERY REVIEW. DO NOT RETRY WRITES.</div>':'',
      '<div class="ep-recovery-journal">',
      journal.map(event=>'<div><span>'+event.sequence+'</span><b>'+escapeHtml(event.phase)+'</b><em>'+escapeHtml(event.status)+'</em></div>').join('')||
        '<div class="ep-backup-empty">NO JOURNAL EVENTS</div>',
      '</div>'
    ].join('');
    const deletable=isDeletableProjectRecovery(record);
    setBaseDisabled(recoveryRestoreButton,!projectCheckpointRestorable(record,binding));
    setBaseDisabled(recoveryDownloadButton,!record.original?.data);
    setBaseDisabled(recoveryDeleteButton,!deletable);
  };

  const refreshRecovery=async()=>{
    const records=await listProjectRecoveryCheckpoints();
    renderRecovery(records);
    const selected=records.find(item=>item.id===selectedRecoveryId)||null;
    renderRecoveryDetail(selected);
  };

  const restoreRecovery=async()=>{
    const checkpointId=selectedRecoveryId;
    if(!checkpointId)return;
    const sessionToken=captureBatchSession();
    const assertSession=()=>assertBatchSession(sessionToken);
    const assertIntent=()=>{
      assertSession();
      if(selectedRecoveryId!==checkpointId)throw new Error('Recovery checkpoint changed during confirmation.');
    };
    const record=await getProjectRecoveryCheckpoint(checkpointId);
    assertIntent();
    if(!projectCheckpointRestorable(record,classifyRecoveryDevice(record?.device,getConnectedDeviceInfo())))return;
    const ok=await confirmAction(
      'Restore original P'+record.project?.number+' from this recovery checkpoint? A new recovery checkpoint will be created before writing.'
    );
    if(!ok)return;
    assertIntent();
    setBusy(true);setDialogProgress('RECOVERY RESTORE',15);
    try{
      await restoreProjectRecoveryCheckpoint(checkpointId,{
        requireInactive:true,performReload:false,assertSession
      });
      assertSession();
      await readDevice();
      assertSession();
      await refreshProjects();
      assertSession();
      await refreshRecovery();
      assertSession();
      setStatus('RECOVERY P'+record.project?.number+' VERIFIED');
    }finally{hideGlobalProgress();setBusy(false);}
  };
  const downloadRecovery=async()=>{
    const id=selectedRecoveryId,view=recoveryDownloadView;
    if(!id||recoveryDownloadPending)return;
    const isCurrent=()=>view===recoveryDownloadView&&selectedRecoveryId===id&&
      !dialog.hidden&&dialog.dataset.mode==='recovery';
    const initialProgress=backupProgress;
    let pendingProgress=null;
    recoveryDownloadPending=true;
    try{
      const record=await getProjectRecoveryCheckpoint(id);
      if(!isCurrent()||backupProgress!==initialProgress)return;
      if(!record?.original?.data)throw new Error('Recovery original is no longer available.');
      const data=bytes(record.original.data);
      if(crc32Hex(data)!==String(record.original.crc32||''))throw new Error('Recovery original checksum mismatch.');
      const storedName=String(record.original.name||'');
      const projectName='P'+String(record.project?.number||'').padStart(2,'0')+'.tar';
      const name=/P\d{2}\.tar$/i.test(storedName)?storedName:projectName;
      updateBackupProgress('RECOVERY DOWNLOAD',{
        current:name,detail:'REQUESTING FILE SAVE',percent:99,
        projectDone:0,projectTotal:0,sampleDone:0,sampleTotal:0
      });
      pendingProgress=recoveryDownloadProgress=backupProgress;
      const outcome=await saveBlob(new Blob([data],{type:'application/x-tar'}),name);
      if(isCurrent()&&backupProgress===pendingProgress){
        finishBackup(outcome);
        recoveryDownloadProgress=backupProgress;
      }
    }catch(error){
      if(isCurrent()&&backupProgress===(pendingProgress??initialProgress)){
        reportDialogError('RECOVERY DOWNLOAD FAILED.',error);
        recoveryDownloadProgress=backupProgress;
      }
    }finally{recoveryDownloadPending=false;}
  };
  const deleteRecovery=async()=>{
    const checkpointId=selectedRecoveryId;
    if(!checkpointId)return;
    const assertIntent=()=>{
      if(selectedRecoveryId!==checkpointId)throw new Error('Recovery checkpoint changed during confirmation.');
    };
    const assertDeletable=record=>{
      if(!isDeletableProjectRecovery(record))throw new Error('Unresolved recovery checkpoints cannot be deleted.');
    };
    const record=await getProjectRecoveryCheckpoint(checkpointId);
    assertIntent();
    if(!record)return;
    assertDeletable(record);
    if(!await confirmAction('Delete this completed recovery checkpoint?'))return;
    assertIntent();
    try{
      const removed=await deleteProjectRecoveryCheckpoint(checkpointId);
      if(removed&&selectedRecoveryId===checkpointId)selectedRecoveryId=null;
    }finally{
      await refreshRecovery();
    }
  };

  openButton?.addEventListener('click',()=>{void open('backup');});
  recoveryButton?.addEventListener('click',()=>{void open('recovery').catch(error=>reportError('COULD NOT READ RECOVERY CHECKPOINTS.',error));});
  closeButton?.addEventListener('click',close);
  cancelBackupButton?.addEventListener('click',requestBackupCancellation);
  savePreparedButton?.addEventListener('click',()=>savePreparedBackup().catch(error=>reportDialogError('BACKUP SAVE FAILED.',error)));
  discardPreparedButton?.addEventListener('click',discardPreparedBackup);
  backupProjectButton?.addEventListener('click',()=>backupProject().catch(error=>reportDialogError('PROJECT BACKUP FAILED.',error)));
  backupProjectSamplesButton?.addEventListener('click',()=>backupBundle('project+samples').catch(error=>reportDialogError('PROJECT + SAMPLES BACKUP FAILED.',error)));
  backupDeviceButton?.addEventListener('click',()=>backupBundle('device').catch(error=>reportDialogError('DEVICE BACKUP FAILED.',error)));
  officialProjectButton?.addEventListener('click',()=>backupOfficialProject().catch(error=>reportDialogError('OFFICIAL PROJECT PPAK EXPORT FAILED.',error)));
  officialDeviceButton?.addEventListener('click',()=>backupOfficialDevice().catch(error=>reportDialogError('OFFICIAL DEVICE PAK EXPORT FAILED.',error)));
  restoreInput?.addEventListener('change',()=>onRestoreFile(restoreInput.files?.[0]||null).catch(error=>reportDialogError('RESTORE PREFLIGHT FAILED.',error)));
  pakPreviewInput?.addEventListener('change',()=>onOfficialPakPreview(pakPreviewInput.files?.[0]||null));
  restoreProjectSelect?.addEventListener('change',async()=>{
    const source=restoreSource;
    if(source?.kind!=='bundle')return;
    const project=restoreProjectSelect.value;
    const request=++restoreSelectionRequest;
    const isCurrent=()=>restoreSource===source&&restoreSelectionRequest===request;
    restorePlan=null;
    renderRestorePlan(null);
    try{
      const plan=await authoritativeBundlePlan(source.bundle,project,source.sessionToken);
      if(!isCurrent())return;
      restorePlan={kind:'bundle',bundle:source.bundle,project,plan,sessionToken:source.sessionToken};
      renderRestorePlan(restorePlan);
      updateBackupProgress('RESULT',{detail:'RESTORE PLAN READY · NO DEVICE WRITES'},'done');
    }catch(error){if(isCurrent())reportDialogError('RESTORE PREFLIGHT FAILED.',error);}
  });
  restoreButton?.addEventListener('click',()=>executeRestore().catch(error=>reportDialogError('RESTORE FAILED.',error)));
  recoveryRestoreButton?.addEventListener('click',()=>restoreRecovery().catch(error=>reportDialogError('RECOVERY RESTORE FAILED.',error)));
  recoveryDownloadButton?.addEventListener('click',()=>{void downloadRecovery();});
  recoveryDeleteButton?.addEventListener('click',()=>deleteRecovery().catch(error=>reportDialogError('RECOVERY DELETE FAILED.',error)));

  renderRestorePlan(null);
  renderRecoveryDetail(null);
  return Object.freeze({
    open,close,observeFileEvent,discardPreparedBackup,invalidateRestorePreflight,refreshRecovery,onRestoreFile,executeRestore,
    getState:()=>Object.freeze({
      busy,
      restoreKind:restorePlan?.kind||null,
      restoreProject:restorePlan?.project||null,
      selectedRecoveryId
    })
  });
}
