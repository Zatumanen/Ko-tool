import{
  createSampleSlots,findNextFreeSampleSlot,EP_SAMPLE_SLOT_COUNT
}from './sampleMemory.js?v=20261001-1';

const cloneObject=value=>value&&typeof value==='object'?{...value}:null;
const cloneOperation=operation=>operation&&typeof operation==='object'?{...operation}:null;
const cloneVerification=verification=>({
  file:String(verification?.file||'unknown'),
  metadata:String(verification?.metadata||'unknown')
});

const isSoundFile=item=>
  /^\/sounds\/[^/]+$/.test(String(item?.fileName||''))&&
  Number(item?.nodeId)>=1&&Number(item?.nodeId)<=EP_SAMPLE_SLOT_COUNT;

const slotFingerprint=slot=>{
  const id=Number(slot?.nodeId||slot?.id);
  if(!Number.isInteger(id)||id<1||id>EP_SAMPLE_SLOT_COUNT||!slot?.file)return null;
  return id+':'+(Number(slot.file.size)||0)+':'+String(slot.file.path||slot.file.name||'');
};

const cloneSlot=slot=>({
  id:Number(slot?.id),
  nodeId:Number(slot?.nodeId||slot?.id),
  file:cloneObject(slot?.file),
  meta:cloneObject(slot?.meta),
  node:cloneObject(slot?.node),
  state:String(slot?.state||(slot?.file?'ready':'empty')),
  verification:cloneVerification(slot?.verification),
  operation:cloneOperation(slot?.operation)
});

const createCanonicalSlots=files=>createSampleSlots(files).map(slot=>({
  ...slot,
  state:slot.file?'ready':'empty',
  verification:{
    file:slot.file?'verified':'unknown',
    metadata:'unknown'
  },
  operation:null
}));

export function prioritizeSampleSlots(slots,{selectedId=null,activeRange=null}={}){
  const selected=Number(selectedId);
  const range=Array.isArray(activeRange)&&activeRange.length>=2
    ?[Number(activeRange[0]),Number(activeRange[1])]
    :null;
  const rank=slot=>{
    const id=Number(slot?.id);
    if(Number.isInteger(selected)&&id===selected)return 0;
    if(range&&Number.isFinite(range[0])&&Number.isFinite(range[1])&&id>=range[0]&&id<=range[1])return 1;
    return 2;
  };
  return[...(slots||[])].sort((a,b)=>rank(a)-rank(b)||Number(a?.id)-Number(b?.id));
}

