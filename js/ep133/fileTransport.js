import{
  TE_SYSEX_FILE,TE_SYSEX_FILE_CAPABILITY_READ,
  TE_SYSEX_FILE_PLAYBACK,TE_SYSEX_FILE_PLAYBACK_START,TE_SYSEX_FILE_PLAYBACK_STOP
}from './constants.js';
import{
  requestRead,requestSessionBoundRestoreRead,requestSessionBoundRecoveryRead,requestFile,requestSessionBoundRestoreFile,getDeviceSessionToken,requestObservedPropertyMetadata,requestObservedSamplePutInit,requestObservedCopyRollbackDelete,requestObservedSampleMove,requestObservedPlaybackStart,onConnectionChange,onUnexpectedFileTraffic,markDeviceUnsafe,isConnected,isDeviceUnsafe,isRequestTimeoutError,withStrictFirmwareDebugGuard
}from './device.js?v=20261001-1';
import{parseNullTerminatedString}from './packing.js';
import{assertWireFid,assertFileMetadata}from './coreContracts.js?v=20261008-1';
import{createFileScheduler}from './fileScheduler.js?v=20261001-1';
import{createDeviceOperationCoordinator}from './deviceOperationCoordinator.js?v=20261001-1';
import{deviceRuntime}from './deviceRuntime.js';
import{BACKUP_SAMPLE_RESTORE_LABEL}from './sampleTransactionContract.js?v=20261008-1';
import{
  readU16 as u16,readU32 as u32,
  planFileWrite,buildFileInitPayload,buildFileListPayload,parseMetadataResponse,
  buildMetadataGetPayload,parseFileListEntries,buildFileInfoPayload,parseFileInfoResponse,
  buildFileDeletePayload,buildFileMovePayload,parseFileMoveResponse,buildFilePutInitPayload,
  buildFilePutDataPayload,buildMetadataSetPayload,buildMetadataPagedInitPayload,
  buildMetadataPagedDataPayload,validateFileGetChunk,buildFileGetInitPayload,buildFileGetDataPayload
}from './fileProtocol.js?v=20261001-1';

const deviceChunkSizes=new Map();
const deviceOperationCoordinator=createDeviceOperationCoordinator({runtime:deviceRuntime,markUnsafe:markDeviceUnsafe,isUnsafe:isDeviceUnsafe});
onUnexpectedFileTraffic(detail=>deviceOperationCoordinator.observeUnexpectedFileTraffic(detail));
async function withBrowserFileLock(operation){
  const locks=globalThis.navigator?.locks;
  if(!locks?.request)return operation();
  const key=String(activeDeviceKey||'connected').replace(/[^a-z0-9_.:-]/gi,'_');
  return locks.request('ko-tool-ep-file:'+key,{mode:'exclusive'},operation);
}
const fileScheduler=createFileScheduler({withLock:withBrowserFileLock});
async function runFileOperation(operation,label='FILE operation',options={}){
  if(!isConnected()&&!isDeviceUnsafe())throw new Error('EP-series device is not connected.');
  const connectionEpoch=deviceRuntime.captureEpoch();
  return fileScheduler.run(label,()=>deviceOperationCoordinator.run(label,operation,{...options,connectionEpoch}));
}
function runGuardedFileMutation(label,operation){
  return runFileOperation(()=>withStrictFirmwareDebugGuard(operation,label),label,{mode:'mutation'});
}

