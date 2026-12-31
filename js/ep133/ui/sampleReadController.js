import{createEp133Wav}from '../audio.js?v=20261001-1';

import{
  TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,
  TE_SYSEX_FILE_EVENT_FILE_DELETED,TE_SYSEX_FILE_EVENT_FILE_MOVED,TE_SYSEX_FILE_EVENT_METADATA_UPDATED
}from '../constants.js?v=20261001-1';
import{sampleExportBaseName}from './sampleExportName.js';

export function sampleDownloadName(slot,result,metadata=slot?.meta){
  const label=metadata?.name;
  return sampleExportBaseName(label||slot?.file?.name||result?.name,{transportFilename:!label})+'.wav';
}

// Device metadata is JSON. Reordered keys in an otherwise identical refresh
// are not a different sample. Missing keys are distinct from keys set to zero.
function sameMetadata(a,b){
  if(a===b)return true;
  if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&sameMetadata(a[k],b[k]));
}

export function createSampleReadController({
  sampleStore,getMemory,isConnected,
  getDeviceSessionToken=()=>isConnected()?true:null,
  hasPendingIdentity=()=>false,captureObservedIdentity=()=>()=>true,
  startPlayback,stopPlayback,
  withFileTransaction,getFile,getFileMetadata,onFileEvent,
  captureBatchSession,assertBatchSession,
  setGlobalProgress,hideGlobalProgress,
  reportError,
  createWav=createEp133Wav,
  windowRef=globalThis.window,
  documentRef=globalThis.document,
  urlApi=globalThis.URL,
  consoleRef=globalThis.console,
  setTimeoutFn=(callback,delay)=>setTimeout(callback,delay),
  clearTimeoutFn=timer=>clearTimeout(timer),
  previewDurationMs=1050
}={}){
  let playingNodeId=null;
  let previewTimer=null;
  const runReadTransaction=operation=>typeof withFileTransaction==='function'
    ?withFileTransaction('sample download read',operation)
    :operation({getFile,getFileMetadata});
  const canonicalSlot=slot=>{
    const id=Number(slot?.id||slot?.nodeId);
    return Number.isInteger(id)&&sampleStore?.getSlot?.(id)||slot||null;
  };

  const assertIdentityReady=id=>{
    if(hasPendingIdentity(id))throw new Error('Sample identity is still reconciling. Select the sample again when its library entry is current.');
  };

  // Capture the presented occupant once, before the first await. Reusing an
  // ID after reconciliation (even with identical names and CRC) is not the
  // original user selection.
  const captureReadIntent=inputSlot=>{
    const slot=canonicalSlot(inputSlot);
    if(!slot?.file)throw new Error('Sample is no longer available.');
    const id=slot.nodeId||slot.id,session=getDeviceSessionToken();
    assertIdentityReady(id);
    const observedCurrent=captureObservedIdentity(id);
    const path=slot.file.path||slot.file.name,size=slot.file.size,crc=slot.meta?.crc;
    const current=()=>{
      if(getDeviceSessionToken()!==session||hasPendingIdentity(id)||!observedCurrent())return false;
      const live=canonicalSlot(slot);
      return !!live?.file&&(live.nodeId||live.id)===id&&(live.file.path||live.file.name)===path&&live.file.size===size&&
        (crc==null||sameMetadata(live.meta?.crc,crc));
    };
    return Object.freeze({slot,id,session,current});
  };

  const fallbackDownload=(blob,name)=>{
    const url=urlApi.createObjectURL(blob);
    const anchor=documentRef.createElement('a');
    anchor.href=url;
    anchor.download=name;
    documentRef.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeoutFn(()=>urlApi.revokeObjectURL(url),1200);
  };

  const saveBlobAs=async(blob,name)=>{
    if(typeof windowRef?.showSaveFilePicker==='function'&&windowRef.navigator?.userActivation?.isActive!==false){
      let handle;
      try{
        handle=await windowRef.showSaveFilePicker({
          suggestedName:name,
          types:[{description:'WAV audio',accept:{'audio/wav':['.wav']}}]
        });
      }catch(error){
        if(error?.name==='AbortError')return false;
        // A refused native destination never authorizes a second download.
        throw error;
      }
      const writable=await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    }
    // A missing picker or known expired activation still uses the explicit
    // Download action's ordinary browser handoff, before any native denial.
    fallbackDownload(blob,name);
    return true;
  };

  let pendingPreview=Promise.resolve();
  let revision=0;
  let active=null;
  let uncertain=null;
  const enqueuePreview=operation=>{
    const result=pendingPreview.then(operation);
    pendingPreview=result.catch(()=>{});
    return result;
  };
  const clearPreview=()=>{
    if(previewTimer!=null)clearTimeoutFn(previewTimer);
    previewTimer=null;active=null;playingNodeId=null;
    getMemory()?.setPreviewing?.(null);
  };
  const clearOtherSession=token=>{
    if(active&&active.token!==token)clearPreview();
    if(uncertain&&uncertain.token!==token)uncertain=null;
  };
  const stopAcknowledged=async token=>{
    if(uncertain?.token===token)throw uncertain.error;
    if(!active||active.token!==token)return;
    const current=active;
    try{
      await stopPlayback(current.nodeId);
    }catch(error){
      if(error?.code!=='EP_PLAYBACK_NOT_DISPATCHED'){
        if(getDeviceSessionToken()===token)uncertain={token,error};
        if(active===current)clearPreview();
      }
      throw error;
    }
    if(active===current)clearPreview();
  };
  const stopPreview=()=>{
    const token=getDeviceSessionToken();
    ++revision;
    return enqueuePreview(async()=>{
      if(getDeviceSessionToken()!==token)return;
      clearOtherSession(token);
      if(token)await stopAcknowledged(token);
    });
  };

  const audition=inputSlot=>{
    const slot=canonicalSlot(inputSlot);
    const token=getDeviceSessionToken();
    if(!slot?.file||!token)return Promise.resolve();
    let intent;
    try{intent=captureReadIntent(slot);}catch(error){return Promise.reject(error);}
    const nodeId=intent.id;
    const request=++revision;
    const isCurrent=()=>request===revision&&getDeviceSessionToken()===token;
    return enqueuePreview(async()=>{
      if(!isCurrent())return;
      clearOtherSession(token);
      try{
        await stopAcknowledged(token);
        if(!isCurrent())return;
        if(!intent.current())throw new Error('Selected sample or device changed before preview. Select the sample again.');
        try{
          await startPlayback(nodeId,true,{canDispatchObservedPlayback:()=>isCurrent()&&intent.current()});
        }catch(error){
          if(error?.code!=='EP_PLAYBACK_NOT_DISPATCHED'&&getDeviceSessionToken()===token)uncertain={token,error};
          throw error;
        }
        if(getDeviceSessionToken()!==token)return;
        const current={nodeId,token};
        active=current;playingNodeId=nodeId;
        if(isCurrent())getMemory()?.setPreviewing?.(slot.id);
        previewTimer=setTimeoutFn(()=>{
          if(active===current)clearPreview();
        },previewDurationMs);
      }catch(error){
        if(isCurrent())reportError?.('COULD NOT PREVIEW SAMPLE.',error);
      }
    });
  };

  const performDownload=async(inputSlot,{saveAs=false,index=0,total=1,intent=captureReadIntent(inputSlot)}={})=>{
    const{slot,id}=intent;
    if(!intent.current())throw new Error('Selected sample or device changed during download. Select the sample again.');
    const divisor=Math.max(1,total);
    setGlobalProgress('DOWNLOAD',(index/divisor)*100);
    let changed=false;
    // Observe the wire notification immediately: the normal INFO reconciliation
    // can be queued behind this very GET. Store snapshots alone are not proof.
    const unsubscribe=onFileEvent?.(({type,data})=>{
      if(type===TE_SYSEX_FILE_EVENT_METADATA_UPDATED&&data?.nodeId===id&&
        Object.entries(data.metadata||{}).some(([key,value])=>!sameMetadata(slot.meta?.[key],value)))changed=true;
      const moved=type===TE_SYSEX_FILE_EVENT_FILE_MOVED;
      if((moved||[TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,
        TE_SYSEX_FILE_EVENT_FILE_DELETED].includes(type))&&
        (data?.nodeId===id||(moved&&data?.oldNodeId===id)))changed=true;
    });
    const check=()=>{
      const stale=slot.meta&&sampleStore?.getMetadata&&!sameMetadata(slot.meta,sampleStore.getMetadata(id));
      if(changed||stale||!intent.current())
        throw new Error('Selected sample or device changed during download. Select the sample again.');
    };
    let result,meta;
    try{
      ({result,meta}=await runReadTransaction(async fileOps=>{
        check();
        const result=await fileOps.getFile(id,(done,size)=>{
          const local=size?done/size:0;
          setGlobalProgress('DOWNLOAD',((index+local)/divisor)*100);
        });
        check();
        const meta=slot.meta||await fileOps.getFileMetadata(id);
        return{result,meta};
      }));
      check();
    }finally{unsubscribe?.();}
    const bytes=result?.data instanceof Uint8Array?result.data:new Uint8Array(result?.data||[]);
    const wav=await createWav(bytes,{
      name:result?.name||slot.file?.name||'sample',
      metadata:meta
    });
    const filename=sampleDownloadName(slot,result,meta);
    if(saveAs)await saveBlobAs(wav,filename);
    else fallbackDownload(wav,filename);
    setGlobalProgress('DOWNLOAD',((index+1)/divisor)*100);
    return{wav,result,filename};
  };

  const downloadOne=async slot=>{
    try{
      return await performDownload(slot,{saveAs:true,index:0,total:1});
    }finally{
      hideGlobalProgress();
    }
  };

  const downloadMany=async selectedSlots=>{
    const sessionToken=captureBatchSession();
    try{
      const intents=selectedSlots.map(captureReadIntent);
      for(let index=0;index<selectedSlots.length;index++){
        try{
          assertBatchSession(sessionToken);
          await performDownload(selectedSlots[index],{
            saveAs:false,
            index,
            total:selectedSlots.length,
            intent:intents[index]
          });
        }catch(cause){
          const slotId=String(selectedSlots[index]?.id||'?').padStart(3,'0');
          throw new Error(index+' of '+selectedSlots.length+' WAV downloads requested before stopping at slot '+slotId+
            (cause?.message?'. '+cause.message:'.'),{cause});
        }
      }
    }finally{
      hideGlobalProgress();
    }
  };

  return{
    audition,stopPreview,
    performDownload,downloadOne,downloadMany,
    getPlayingNodeId:()=>playingNodeId
  };
}
