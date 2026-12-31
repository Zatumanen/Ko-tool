import{
  TE_SYSEX_FILE,TE_SYSEX_FILE_CAPABILITY_READ,
  TE_SYSEX_FILE_PLAYBACK,TE_SYSEX_FILE_PLAYBACK_START,TE_SYSEX_FILE_PLAYBACK_STOP
}from './constants.js';
import{
  requestRead,requestFile,requestObservedPropertyMetadata,requestObservedSamplePutInit,requestObservedCopyRollbackDelete,requestObservedSampleMove,onConnectionChange,onUnexpectedFileTraffic,markDeviceUnsafe,isConnected,isDeviceUnsafe,isRequestTimeoutError,withStrictFirmwareDebugGuard
}from './device.js?v=20261001-1';
import{parseNullTerminatedString}from './packing.js';
import{assertWireFid,assertFileMetadata}from './coreContracts.js?v=20261008-1';
import{createFileScheduler}from './fileScheduler.js?v=20261001-1';
import{createDeviceOperationCoordinator}from './deviceOperationCoordinator.js?v=20261001-1';
import{deviceRuntime}from './deviceRuntime.js';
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

function createFileTransactionLease(){
  let active=true;
  const inFlight=new Set();
  const assertActive=()=>{
    if(!active)throw new Error('FILE transaction lease is no longer active.');
  };
  const track=operation=>(...args)=>{
    assertActive();
    const promise=Promise.resolve().then(()=>operation(...args));
    inFlight.add(promise);
    promise.then(()=>inFlight.delete(promise),()=>inFlight.delete(promise));
    return promise;
  };
  const lease=Object.freeze({
    initFileSystem:track(initFileSystemUnlocked),
    listDeviceFiles:track(async onProgress=>{await initRead();return listDeviceFilesUnlocked(onProgress);}),
    listDirectory:track(async(nodeId=0,path='/',onPage=null,onEntry=null)=>{await ensureFileSystemInitializedUnlocked();return listDirectoryUnlocked(nodeId,path,onPage,onEntry);}),
    getFileMetadata:track(async(nodeId,key=null)=>{await ensureFileSystemInitializedUnlocked();return getMetadataByNodeId(nodeId,key);}),
    getFileInfo:track(async fileId=>{await ensureFileSystemInitializedUnlocked();return getFileInfoUnlocked(fileId);}),
    getFile:track(getFileUnlocked),
    // For an already initialized strict MOVE lease: FILE_GET INIT opens its
    // own page stream, so an extra FILE_INIT before each project is redundant.
    // Callers must scope this opt-in path to verified device/firmware evidence.
    getFileInInitializedSession:track((nodeId,onProgress)=>
      getFileUnlocked(nodeId,onProgress,{reuseInitialized:true})),
    putFile:track(putFileUnlocked),
    setFileMetadata:track(setFileMetadataUnlocked),
    deleteFile:track(deleteFileUnlocked),
    moveFile:track(moveFileUnlocked)
  });
  return{
    lease,
    async close(){
      active=false;
      if(inFlight.size)await Promise.allSettled([...inFlight]);
    }
  };
}

// Recovery never exposes the ordinary transaction lease or mutating operations.
export function withSampleRecoveryRead(id,operation){
  if(typeof id!=='string'||!id.trim())throw new Error('Sample recovery requires a transaction ID.');
  return runFileOperation(async()=>{
    const context=createFileTransactionLease();
    try{
      const {listDirectory,getFileMetadata}=context.lease;
      return await operation(Object.freeze({listDirectory,getFileMetadata}));
    }finally{await context.close();}
  },'sample recovery read',{mode:'read',sampleRecoveryId:id});
}