function createFileTransactionLease({restore=false}={}){
  let active=true;
  const opening=deviceRuntime.getSnapshot(),session=restore?getDeviceSessionToken():null;
  const operationId=opening.operation.active?.id;
  // Lose authority irreversibly on any intervening ownership/session change, even if the same tab later reacquires it.
  const matches=snapshot=>!!session&&snapshot.connection.epoch===opening.connection.epoch&&
    snapshot.connection.status==='connected'&&snapshot.connection.device?.identityVerified===true&&
    snapshot.ownership.status==='owned'&&snapshot.safety.status==='safe'&&snapshot.operation.active?.mode==='mutation'&&snapshot.operation.active?.id===operationId;
  let authoritative=restore&&!!operationId&&matches(opening);
  const unsubscribe=restore?deviceRuntime.subscribe(snapshot=>{if(!matches(snapshot))authoritative=false;}):()=>{};
  const restoreGuard=restore?()=>{
    if(!active||!authoritative||!matches(deviceRuntime.getSnapshot())||getDeviceSessionToken()!==session)
      throw new Error('Sample restore session or FILE authority changed; mutation aborted.');
  }:undefined;
  const inFlight=new Set();
  const assertActive=()=>{
    if(!active)throw new Error('FILE transaction lease is no longer active.');
  };
  const track=operation=>(...args)=>{
    assertActive();
    const promise=restoreGuard?Promise.resolve().then(async()=>{
      restoreGuard();
      const result=await operation(...args);
      restoreGuard();
      return result;
    }):Promise.resolve().then(()=>operation(...args));
    inFlight.add(promise);
    promise.then(()=>inFlight.delete(promise),()=>inFlight.delete(promise));
    return promise;
  };
  const lease=Object.freeze({
    initFileSystem:track(restoreGuard?maxLength=>initFileSystemUnlocked(maxLength,restoreGuard):initFileSystemUnlocked),
    listDeviceFiles:track(async onProgress=>{await initRead(undefined,restoreGuard);return listDeviceFilesUnlocked(onProgress,restoreGuard);}),
    listDirectory:track(async(nodeId=0,path='/',onPage=null,onEntry=null)=>{await ensureFileSystemInitializedUnlocked(restoreGuard);return listDirectoryUnlocked(nodeId,path,onPage,onEntry,restoreGuard);}),
    getFileMetadata:track(async(nodeId,key=null)=>{await ensureFileSystemInitializedUnlocked(restoreGuard);return getMetadataByNodeId(nodeId,key,restoreGuard);}),
    getFileInfo:track(async fileId=>{await ensureFileSystemInitializedUnlocked(restoreGuard);return getFileInfoUnlocked(fileId,restoreGuard);}),
    getFile:track(getFileUnlocked),
    ...(restoreGuard?{getFile:track((nodeId,onProgress,options)=>getFileUnlocked(nodeId,onProgress,{...options,assertRestoreSession:restoreGuard}))}:{}),
    // For an already initialized strict MOVE lease: FILE_GET INIT opens its
    // own page stream, so an extra FILE_INIT before each project is redundant.
    // Callers must scope this opt-in path to verified device/firmware evidence.
    getFileInInitializedSession:track((nodeId,onProgress)=>
      getFileUnlocked(nodeId,onProgress,{reuseInitialized:true,assertRestoreSession:restoreGuard})),
    putFile:track(restoreGuard?args=>putFileUnlocked({...args,assertRestoreSession:restoreGuard}):putFileUnlocked),
    setFileMetadata:track(restoreGuard?(id,metadata,options)=>setFileMetadataUnlocked(id,metadata,{...options,assertRestoreSession:restoreGuard}):setFileMetadataUnlocked),
    deleteFile:track(deleteFileUnlocked),
    moveFile:track(moveFileUnlocked)
  });
  return{
    lease,restoreGuard,
    async close(){
      active=false;
      unsubscribe();
      if(inFlight.size)await Promise.allSettled([...inFlight]);
    }
  };
}

const recoveryReadOriginChanged=()=>new Error(
  'Sample recovery read origin session or FILE authority changed; operation blocked. Verify again on the original EP.'
);

function captureRecoveryReadAuthority(id){
  // Capture before the FILE scheduler can wait on another operation. The
  // next owner/connection must not inherit an older user's Verify/ACK click.
  const opening=deviceRuntime.getSnapshot(),session=getDeviceSessionToken();
  const matches=snapshot=>!!session&&getDeviceSessionToken()===session&&
    snapshot.connection.status==='connected'&&snapshot.connection.device?.identityVerified===true&&
    snapshot.connection.epoch===opening.connection.epoch&&
    snapshot.connection.device?.deviceKey===opening.connection.device?.deviceKey&&
    snapshot.connection.device?.sku===opening.connection.device?.sku&&
    snapshot.connection.device?.firmware===opening.connection.device?.firmware&&
    snapshot.ownership.status==='owned'&&snapshot.ownership.generation===opening.ownership.generation&&
    snapshot.recovery.hydrated===true&&snapshot.safety.status===opening.safety.status&&
    snapshot.recovery.transaction?.id===opening.recovery.transaction?.id&&
    snapshot.recovery.transaction?.source===opening.recovery.transaction?.source&&
    (snapshot.safety.status==='safe'||(
      snapshot.safety.status==='recovery-required'&&snapshot.recovery.transaction?.source==='sample'&&
      snapshot.recovery.transaction?.id===id));
  let authoritative=matches(opening);
  const unsubscribe=deviceRuntime.subscribe(snapshot=>{if(!matches(snapshot))authoritative=false;});
  return{
    assertOrigin(){
      if(!authoritative||!matches(deviceRuntime.getSnapshot()))throw recoveryReadOriginChanged();
    },
    close(){authoritative=false;unsubscribe();}
  };
}