export function createSampleStore(){
  let files=[];
  let slots=createCanonicalSlots([]);
  let soundsParentId=0;
  let soundsMetadata={};
  let memory=null;
  const listeners=new Set();
  const metadataHistory=new Map();

  const emit=(type,detail={})=>{
    const event={type,...detail};
    for(const listener of listeners){
      try{listener(event);}catch{}
    }
  };

  const archiveMetadata=slot=>{
    const fingerprint=slotFingerprint(slot);
    if(!fingerprint||!slot?.meta)return;
    metadataHistory.set(fingerprint,{
      metadata:cloneObject(slot.meta),
      verification:String(slot.verification?.metadata||'verified')
    });
  };

  const forgetMetadata=slot=>{
    const fingerprint=slotFingerprint(slot);
    if(fingerprint)metadataHistory.delete(fingerprint);
  };

  const cachedForSlot=slot=>{
    const fingerprint=slotFingerprint(slot);
    if(!fingerprint)return null;
    const cached=metadataHistory.get(fingerprint);
    return cached?{
      metadata:cloneObject(cached.metadata),
      verification:String(cached.verification||'cached')
    }:null;
  };

  const projection=()=>memory?.projection||null;

  const projectSlot=id=>{
    const view=projection();
    if(!view)return;
    const slot=slots[Number(id)-1];
    if(!slot)return;
    if(!slot.file){
      view.clearSlot?.(slot.id);
      return;
    }
    view.setSlot?.(slot.node);
    view.setMetadata?.(slot.id,slot.meta||null);
    if(slot.operation)view.setOperation?.(slot.id,slot.operation);
    else view.clearOperation?.(slot.id);
  };

  const projectAll=()=>{
    const view=projection();
    if(!view)return;
    view.setSlots?.(slots.map(cloneSlot));
    for(const slot of slots){
      if(slot.operation)view.setOperation?.(slot.id,slot.operation);
    }
  };

  const replaceFiles=(nextFiles,{preserveMetadata=true}={})=>{
    const previous=slots;
    files=(Array.isArray(nextFiles)?nextFiles:[]).map(item=>({...item}));
    const next=createCanonicalSlots(files);

    for(let index=0;index<next.length;index++){
      const oldSlot=previous[index];
      const newSlot=next[index];
      const oldFingerprint=slotFingerprint(oldSlot);
      const newFingerprint=slotFingerprint(newSlot);
      const same=oldFingerprint!==null&&oldFingerprint===newFingerprint;

      if(oldFingerprint&&oldFingerprint!==newFingerprint)metadataHistory.delete(oldFingerprint);

      if(preserveMetadata&&same&&oldSlot?.meta){
        newSlot.meta=cloneObject(oldSlot.meta);
        newSlot.verification.metadata=oldSlot.verification?.metadata||'verified';
        archiveMetadata(newSlot);
      }else if(preserveMetadata&&newFingerprint){
        const cached=cachedForSlot(newSlot);
        if(cached){
          newSlot.meta=cached.metadata;
          newSlot.verification.metadata=cached.verification;
        }
      }

      if(same&&oldSlot?.operation)newSlot.operation=cloneOperation(oldSlot.operation);
      if(same&&oldSlot?.state==='provisional')newSlot.state='provisional';
    }

    slots=next;

    if(memory){
      const changed=[];
      for(let id=1;id<=EP_SAMPLE_SLOT_COUNT;id++){
        const oldSlot=previous[id-1];
        const newSlot=slots[id-1];
        const fileChanged=slotFingerprint(oldSlot)!==slotFingerprint(newSlot);
        const metaChanged=JSON.stringify(oldSlot?.meta||null)!==JSON.stringify(newSlot?.meta||null);
        if(fileChanged||metaChanged)changed.push(id);
      }
      // A 500-sample bootstrap arrives in ~18 UI batches. Render once per
      // batch instead of rebuilding the DOM for every slot in that batch.
      const view=projection();
      if(typeof view?.patchSlots==='function'){
        if(changed.length)view.patchSlots(changed.map(id=>cloneSlot(slots[id-1])));
      }else for(const id of changed)projectSlot(id);
    }

    emit('files-replaced',{count:countOccupied()});
    return getFiles();
  };

  const resetInventory=({preserveMetadata=true}={})=>{
    if(preserveMetadata){
      for(const slot of slots)archiveMetadata(slot);
    }else metadataHistory.clear();
    files=[];
    slots=createCanonicalSlots([]);
    projectAll();
    emit('inventory-reset',{preserveMetadata:!!preserveMetadata});
  };

  const upsertFile=(item,{state='ready',verification='verified',preserveMetadata=true}={})=>{
    if(!item)return null;
    const nodeId=Number(item.nodeId);
    const existingIndex=files.findIndex(file=>Number(file.nodeId)===nodeId);
    if(existingIndex>=0)files[existingIndex]={...item};
    else files.push({...item});

    if(nodeId>=1&&nodeId<=EP_SAMPLE_SLOT_COUNT&&isSoundFile(item)){
      const oldSlot=slots[nodeId-1];
      const oldFingerprint=slotFingerprint(oldSlot);
      const next=createCanonicalSlots([item])[nodeId-1];
      const newFingerprint=slotFingerprint(next);
      const same=oldFingerprint!==null&&oldFingerprint===newFingerprint;
      if(oldFingerprint&&oldFingerprint!==newFingerprint)metadataHistory.delete(oldFingerprint);

      if(preserveMetadata&&same&&oldSlot?.meta){
        next.meta=cloneObject(oldSlot.meta);
        next.verification.metadata=oldSlot.verification?.metadata||'verified';
      }else if(preserveMetadata){
        const cached=cachedForSlot(next);
        if(cached){
          next.meta=cached.metadata;
          next.verification.metadata=cached.verification;
        }
      }

      next.state=String(state||'ready');
      next.verification.file=String(verification||'verified');
      next.operation=cloneOperation(oldSlot?.operation);
      slots[nodeId-1]=next;
      projectSlot(nodeId);
    }

    emit('file-upserted',{nodeId});
    return getSlot(nodeId);
  };

  const removeFile=nodeId=>{
    const id=Number(nodeId);
    const previous=slots[id-1];
    forgetMetadata(previous);
    files=files.filter(item=>Number(item.nodeId)!==id);
    if(id>=1&&id<=EP_SAMPLE_SLOT_COUNT){
      slots[id-1]=createCanonicalSlots([])[id-1];
      projectSlot(id);
    }
    emit('file-removed',{nodeId:id});
  };

  const setMetadata=(nodeId,metadata,{verification='verified'}={})=>{
    const id=Number(nodeId);
    const slot=slots[id-1];
    if(!slot)return null;
    slot.meta=cloneObject(metadata);
    slot.verification.metadata=slot.meta?String(verification||'verified'):'unknown';
    if(slot.file&&slot.state==='empty')slot.state='ready';
    if(slot.meta)archiveMetadata(slot);else forgetMetadata(slot);
    projection()?.setMetadata?.(id,slot.meta);
    emit('metadata-set',{nodeId:id});
    return cloneObject(slot.meta);
  };

  const mergeMetadata=(nodeId,patch,{verification='verified'}={})=>{
    const id=Number(nodeId);
    const slot=slots[id-1];
    if(!slot)return null;
    slot.meta={...(slot.meta||{}),...(patch||{})};
    slot.verification.metadata=String(verification||'verified');
    archiveMetadata(slot);
    projection()?.mergeMetadata?.(id,patch||{});
    emit('metadata-merged',{nodeId:id});
    return cloneObject(slot.meta);
  };

  const invalidateMetadata=nodeId=>{
    const id=Number(nodeId);
    const slot=slots[id-1];
    if(!slot)return;
    forgetMetadata(slot);
    slot.meta=null;
    slot.verification.metadata='unknown';
    projection()?.setMetadata?.(id,null);
    emit('metadata-invalidated',{nodeId:id});
  };

  // An accepted external structural notification retires the displayed
  // occupant's authority until INFO/metadata reconciliation completes.
  // Keep the slot occupied: it is not a free upload or transfer target.
  const retireIdentity=nodeId=>{
    const id=Number(nodeId),slot=slots[id-1];
    if(!slot?.file)return;
    forgetMetadata(slot);
    slot.meta=null;
    slot.verification.metadata='unknown';
    if(slot.verification.file!=='unverified')slot.verification.file='unknown';
    slot.node={...slot.node,isReadable:false,isWritable:false,isDeletable:false,isMovable:false,isPlayable:false};
    projectSlot(id);
    emit('identity-retired',{nodeId:id});
  };

  const getCachedMetadata=slot=>{
    const cached=cachedForSlot(slot);
    return cached?cloneObject(cached.metadata):null;
  };

  const getSoundsParentId=()=>soundsParentId;
  const setSoundsParentId=value=>{
    soundsParentId=Number(value)||0;
    emit('sounds-parent-set',{nodeId:soundsParentId});
    return soundsParentId;
  };
  const getSoundsMetadata=()=>soundsMetadata&&typeof soundsMetadata==='object'?{...soundsMetadata}:{};
  const setSoundsMetadata=metadata=>{
    soundsMetadata=metadata&&typeof metadata==='object'?{...metadata}:{};
    emit('sounds-metadata-set',{metadata:getSoundsMetadata()});
    return getSoundsMetadata();
  };
  const mergeSoundsMetadata=(metadata,{complete=false}={})=>{
    // A complete folder GET that omits tabs withdraws the device override.
    // An event is a delta: missing fields (including tabs) stay unchanged.
    if(complete)delete soundsMetadata.tabs;
    soundsMetadata={...soundsMetadata,...(metadata&&typeof metadata==='object'?metadata:{})};
    emit('sounds-metadata-merged',{metadata:getSoundsMetadata()});
    return getSoundsMetadata();
  };
  const getSoundFormats=()=>Array.isArray(soundsMetadata?.formats)?[...soundsMetadata.formats]:[];
  const getSoundTabs=()=>Array.isArray(soundsMetadata?.tabs)?[...soundsMetadata.tabs]:[];

  const setOperation=(nodeId,operation)=>{
    const id=Number(nodeId);
    const slot=slots[id-1];
    if(!slot)return;
    slot.operation=cloneOperation(operation);
    const view=projection();
    if(slot.operation)view?.setOperation?.(id,slot.operation);
    else view?.clearOperation?.(id);
    emit('operation-set',{nodeId:id});
  };

  const clearOperation=nodeId=>setOperation(nodeId,null);
  const clearOperations=()=>{
    for(const slot of slots)slot.operation=null;
    projection()?.clearOperations?.();
    emit('operations-cleared');
  };

  const setVerification=(nodeId,patch={})=>{
    const id=Number(nodeId);
    const slot=slots[id-1];
    if(!slot)return null;
    slot.verification={
      ...slot.verification,
      ...Object.fromEntries(Object.entries(patch).map(([key,value])=>[key,String(value)]))
    };
    emit('verification-set',{nodeId:id});
    return cloneVerification(slot.verification);
  };

  const setState=(nodeId,state)=>{
    const id=Number(nodeId);
    const slot=slots[id-1];
    if(!slot)return;
    slot.state=String(state||(slot.file?'ready':'empty'));
    emit('state-set',{nodeId:id,state:slot.state});
  };

  const moveLocal=(oldNodeId,item,{metadata=null,state='ready',verification='verified'}={})=>{
    const oldId=Number(oldNodeId),newId=Number(item?.nodeId);
    if(!Number.isInteger(oldId)||!Number.isInteger(newId)||!item)return null;
    const oldSlot=slots[oldId-1];
    const oldOperation=oldSlot?.operation||null;
    forgetMetadata(oldSlot);
    forgetMetadata(slots[newId-1]);
    files=files.filter(file=>Number(file.nodeId)!==oldId&&Number(file.nodeId)!==newId);
    files.push({...item});
    if(oldId>=1&&oldId<=EP_SAMPLE_SLOT_COUNT)slots[oldId-1]=createCanonicalSlots([])[oldId-1];
    const next=createCanonicalSlots([item])[newId-1];
    next.meta=cloneObject(metadata);
    next.state=String(state||'ready');
    next.verification={
      file:String(verification||'verified'),
      metadata:next.meta?String(verification||'verified'):'unknown'
    };
    next.operation=cloneOperation(oldOperation);
    slots[newId-1]=next;
    if(next.meta)archiveMetadata(next);
    projectSlot(oldId);
    projectSlot(newId);
    emit('slot-moved',{oldNodeId:oldId,nodeId:newId});
    return getSlot(newId);
  };

  const clear=({preserveMetadata=false}={})=>{
    if(preserveMetadata){
      for(const slot of slots)archiveMetadata(slot);
    }else metadataHistory.clear();
    files=[];
    slots=createCanonicalSlots([]);
    soundsParentId=0;
    soundsMetadata={};
    projectAll();
    emit('cleared');
  };

  const bindMemory=nextMemory=>{
    if(nextMemory&&!nextMemory.projection)
      throw new Error('SampleStore requires a sampleMemory projection target.');
    memory=nextMemory||null;
    projectAll();
    return()=>{if(memory===nextMemory)memory=null;};
  };

  const getFiles=()=>files.map(item=>({...item}));
  const getSlot=id=>{
    const slot=slots[Number(id)-1];
    return slot?cloneSlot(slot):null;
  };
  const getSlots=()=>slots.map(cloneSlot);
  const getMetadata=id=>cloneObject(slots[Number(id)-1]?.meta);
  const countOccupied=()=>slots.reduce((count,slot)=>count+(slot.file?1:0),0);
  const findNextFree=start=>findNextFreeSampleSlot(slots,start);

  return{
    bindMemory,
    subscribe(listener){
      if(typeof listener!=='function')return()=>{};
      listeners.add(listener);
      return()=>listeners.delete(listener);
    },
    getFiles,getSlot,getSlots,getMetadata,getCachedMetadata,countOccupied,findNextFree,
    getSoundsParentId,setSoundsParentId,getSoundsMetadata,setSoundsMetadata,mergeSoundsMetadata,
    getSoundFormats,getSoundTabs,
    replaceFiles,resetInventory,upsertFile,removeFile,
    setMetadata,mergeMetadata,invalidateMetadata,retireIdentity,
    setOperation,clearOperation,clearOperations,
    setVerification,setState,moveLocal,clear
  };
}