export function withFileTransportTransaction(label,operation,{strict=false}={}){
  if(typeof operation!=='function')throw new TypeError('FILE transaction requires an operation.');
  const transactionLabel=String(label||'FILE transaction');
  return runFileOperation(async()=>{
    const context=createFileTransactionLease();
    try{
      const execute=()=>operation(context.lease);
      return strict
        ?await withStrictFirmwareDebugGuard(execute,transactionLabel)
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
async function ensureFileSystemInitializedUnlocked(){if(!getCachedChunkSize())await initFileSystemUnlocked();}


async function initFileSystemUnlocked(maxResponseLength=4*1024*1024){const response=await requestFile(TE_SYSEX_FILE,buildFileInitPayload(maxResponseLength));if(response.rawData.length<5)throw new Error('Invalid EP-series FILE_INIT response.');const chunkSize=u32(response.rawData,1);if(!chunkSize)throw new Error('EP-series returned an invalid FILE chunk size.');if(activeDeviceKey)deviceChunkSizes.set(activeDeviceKey,chunkSize);return chunkSize;}

export async function initFileSystem(maxResponseLength=4*1024*1024){return runFileOperation(()=>initFileSystemUnlocked(maxResponseLength));}
async function initRead(maxResponseLength=4*1024*1024){return initFileSystemUnlocked(maxResponseLength);}

async function getMetadataByNodeId(nodeId,key=null){
  let lastError;
  for(let attempt=0;attempt<3;attempt++){
    try{
      let page=0,text='';
      for(;;){
        if(page>0xffff)throw new Error('EP-series metadata page limit exceeded.');
        const p=buildMetadataGetPayload(nodeId,page,key);
        const response=await requestRead(TE_SYSEX_FILE,p);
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
async function* iterDirectoryEntriesUnlocked(nodeId=0,path='/',onPage=null,onEntry=null){
  let total=0;
  for(let page=0;;page++){
    if(page>0xffff)throw new Error('EP-series FILE_LIST page limit exceeded.');
    const response=await requestRead(TE_SYSEX_FILE,buildFileListPayload(page,nodeId));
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
async function listDirectoryUnlocked(nodeId=0,path='/',onPage=null,onEntry=null){
  const result=[];
  for await(const entry of iterDirectoryEntriesUnlocked(nodeId,path,onPage,onEntry))result.push(entry);
  return result;
}
export async function listDirectory(nodeId=0,path='/',onPage=null,onEntry=null){
  return runFileOperation(async()=>{
    // Preserve explicit refresh semantics for standalone directory reads.
    await initRead();
    return listDirectoryUnlocked(nodeId,path,onPage,onEntry);
  });
}


async function getFileInfoUnlocked(fileId){const response=await requestRead(TE_SYSEX_FILE,buildFileInfoPayload(fileId));return parseFileInfoResponse(response.rawData);}
export async function getFileInfo(fileId){return runFileOperation(async()=>{await ensureFileSystemInitializedUnlocked();return getFileInfoUnlocked(fileId);});}


async function putFileUnlocked({data,filename,parentId,destinationId,metadata=null,onProgress,timeout=2000,isDirectory=false,capabilities=[TE_SYSEX_FILE_CAPABILITY_READ],canDispatchObservedSamplePutInit,canDispatchObservedSamplePutData,onUnexpectedSamplePutId}){
  if(!(data instanceof Uint8Array))data=new Uint8Array(data);
  let streamOpened=false,streamClosed=false;
  try{
  if(!Number.isInteger(destinationId)||destinationId<1||destinationId>0xffff)throw new Error('Invalid EP-series destination id.');
  if(!Number.isInteger(parentId)||parentId<0||parentId>65535)throw new Error('Invalid EP-series sample parent.');
  const chunkSize=getCachedChunkSize()||await initFileSystemUnlocked();
  const byteLength=data.byteLength;
  const {maxPayload,eofPage}=planFileWrite(byteLength,chunkSize-6,'FILE_PUT');
  let init;
  try{
    const payload=buildFilePutInitPayload(destinationId,parentId,byteLength,filename,metadata,{isDirectory,capabilities});
    init=canDispatchObservedSamplePutInit===undefined
      ?await requestFile(TE_SYSEX_FILE,payload,timeout)
      :await requestObservedSamplePutInit(payload,timeout,canDispatchObservedSamplePutInit,canDispatchObservedSamplePutData);
  }catch(error){
    if(isRequestTimeoutError(error))markDeviceUnsafe('FILE_PUT init timed out after request dispatch; device write state is unknown: '+String(error?.message||error));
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
  const sendData=payload=>canDispatchObservedSamplePutInit===undefined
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
    if(streamOpened&&!streamClosed)markDeviceUnsafe('FILE_PUT stream was interrupted before EOF: '+String(error?.message||error));
    throw error;
  }
}
export async function putFile(args){return runGuardedFileMutation('FILE_PUT mutation',()=>putFileUnlocked(args));}

async function listDeviceFilesUnlocked(onProgress){const result=[];async function walk(nodeId=0,path='/'){for(let page=0;;page++){if(page>0xffff)throw new Error('EP-series FILE_LIST page limit exceeded.');const response=await requestRead(TE_SYSEX_FILE,buildFileListPayload(page,nodeId));const raw=response.rawData;if(raw.length<2)throw new Error(`Invalid FILE_LIST response for page ${page} of ${path}.`);const pageNo=u16(raw,0);if(pageNo!==page)throw new Error(`Unexpected FILE_LIST page ${pageNo}, expected ${page} for ${path}.`);if(raw.length===2)break;for(const entry of parseFileListEntries(raw.slice(2))){const full=path==='/'?'/'+entry.fileName:path+'/'+entry.fileName;const item={...entry,fileName:full};result.push(item);onProgress?.(item,result.length);if(entry.fileType==='folder')await walk(entry.nodeId,full);}}}await walk();return result;}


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

async function setFileMetadataUnlocked(fileId,metadata,{timeout=2000,canDispatchObservedProperty}={}){
  assertWireFid(fileId,{label:'METADATA_SET id'});
  assertFileMetadata(metadata);
  const chunkSize=getCachedChunkSize()||await initFileSystemUnlocked();
  const firstSet=payload=>canDispatchObservedProperty===undefined
    ?requestFile(TE_SYSEX_FILE,payload,timeout)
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
      if(isRequestTimeoutError(error))markDeviceUnsafe('Paged METADATA SET init timed out after request dispatch; device write state is unknown: '+String(error?.message||error));
      throw error;
    }
    streamOpened=true;
    let offset=0;
    for(let page=0;page<eofPage;page++){
      const end=Math.min(offset+maxPayload,data.byteLength);
      await requestFile(TE_SYSEX_FILE,buildMetadataPagedDataPayload(page,data.subarray(offset,end)),timeout);
      offset=end;
    }
    await requestFile(TE_SYSEX_FILE,buildMetadataPagedDataPayload(eofPage,new Uint8Array(0)),timeout);
    streamClosed=true;
  }catch(error){
    if(streamOpened&&!streamClosed)markDeviceUnsafe('Paged METADATA SET was interrupted before EOF: '+String(error?.message||error));
    throw error;
  }
}
export async function setFileMetadata(fileId,metadata,options={}){return runGuardedFileMutation('METADATA_SET mutation',()=>setFileMetadataUnlocked(fileId,metadata,options));}

async function runPlayback(nodeId,action,duration,label){
  const originEpoch=deviceRuntime.captureEpoch();
  let attempted=false;
  try{
    return await runFileOperation(async()=>{
      deviceRuntime.assertEpoch(originEpoch);
      await ensureFileSystemInitializedUnlocked();
      deviceRuntime.assertEpoch(originEpoch);
      const payload=new Uint8Array(12),view=new DataView(payload.buffer);
      payload[0]=TE_SYSEX_FILE_PLAYBACK;payload[1]=action;
      view.setUint16(2,nodeId);view.setUint32(8,duration);
      deviceRuntime.assertEpoch(originEpoch);
      attempted=true;
      await requestFile(TE_SYSEX_FILE,payload,2000);
    },label,{mode:'mutation'});
  }catch(cause){
    if(attempted)throw cause;
    const error=new Error(cause?.message||'Playback command was not dispatched.');
    error.cause=cause;error.code='EP_PLAYBACK_NOT_DISPATCHED';
    throw error;
  }
}
export function startPlayback(nodeId,preview=true){return runPlayback(nodeId,TE_SYSEX_FILE_PLAYBACK_START,preview?1000:0,'FILE_PLAYBACK start');}
export function stopPlayback(nodeId){return runPlayback(nodeId,TE_SYSEX_FILE_PLAYBACK_STOP,0,'FILE_PLAYBACK stop');}


async function getFileUnlocked(nodeId,onProgress,{reuseInitialized=false,maxRetainedBytes}={}){
  if(maxRetainedBytes!==undefined&&(!Number.isSafeInteger(maxRetainedBytes)||maxRetainedBytes<0))throw new RangeError("Invalid FILE_GET retention limit.");
  if(reuseInitialized)await ensureFileSystemInitializedUnlocked();
  else await initRead();
  let streamOpened=false,streamClosed=false;
  try{
    let start;
    try{
      start=await requestRead(TE_SYSEX_FILE,buildFileGetInitPayload(nodeId,0));
    }catch(error){
      if(isRequestTimeoutError(error))markDeviceUnsafe('FILE_GET init timed out after request dispatch; device read state is unknown: '+String(error?.message||error));
      throw error;
    }
    streamOpened=true;
    if(start.rawData.length<7)throw new Error('Invalid EP-series FILE_GET init response.');
    const fileSize=u32(start.rawData,3),fileName=parseNullTerminatedString(start.rawData,7),chunks=maxRetainedBytes!==undefined&&fileSize>maxRetainedBytes?null:[];
    let done=0,page=0;
    while(done<fileSize){
      if(page>0xffff)throw new Error('EP-series FILE_GET page limit exceeded.');
      const response=await requestRead(TE_SYSEX_FILE,buildFileGetDataPayload(page));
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
    if(streamOpened&&!streamClosed)markDeviceUnsafe('FILE_GET stream was interrupted before the declared byte count: '+String(error?.message||error));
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