function createRecoveryReadLease(authority){
  let active=true;
  const opening=deviceRuntime.getSnapshot(),operation=opening.operation.active;
  const assertCurrent=()=>{
    if(!active)throw new Error('FILE transaction lease is no longer active.');
    authority.assertOrigin();
    const snapshot=deviceRuntime.getSnapshot();
    if(!operation||operation.mode!=='read'||operation.label!=='sample recovery read'||
      snapshot.operation.generation!==opening.operation.generation||
      snapshot.operation.active?.id!==operation.id||snapshot.operation.active?.mode!=='read'||
      snapshot.operation.active?.epoch!==operation.epoch)throw recoveryReadOriginChanged();
  };
  assertCurrent();
  // This port only invokes the narrow read-only native-send guard. It never
  // routes Recovery INIT through the Restore/ordinary mutation request path.
  const read=(payload,timeout)=>{
    assertCurrent();
    return requestSessionBoundRecoveryRead(payload,timeout,assertCurrent).then(response=>{
      assertCurrent();
      return response;
    });
  };
  const inFlight=new Set();
  const track=operation=>(...args)=>{
    assertCurrent();
    const promise=Promise.resolve().then(async()=>{
      assertCurrent();
      const result=await operation(...args);
      assertCurrent();
      return result;
    });
    inFlight.add(promise);
    promise.then(()=>inFlight.delete(promise),()=>inFlight.delete(promise));
    return promise;
  };
  const lease=Object.freeze({
    listDirectory:track(async(nodeId=0,path='/',onPage=null,onEntry=null)=>{
      await ensureFileSystemInitializedUnlocked(undefined,read);
      return listDirectoryUnlocked(nodeId,path,onPage,onEntry,undefined,read);
    }),
    getFileMetadata:track(async(nodeId,key=null)=>{
      await ensureFileSystemInitializedUnlocked(undefined,read);
      return getMetadataByNodeId(nodeId,key,undefined,read);
    })
  });
  return{
    lease,
    async close(){active=false;if(inFlight.size)await Promise.allSettled([...inFlight]);}
  };
}

// Recovery never exposes the ordinary transaction lease or mutating operations.
export function withSampleRecoveryRead(id,operation){
  if(typeof id!=='string'||!id.trim())throw new Error('Sample recovery requires a transaction ID.');
  if(typeof operation!=='function')throw new TypeError('Sample recovery requires a read operation.');
  const authority=captureRecoveryReadAuthority(id);
  return runFileOperation(async()=>{
    authority.assertOrigin();
    const context=createRecoveryReadLease(authority);
    try{return await operation(context.lease);}
    finally{await context.close();}
  },'sample recovery read',{mode:'read',sampleRecoveryId:id}).finally(()=>authority.close());
}

export function withFileTransportTransaction(label,operation,{strict=false}={}){
  if(typeof operation!=='function')throw new TypeError('FILE transaction requires an operation.');
  const transactionLabel=String(label||'FILE transaction');
  if(transactionLabel===BACKUP_SAMPLE_RESTORE_LABEL&&!strict)throw new Error('Sample restore requires a strict mutation lease.');
  return runFileOperation(async()=>{
    const context=createFileTransactionLease({restore:transactionLabel===BACKUP_SAMPLE_RESTORE_LABEL});
    try{
      const execute=()=>operation(context.lease);
      return strict
        ?await withStrictFirmwareDebugGuard(execute,transactionLabel,{assertRestoreSession:context.restoreGuard})
        :await execute();
    }finally{
      await context.close();
    }
  },transactionLabel,{mode:strict?'mutation':'read'});
}

export function getFileOperationCoordinatorState(){return deviceOperationCoordinator.getState();}
export function resetFileTransportState(){deviceChunkSizes.clear();fileScheduler.reset();deviceOperationCoordinator.reset();}
const getDeviceKey=device=>device?.metadata?.serialNumber||device?.metadata?.serial||device?.deviceKey||null;
let activeDeviceKey=null;
onConnectionChange(({connected,unsafe,device})=>{
  activeDeviceKey=connected?getDeviceKey(device):null;
  if(!connected){
    deviceChunkSizes.clear();
    if(!unsafe)deviceOperationCoordinator.reset();
  }
});
function getCachedChunkSize(){return activeDeviceKey?deviceChunkSizes.get(activeDeviceKey)||0:0;}
async function ensureFileSystemInitializedUnlocked(assertRestoreSession,readOnlyRequest){assertRestoreSession?.();if(!getCachedChunkSize())await initFileSystemUnlocked(undefined,assertRestoreSession,readOnlyRequest);}


const restoreAwareRead=(payload,timeout,assertRestoreSession)=>{
  if(!assertRestoreSession)return requestRead(TE_SYSEX_FILE,payload,timeout);
  assertRestoreSession();
  return requestSessionBoundRestoreRead(payload,timeout,assertRestoreSession).then(response=>{
    assertRestoreSession();
    return response;
  });
};
const restoreAwareRequest=(payload,timeout,assertRestoreSession)=>{
  if(!assertRestoreSession)return requestFile(TE_SYSEX_FILE,payload,timeout);
  assertRestoreSession();
  return requestSessionBoundRestoreFile(payload,timeout,assertRestoreSession).then(response=>{
    assertRestoreSession();
    return response;
  });
};
const markCurrentStreamUnsafe=(reason,assertRestoreSession)=>{
  try{assertRestoreSession?.();}catch{return;} // An old transaction must not lock a replacement session.
  markDeviceUnsafe(reason);
};

async function initFileSystemUnlocked(maxResponseLength=4*1024*1024,assertRestoreSession,readOnlyRequest){const payload=buildFileInitPayload(maxResponseLength);const response=await(readOnlyRequest?readOnlyRequest(payload):restoreAwareRequest(payload,undefined,assertRestoreSession));if(response.rawData.length<5)throw new Error('Invalid EP-series FILE_INIT response.');const chunkSize=u32(response.rawData,1);if(!chunkSize)throw new Error('EP-series returned an invalid FILE chunk size.');if(activeDeviceKey)deviceChunkSizes.set(activeDeviceKey,chunkSize);return chunkSize;}

export async function initFileSystem(maxResponseLength=4*1024*1024){return runFileOperation(()=>initFileSystemUnlocked(maxResponseLength));}
async function initRead(maxResponseLength=4*1024*1024,assertRestoreSession){return initFileSystemUnlocked(maxResponseLength,assertRestoreSession);}

async function getMetadataByNodeId(nodeId,key=null,assertRestoreSession,readOnlyRequest){
  let lastError;
  for(let attempt=0;attempt<3;attempt++){
    try{
      let page=0,text='';
      for(;;){
        if(page>0xffff)throw new Error('EP-series metadata page limit exceeded.');
        const p=buildMetadataGetPayload(nodeId,page,key);
        const response=await(readOnlyRequest?readOnlyRequest(p):restoreAwareRead(p,undefined,assertRestoreSession));
        const parsed=parseMetadataResponse(response.rawData,page);
        if(!parsed)break;
        text+=parsed.text;if(parsed.done)break;page+=1;
      }
      const parsed=assertFileMetadata(JSON.parse(text),'device FILE metadata');
      return Object.fromEntries(Object.entries(parsed));
    }catch(error){
      lastError=error;
      if(!(error instanceof SyntaxError)||attempt>=2)throw error;
      await new Promise(r=>setTimeout(r,200));
    }
  }
  throw lastError||new Error('EP metadata request failed.');
}

export async function getFileMetadata(nodeId,key=null){return runFileOperation(async()=>{await ensureFileSystemInitializedUnlocked();return getMetadataByNodeId(nodeId,key);});}

export async function listDeviceFiles(onProgress){return runFileOperation(async()=>{await initRead();return listDeviceFilesUnlocked(onProgress);});}
// Like the official EP Sample Tool's iterNodes(), yield one FILE_LIST entry
// at a time. onEntry enables its 29-item incremental UI batching without
// releasing the browser FILE transaction or allowing overlapping MIDI traffic.
async function* iterDirectoryEntriesUnlocked(nodeId=0,path='/',onPage=null,onEntry=null,assertRestoreSession,readOnlyRequest){
  let total=0;
  for(let page=0;;page++){
    if(page>0xffff)throw new Error('EP-series FILE_LIST page limit exceeded.');
    const payload=buildFileListPayload(page,nodeId);
    const response=await(readOnlyRequest?readOnlyRequest(payload):restoreAwareRead(payload,undefined,assertRestoreSession));
    const raw=response.rawData;
    if(raw.length<2)throw new Error(`Invalid FILE_LIST response for page ${page} of ${path}.`);
    const pageNo=u16(raw,0);
    if(pageNo!==page)throw new Error(`Unexpected FILE_LIST page ${pageNo}, expected ${page} for ${path} (received ${total} entries).`);
    if(raw.length===2){
      onPage?.({nodeId,path,page,received:0,total,done:true});
      break;
    }
    const entries=parseFileListEntries(raw.slice(2));
    total+=entries.length;
    onPage?.({nodeId,path,page,received:entries.length,total,done:false});
    for(const entry of entries){
      const item={...entry,fileName:path==='/'?'/'+entry.fileName:path+'/'+entry.fileName};
      onEntry?.(item);
      yield item;
    }
  }
}
async function listDirectoryUnlocked(nodeId=0,path='/',onPage=null,onEntry=null,assertRestoreSession,readOnlyRequest){
  const result=[];
  for await(const entry of iterDirectoryEntriesUnlocked(nodeId,path,onPage,onEntry,assertRestoreSession,readOnlyRequest))result.push(entry);
  return result;
}
export async function listDirectory(nodeId=0,path='/',onPage=null,onEntry=null){
  return runFileOperation(async()=>{
    // Preserve explicit refresh semantics for standalone directory reads.
    await initRead();
    return listDirectoryUnlocked(nodeId,path,onPage,onEntry);
  });
}


async function getFileInfoUnlocked(fileId,assertRestoreSession){const response=await restoreAwareRead(buildFileInfoPayload(fileId),undefined,assertRestoreSession);return parseFileInfoResponse(response.rawData);}
export async function getFileInfo(fileId){return runFileOperation(async()=>{await ensureFileSystemInitializedUnlocked();return getFileInfoUnlocked(fileId);});}


async function putFileUnlocked({data,filename,parentId,destinationId,metadata=null,onProgress,timeout=2000,isDirectory=false,capabilities=[TE_SYSEX_FILE_CAPABILITY_READ],canDispatchObservedSamplePutInit,canDispatchObservedSamplePutData,onUnexpectedSamplePutId,assertRestoreSession}){
  assertRestoreSession?.();
  // Restore has its own approved session-bound stream. Do not select one
  // authority over the other if a caller mixes the two upload contracts.
  if(assertRestoreSession&&(canDispatchObservedSamplePutInit!==undefined||canDispatchObservedSamplePutData!==undefined))
    throw new Error('Sample Restore cannot use observed upload continuation guards.');
  if(!(data instanceof Uint8Array))data=new Uint8Array(data);
  let streamOpened=false,streamClosed=false;
  try{
  if(!Number.isInteger(destinationId)||destinationId<1||destinationId>0xffff)throw new Error('Invalid EP-series destination id.');
  if(!Number.isInteger(parentId)||parentId<0||parentId>65535)throw new Error('Invalid EP-series sample parent.');
  const chunkSize=getCachedChunkSize()||await initFileSystemUnlocked(undefined,assertRestoreSession);
  const byteLength=data.byteLength;
  const {maxPayload,eofPage}=planFileWrite(byteLength,chunkSize-6,'FILE_PUT');
  let init;
  try{
    const payload=buildFilePutInitPayload(destinationId,parentId,byteLength,filename,metadata,{isDirectory,capabilities});
    if(assertRestoreSession)init=await restoreAwareRequest(payload,timeout,assertRestoreSession);
    else init=canDispatchObservedSamplePutInit===undefined
      ?await requestFile(TE_SYSEX_FILE,payload,timeout)
      :await requestObservedSamplePutInit(payload,timeout,canDispatchObservedSamplePutInit,canDispatchObservedSamplePutData);
  }catch(error){
    if(assertRestoreSession){
      if(isRequestTimeoutError(error))markCurrentStreamUnsafe('FILE_PUT init timed out after request dispatch; device write state is unknown: '+String(error?.message||error),assertRestoreSession);
    }else if(isRequestTimeoutError(error))markDeviceUnsafe('FILE_PUT init timed out after request dispatch; device write state is unknown: '+String(error?.message||error));
    throw error;
  }
  streamOpened=true;
  if(init.rawData.length<2){
    if(canDispatchObservedSamplePutInit!==undefined)onUnexpectedSamplePutId?.(null);
    throw new Error('Invalid EP-series FILE_PUT init response.');
  }
  const fileId=u16(init.rawData,0);
  // An accepted INIT may have opened a stream on a different node. Do not send
  // any data/EOF or attempt cleanup: the existing interrupted-stream lock applies.
  if(canDispatchObservedSamplePutInit!==undefined&&fileId!==destinationId){
    onUnexpectedSamplePutId?.(fileId);
    throw new Error('EP-series FILE_PUT INIT acknowledged unexpected file id '+fileId+' instead of '+destinationId+'. No PCM data pages were sent; inspect Recovery.');
  }
  const sendData=payload=>assertRestoreSession
    ?restoreAwareRequest(payload,timeout,assertRestoreSession)
    :canDispatchObservedSamplePutInit===undefined
      ?requestFile(TE_SYSEX_FILE,payload,timeout)
      :init.sendObservedSamplePutData(payload,timeout);
  let offset=0;
  onProgress?.(0,byteLength,{status:'sending',fileId});
  for(let page=0;page<eofPage;page++){
    const end=Math.min(offset+maxPayload,byteLength);
    const pageData=data.subarray(offset,end);
    if(pageData.byteLength!==end-offset)throw new Error('FILE_PUT data length changed after preflight.');
    const payload=buildFilePutDataPayload(page,pageData);
    await sendData(payload);
    offset=end;
    onProgress?.(offset,byteLength,{status:'sending',fileId});
  }
  await sendData(buildFilePutDataPayload(eofPage,new Uint8Array(0)));
  streamClosed=true;
  return fileId;
  }catch(error){
    if(streamOpened&&!streamClosed)markCurrentStreamUnsafe('FILE_PUT stream was interrupted before EOF: '+String(error?.message||error),assertRestoreSession);
    throw error;
  }
}
export async function putFile(args){return runGuardedFileMutation('FILE_PUT mutation',()=>putFileUnlocked(args));}

async function listDeviceFilesUnlocked(onProgress,assertRestoreSession){const result=[];async function walk(nodeId=0,path='/'){for(let page=0;;page++){if(page>0xffff)throw new Error('EP-series FILE_LIST page limit exceeded.');const response=await restoreAwareRead(buildFileListPayload(page,nodeId),undefined,assertRestoreSession);const raw=response.rawData;if(raw.length<2)throw new Error(`Invalid FILE_LIST response for page ${page} of ${path}.`);const pageNo=u16(raw,0);if(pageNo!==page)throw new Error(`Unexpected FILE_LIST page ${pageNo}, expected ${page} for ${path}.`);if(raw.length===2)break;for(const entry of parseFileListEntries(raw.slice(2))){const full=path==='/'?'/'+entry.fileName:path+'/'+entry.fileName;const item={...entry,fileName:full};result.push(item);onProgress?.(item,result.length);if(entry.fileType==='folder')await walk(entry.nodeId,full);}}}await walk();return result;}


async function deleteFileUnlocked(fileId,{timeout=2000,canDispatchObservedCopyRollback}={}){
  if(!Number.isInteger(fileId)||fileId<1||fileId>0xffff)throw new Error('EP-series file id must be a 16-bit positive integer.');
  await ensureFileSystemInitializedUnlocked();
  const payload=buildFileDeletePayload(fileId);
  if(canDispatchObservedCopyRollback===undefined)await requestFile(TE_SYSEX_FILE,payload,timeout);
  else await requestObservedCopyRollbackDelete(payload,timeout,canDispatchObservedCopyRollback);
  await initFileSystemUnlocked();
}
export async function deleteFile(fileId,options={}){return runGuardedFileMutation('FILE_DELETE mutation',()=>deleteFileUnlocked(fileId,options));}

const normalizeCrc=value=>{
  // Match the observed sample identity contract: only a uint32 number or
  // decimal-digit string can prove CRC. Never coerce malformed metadata.
  if(typeof value!=='number'&&!(typeof value==='string'&&/^\d+$/.test(value)))return null;
  const number=Number(value);
  return Number.isInteger(number)&&number>=0&&number<=0xffffffff?(number>>>0):null;
};
async function moveFileUnlocked(fileId,parentId,newFileId,{timeout=2000,verifyCrc=false,expectedSourceCrc=null,expectedObservedSourceCrc=null,canDispatchObservedMove}={}){
    await ensureFileSystemInitializedUnlocked();
    let sourceCrc=null;
    if(verifyCrc){
      // A source CRC already verified by the current library session avoids a
      // redundant MIDI METADATA_GET. Unknown values still use device readback.
      sourceCrc=normalizeCrc(expectedSourceCrc);
      if(sourceCrc===null){
        const sourceMetadata=await getMetadataByNodeId(fileId);
        sourceCrc=normalizeCrc(sourceMetadata?.crc);
      }
      if(sourceCrc===null)throw new Error('EP-series source sample CRC is unavailable; native MOVE aborted before mutation.');
      const observedCrc=normalizeCrc(expectedObservedSourceCrc);
      if(observedCrc!==null&&sourceCrc!==observedCrc)
        throw new Error('Sample MOVE source CRC changed before dispatch.');
    }
    let moved={oldFileId:fileId,parentId,newFileId},timedOut=false;
    try{
      const payload=buildFileMovePayload(fileId,parentId,newFileId);
      const response=await(canDispatchObservedMove===undefined
        ?requestFile(TE_SYSEX_FILE,payload,timeout)
        :requestObservedSampleMove(payload,timeout,()=>typeof canDispatchObservedMove==='function'&&canDispatchObservedMove(sourceCrc)===true));
      moved=parseFileMoveResponse(response.rawData);
      if(moved.oldFileId!==fileId||moved.parentId!==parentId||moved.newFileId!==newFileId)
        throw new Error(`EP-series FILE_MOVE verification failed: ${moved.oldFileId}->${moved.newFileId}, expected ${fileId}->${newFileId}.`);
    }catch(error){
      if(!isRequestTimeoutError(error))throw error;
      timedOut=true;
    }
    await initFileSystemUnlocked();
    const info=await getFileInfoUnlocked(moved.newFileId);
    if(Number(info.nodeId)!==Number(moved.newFileId)||Number(info.parentId)!==Number(parentId))
      throw new Error('EP-series FILE_MOVE destination could not be resolved after reinitialization.');
    let metadata=null,destinationCrc=null,crcVerified=null;
    if(verifyCrc){
      metadata=await getMetadataByNodeId(moved.newFileId);
      destinationCrc=normalizeCrc(metadata?.crc);
      crcVerified=destinationCrc!==null&&destinationCrc===sourceCrc;
    }
    return{...moved,info,timedOut,metadata,sourceCrc,destinationCrc,crcVerified};
}
export async function moveFile(fileId,parentId,newFileId,options={}){
  return runGuardedFileMutation('FILE_MOVE mutation',()=>moveFileUnlocked(fileId,parentId,newFileId,options));
}

async function setFileMetadataUnlocked(fileId,metadata,{timeout=2000,canDispatchObservedProperty,assertRestoreSession}={}){
  assertRestoreSession?.();
  assertWireFid(fileId,{label:'METADATA_SET id'});
  assertFileMetadata(metadata);
  const chunkSize=getCachedChunkSize()||await initFileSystemUnlocked(undefined,assertRestoreSession);
  const firstSet=payload=>canDispatchObservedProperty===undefined
    ?restoreAwareRequest(payload,timeout,assertRestoreSession)
    :requestObservedPropertyMetadata(payload,timeout,canDispatchObservedProperty);
  const json=JSON.stringify(metadata);
  if(json.length<=chunkSize-8){await firstSet(buildMetadataSetPayload(fileId,metadata));return;}
  const data=new TextEncoder().encode(json);
  const {maxPayload,eofPage}=planFileWrite(data.byteLength,chunkSize-8,'METADATA SET');
  let streamOpened=false,streamClosed=false;
  try{
    try{
      await firstSet(buildMetadataPagedInitPayload(fileId,data.byteLength));
    }catch(error){
      if(isRequestTimeoutError(error))markCurrentStreamUnsafe('Paged METADATA SET init timed out after request dispatch; device write state is unknown: '+String(error?.message||error),assertRestoreSession);
      throw error;
    }
    streamOpened=true;
    let offset=0;
    for(let page=0;page<eofPage;page++){
      const end=Math.min(offset+maxPayload,data.byteLength);
      await restoreAwareRequest(buildMetadataPagedDataPayload(page,data.subarray(offset,end)),timeout,assertRestoreSession);
      offset=end;
    }
    await restoreAwareRequest(buildMetadataPagedDataPayload(eofPage,new Uint8Array(0)),timeout,assertRestoreSession);
    streamClosed=true;
  }catch(error){
    if(streamOpened&&!streamClosed)markCurrentStreamUnsafe('Paged METADATA SET was interrupted before EOF: '+String(error?.message||error),assertRestoreSession);
    throw error;
  }
}
export async function setFileMetadata(fileId,metadata,options={}){return runGuardedFileMutation('METADATA_SET mutation',()=>setFileMetadataUnlocked(fileId,metadata,options));}

async function runPlayback(nodeId,action,duration,label,canDispatchObservedPlayback){
  const originEpoch=deviceRuntime.captureEpoch();
  let attempted=false,vetoed=false;
  const checkIntent=()=>{
    if(canDispatchObservedPlayback===undefined)return true;
    try{return canDispatchObservedPlayback()===true;}catch{return false;}
  };
  const requireIntent=()=>{
    if(!checkIntent())throw new Error('Selected sample changed before preview was sent.');
  };
  try{
    return await runFileOperation(async()=>{
      deviceRuntime.assertEpoch(originEpoch);
      requireIntent();
      await ensureFileSystemInitializedUnlocked();
      deviceRuntime.assertEpoch(originEpoch);
      const payload=new Uint8Array(12),view=new DataView(payload.buffer);
      payload[0]=TE_SYSEX_FILE_PLAYBACK;payload[1]=action;
      view.setUint16(2,nodeId);view.setUint32(8,duration);
      deviceRuntime.assertEpoch(originEpoch);
      requireIntent();
      attempted=true;
      if(canDispatchObservedPlayback===undefined)await requestFile(TE_SYSEX_FILE,payload,2000);
      else await requestObservedPlaybackStart(payload,2000,()=>{
        const allowed=checkIntent();if(!allowed)vetoed=true;return allowed;
      });
    },label,{mode:'mutation'});
  }catch(cause){
    if(attempted&&!vetoed)throw cause;
    const error=new Error(cause?.message||'Playback command was not dispatched.');
    error.cause=cause;error.code='EP_PLAYBACK_NOT_DISPATCHED';
    throw error;
  }
}
export function startPlayback(nodeId,preview=true,{canDispatchObservedPlayback}={}){return runPlayback(nodeId,TE_SYSEX_FILE_PLAYBACK_START,preview?1000:0,'FILE_PLAYBACK start',canDispatchObservedPlayback);}
export function stopPlayback(nodeId){return runPlayback(nodeId,TE_SYSEX_FILE_PLAYBACK_STOP,0,'FILE_PLAYBACK stop');}


async function getFileUnlocked(nodeId,onProgress,{reuseInitialized=false,maxRetainedBytes,assertRestoreSession}={}){
  if(maxRetainedBytes!==undefined&&(!Number.isSafeInteger(maxRetainedBytes)||maxRetainedBytes<0))throw new RangeError("Invalid FILE_GET retention limit.");
  if(reuseInitialized)await ensureFileSystemInitializedUnlocked(assertRestoreSession);
  else await initRead(undefined,assertRestoreSession);
  let streamOpened=false,streamClosed=false;
  try{
    let start;
    try{
      start=await restoreAwareRead(buildFileGetInitPayload(nodeId,0),undefined,assertRestoreSession);
    }catch(error){
      if(isRequestTimeoutError(error))markCurrentStreamUnsafe('FILE_GET init timed out after request dispatch; device read state is unknown: '+String(error?.message||error),assertRestoreSession);
      throw error;
    }
    streamOpened=true;
    if(start.rawData.length<7)throw new Error('Invalid EP-series FILE_GET init response.');
    const fileSize=u32(start.rawData,3),fileName=parseNullTerminatedString(start.rawData,7),chunks=maxRetainedBytes!==undefined&&fileSize>maxRetainedBytes?null:[];
    let done=0,page=0;
    while(done<fileSize){
      if(page>0xffff)throw new Error('EP-series FILE_GET page limit exceeded.');
      const response=await restoreAwareRead(buildFileGetDataPayload(page),undefined,assertRestoreSession);
      const chunk=validateFileGetChunk(response.rawData,page,fileSize-done);
      chunks?.push(chunk);done+=chunk.length;onProgress?.(done,fileSize);page+=1;
    }
    if(done!==fileSize)throw new Error(`Incomplete FILE_GET: received ${done} of ${fileSize} bytes.`);
    streamClosed=true;
    if(!chunks)throw Object.assign(new RangeError('FILE_GET exceeds retention limit.'),{code:'FILE_GET_RETENTION_LIMIT'});
    const data=new Uint8Array(done);let offset=0;
    for(const chunk of chunks){data.set(chunk,offset);offset+=chunk.length;}
    return{name:fileName,size:fileSize,data};
  }catch(error){
    if(streamOpened&&!streamClosed)markCurrentStreamUnsafe('FILE_GET stream was interrupted before the declared byte count: '+String(error?.message||error),assertRestoreSession);
    throw error;
  }
}

export async function getFile(nodeId,onProgress,{maxRetainedBytes}={}){return runFileOperation(()=>getFileUnlocked(nodeId,onProgress,{maxRetainedBytes}));}


export const fileTransportInternals=Object.freeze({
  runFileOperation,
  initRead,
  initFileSystem:initFileSystemUnlocked,
  listDirectory:listDirectoryUnlocked,
  listDeviceFiles:listDeviceFilesUnlocked,
  getFile:getFileUnlocked,
  putFile:putFileUnlocked,
  getFileMetadata:getMetadataByNodeId,
  setFileMetadata:setFileMetadataUnlocked
});
