import{IDENTITY_SYSEX,TE_SYSEX_GREET,TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_PUT,TE_SYSEX_FILE_GET,TE_SYSEX_FILE_LIST,TE_SYSEX_FILE_PLAYBACK,TE_SYSEX_FILE_PLAYBACK_START,TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_SET,TE_SYSEX_FILE_METADATA_GET,TE_SYSEX_FILE_METADATA_SET_PAGED,TE_SYSEX_FILE_METADATA_SET_PAGED_TYPE_INIT,TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_MOVED,TE_SYSEX_FILE_EVENT_METADATA_UPDATED,TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_DELETED,TE_SYSEX_FILE_EVENT_FILE_MOVED,STATUS_OK}from './constants.js';
import{parseIdentityResponse,isSupportedEpSku,isDiscoverableEpIdentitySku,buildTeSysex,parseTeSysex}from './sysex.js';
import{metadataStringToObject,parseNullTerminatedString}from './packing.js';
import{isObservedSamplePutInitPayload,isObservedSamplePutDataPayload,readU16,readU32}from './fileProtocol.js?v=20261001-1';
import{assertDeviceIdentity,assertFileMetadata}from './coreContracts.js?v=20261008-1';
import{assessEpFirmwareCompatibility}from './deviceCompatibilityMatrix.js?v=20261008-1';
import{dispatchDeviceRuntimeEvent,getDeviceRuntimeSnapshot,onDeviceRuntimeChange,deviceRuntime}from './deviceRuntime.js';
import{createMidiEventObserver}from './midiEvents.js';
import{recoveryConnectionIdentity}from './deviceRuntimeState.js';
import{createRecoveryIdentityProof,readLiveRecoveryIdentityProof}from './recoveryIdentityProof.js';

let input=null,output=null,identityCode=0,initialized=false,deviceInfo=null,midiAccess=null,connectingPromise=null;
let deviceUnsafe=false,deviceUnsafeReason='';
let strictFirmwareDebugDepth=0,strictFirmwareDebugLabel='guarded FILE transaction',strictRestoreGuard;
const currentStrictScope=()=>{try{strictRestoreGuard?.();return true;}catch{return false;}};
let firmwareDebugSequence=0,lastFirmwareDebugText='',lastFirmwareDebugAt=0;
const FIRMWARE_DEBUG_PREFLIGHT_MS=1200,FIRMWARE_DEBUG_GRACE_MS=2500;
const listeners=new Map(),pending=new Map(),connectionListeners=new Set(),fileEventListeners=new Set(),midiActivityListeners=new Set(),unexpectedFileTrafficListeners=new Set();
const recentlyExpiredRequestIds=new Map();
const LATE_RESPONSE_TTL_MS=5000;
function validateFirmware(sku,metadata){
  const version=String(metadata?.os_version||'');
  const compatibility=assessEpFirmwareCompatibility(sku,version);
  if(!compatibility.supported)
    throw new Error(compatibility.reason||'EP-series firmware version could not be verified.');
}

export function parseFirmwareDebugFrame(bytes){
  const data=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes||[]);
  if(data.length<7||data[0]!==0xF0||data[1]!==0x00||data[2]!==0x20||data[3]!==0x76||data[5]!==0x33||data.at(-1)!==0xF7)return null;
  return new TextDecoder().decode(data.slice(6,-1)).trim()||'unknown firmware debug frame';
}

const eventU16=(data,offset)=>(data[offset]<<8)|data[offset+1];
const eventU32=(data,offset)=>((data[offset]<<24)|(data[offset+1]<<16)|(data[offset+2]<<8)|data[offset+3])>>>0;
export function parseFileEvent(type,data=new Uint8Array()){
  const bytes=data instanceof Uint8Array?data:new Uint8Array(data||[]);
  switch(type){
    case TE_SYSEX_FILE_EVENT_FILE_ADDED:
    case TE_SYSEX_FILE_EVENT_FILE_UPDATED:
      if(bytes.length<8)throw new Error('Invalid EP-series FILE_ADDED/UPDATED event.');
      return{nodeId:eventU16(bytes,0),parentId:eventU16(bytes,2),fileSize:eventU32(bytes,4),name:parseNullTerminatedString(bytes,8)};
    case TE_SYSEX_FILE_EVENT_FILE_DELETED:
      if(bytes.length<2)throw new Error('Invalid EP-series FILE_DELETED event.');
      return{nodeId:eventU16(bytes,0)};
    case TE_SYSEX_FILE_EVENT_METADATA_UPDATED:{
      if(bytes.length<3)throw new Error('Invalid EP-series METADATA_UPDATED event.');
      const json=parseNullTerminatedString(bytes,2);
      return{nodeId:eventU16(bytes,0),metadata:assertFileMetadata(JSON.parse(json),'FILE event metadata')};
    }
    case TE_SYSEX_FILE_EVENT_FILE_MOVED:
      if(bytes.length<6)throw new Error('Invalid EP-series FILE_MOVED event.');
      return{oldNodeId:eventU16(bytes,0),parentId:eventU16(bytes,2),nodeId:eventU16(bytes,4)};
    default:return null;
  }
}

function notifyConnection(){
  const state={
    connected:isConnected(),
    unsafe:deviceUnsafe,
    unsafeReason:deviceUnsafeReason,
    device:deviceInfo?{...deviceInfo,deviceKey:output?.id||deviceInfo.metadata?.serialNumber||deviceInfo.metadata?.serial||null}:null
  };
  for(const listener of connectionListeners){try{listener(state);}catch(error){console.warn('EP connection listener failed',error)}}
}
function notifyMidiActivity(direction,detail={}){
  for(const listener of midiActivityListeners){try{listener({direction,...detail});}catch(error){console.warn('EP MIDI activity listener failed',error)}}
}
function rememberExpiredRequest(requestId){
  const now=Date.now();
  for(const[id,expiresAt]of recentlyExpiredRequestIds)if(expiresAt<=now)recentlyExpiredRequestIds.delete(id);
  recentlyExpiredRequestIds.set(Number(requestId)||0,now+LATE_RESPONSE_TTL_MS);
}
function consumeExpiredRequest(requestId){
  const id=Number(requestId)||0,expiresAt=recentlyExpiredRequestIds.get(id)||0;
  if(!expiresAt)return false;
  recentlyExpiredRequestIds.delete(id);
  return expiresAt>Date.now();
}
function notifyUnexpectedFileTraffic(detail={}){
  const event={...detail,at:Date.now()};
  for(const listener of unexpectedFileTrafficListeners){try{listener(event);}catch(error){console.warn('EP unexpected FILE traffic listener failed',error)}}
}

function handleMidiStateChange(){
  if(initialized){
    if(input?.state==='disconnected'||output?.state==='disconnected')disconnectEp133();
    return;
  }
  if(connectingPromise)return;
  const ports=[...(midiAccess?.inputs?.values?.()||[]),...(midiAccess?.outputs?.values?.()||[])];
  if(!ports.some(port=>port.state==='connected'))return;
  connectEp133().catch(()=>{});
}

function onMessage(inputPort,event,listenerEpoch,listener){
  const data=new Uint8Array(event.data||[]);
  if(data[0]!==0xF0){
    if(listeners.get(inputPort)!==listener)return;
    midiEventObserver.receive({port:inputPort,epoch:listenerEpoch,data,timestamp:event.timeStamp});
    return;
  }
  const debugText=parseFirmwareDebugFrame(data);
  if(debugText){
    firmwareDebugSequence+=1;
    lastFirmwareDebugText=debugText;
    lastFirmwareDebugAt=Date.now();
    console.warn('EP firmware/debug SysEx:',debugText);
    if(currentStrictScope()){
      if(strictFirmwareDebugDepth>0)publishRuntimeEvent({type:'FIRMWARE_DEBUG_DETECTED',connectionEpoch,reason:'Firmware debug SysEx during '+strictFirmwareDebugLabel+': '+debugText});
      if(strictFirmwareDebugDepth>0)enterUnsafeState('Firmware debug SysEx during '+strictFirmwareDebugLabel+': '+debugText);
    }
    return;
  }
  if(data[1]===0x7E){
    const p=pending.get(0);
    if(p?.identityWait){pending.delete(0);p.resolve({kind:'identity',data,inputPort});}
    return;
  }
  const msg=parseTeSysex(data);
  if(!msg)return;
  notifyMidiActivity('rx',{command:msg.command,requestId:msg.requestId});
  const fileEventTypes=new Set([TE_SYSEX_FILE_EVENT_METADATA_UPDATED,TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_DELETED,TE_SYSEX_FILE_EVENT_FILE_MOVED]);
  const eventType=msg.command===TE_SYSEX_FILE?msg.rawData?.[0]:undefined;
  if(msg.command===TE_SYSEX_FILE&&!msg.hasRequestId&&fileEventTypes.has(eventType)&&!pending.has(msg.requestId)){
    const rawData=msg.rawData.slice(1);
    let parsed=null;
    try{parsed=parseFileEvent(eventType,rawData);}catch(error){console.warn('EP file event parse failed',error);}
    if(parsed)for(const listener of fileEventListeners){try{listener({type:eventType,data:parsed,rawData,inputPort});}catch(error){console.warn('EP file event listener failed',error)}}
    return;
  }
  const p=pending.get(msg.requestId);
  if(p){
    if(p.inputPort&&p.inputPort!==inputPort)return;
    pending.delete(msg.requestId);
    p.resolve(msg);
  }else if(msg.command===TE_SYSEX_FILE&&!msg.isRequest){
    if(consumeExpiredRequest(msg.requestId))return;
    notifyUnexpectedFileTraffic({requestId:msg.requestId,status:msg.status,rawData:msg.rawData.slice(),inputPort});
  }
}

function stopListeners(){
  for(const[port,fn]of listeners)port.removeEventListener('midimessage',fn);
  listeners.clear();
}

function startListeners(inputs){
  stopListeners();
  for(const port of inputs){
    const epoch=connectionEpoch;
    const fn=e=>onMessage(port,e,epoch,fn);
    port.addEventListener('midimessage',fn);
    listeners.set(port,fn);
  }
}

function waitForIdentity(timeout=2000){
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{pending.delete(0);reject(new Error('EP-series identity timeout'));},timeout);
    pending.set(0,{
      identityWait:true,
      resolve:v=>{clearTimeout(timer);pending.delete(0);resolve(v);},
      reject:error=>{clearTimeout(timer);pending.delete(0);reject(error);}
    });
  });
}

let requestQueue=Promise.resolve();
let connectionEpoch=0;
const midiEventObserver=createMidiEventObserver({getContext:()=>{
  const state=getDeviceRuntimeSnapshot(),device=state.connection?.device;
  const firmware=String(deviceInfo?.metadata?.os_version||deviceInfo?.metadata?.sw_version||'');
  if(!isConnected()||input?.state!=='connected'||output?.state!=='connected'||
    !isSupportedEpSku(deviceInfo?.sku)||state.connection?.status!=='connected'||
    state.connection.epoch!==connectionEpoch||!device?.identityVerified||
    device.sku!==deviceInfo.sku||device.firmware!==firmware||
    state.ownership?.status!=='owned'||state.safety?.status!=='safe'||!state.recovery?.hydrated)return null;
  return{input,output,connectionEpoch,model:deviceInfo.sku,firmware};
}});
onDeviceRuntimeChange(()=>midiEventObserver.sync());
// Batches contain only received standard MIDI; session is an opaque local counter, not a port/serial token.
export function subscribeMidiEvents(onEvents,options){return midiEventObserver.subscribe(onEvents,options);}
const deviceRuntimeSummary=device=>Object.freeze({sku:String(device?.sku||''),firmware:String(device?.metadata?.os_version||device?.metadata?.sw_version||''),deviceKey:output?.id||null,identityVerified:true,recoveryProofAvailable:!!readLiveRecoveryIdentityProof(device)});
function publishRuntimeEvent(event){
  try{return dispatchDeviceRuntimeEvent(event);}
  catch(error){console.warn('EP runtime event rejected',event?.type,error);return null;}
}

function unsafeError(){
  return new Error('EP-series FILE safety lock is active. Power-cycle the device, then reload this page before sending more FILE traffic. '+deviceUnsafeReason);
}

function enterUnsafeState(reason){
  if(deviceUnsafe)return;
  const runtimeEpoch=connectionEpoch;
  deviceUnsafe=true;
  deviceUnsafeReason=String(reason||'Unknown EP-series FILE session failure.');
  publishRuntimeEvent({type:'DEVICE_MARKED_UNSAFE',connectionEpoch:runtimeEpoch,reason:deviceUnsafeReason});
  connectionEpoch+=1;
  requestQueue=Promise.resolve();
  for(const p of pending.values()){
    try{p.reject?.(unsafeError());}catch{}
  }
  pending.clear();
  recentlyExpiredRequestIds.clear();
  notifyConnection();
}

export function isDeviceUnsafe(){return deviceUnsafe;}
export function markDeviceUnsafe(reason){enterUnsafeState(reason);}
export function isRequestTimeoutError(error){return error?.code==='EP_SERIES_TIMEOUT'||error?.name==='EPSeriesTimeoutError';}
export async function passiveFirmwareDebugPreflight(duration=FIRMWARE_DEBUG_PREFLIGHT_MS,label='guarded FILE transaction',assertRestoreSession){
  assertRestoreSession?.();
  if(deviceUnsafe)throw unsafeError();
  if(!initialized||!input||!output)throw new Error('EP-series device is not connected.');
  const epoch=connectionEpoch;
  const wait=Math.max(0,Number(duration)||0);
  const startedAt=Date.now();
  const sequence=firmwareDebugSequence;
  if(lastFirmwareDebugAt&&startedAt-lastFirmwareDebugAt<=wait){
    enterUnsafeState('Firmware debug SysEx was already active before '+String(label||'guarded FILE transaction')+': '+lastFirmwareDebugText);
    throw unsafeError();
  }
  if(wait)await new Promise(resolve=>setTimeout(resolve,wait));
  assertRestoreSession?.();
  if(deviceUnsafe)throw unsafeError();
  if(firmwareDebugSequence!==sequence){
    enterUnsafeState('Firmware debug SysEx detected during passive preflight for '+String(label||'guarded FILE transaction')+': '+lastFirmwareDebugText);
    throw unsafeError();
  }
  if(epoch!==connectionEpoch||!isConnected())throw new Error('EP-series connection changed during FILE preflight.');
}

export async function withStrictFirmwareDebugGuard(operation,label='guarded FILE transaction',{preflightMs=FIRMWARE_DEBUG_PREFLIGHT_MS,assertRestoreSession}={}){
  if(typeof operation!=='function')throw new TypeError('Strict firmware debug guard requires an operation.');
  const normalizedLabel=String(label||'guarded FILE transaction');
  if(strictFirmwareDebugDepth===0&&preflightMs>0)await passiveFirmwareDebugPreflight(preflightMs,normalizedLabel,assertRestoreSession);
  assertRestoreSession?.();
  const previousLabel=strictFirmwareDebugLabel,previousRestoreGuard=strictRestoreGuard;
  strictRestoreGuard=assertRestoreSession;
  strictFirmwareDebugDepth+=1;
  strictFirmwareDebugLabel=normalizedLabel;
  try{return await operation();}
  finally{
    strictFirmwareDebugDepth=Math.max(0,strictFirmwareDebugDepth-1);
    strictFirmwareDebugLabel=previousLabel;
    strictRestoreGuard=previousRestoreGuard;
  }
}

export function formatDeviceRejection(response){
  const status=Number(response?.status);
  const raw=response?.rawData instanceof Uint8Array?response.rawData:new Uint8Array(response?.rawData||[]);
  const reason=raw.length?parseNullTerminatedString(raw,0).trim():'';
  return reason
    ? `EP-series device returned status ${status}: ${reason}`
    : `EP-series device returned status ${status}`;
}

async function sendRequest(command,payload=new Uint8Array(),timeout=2000,canDispatch,dispatchVetoMessage){
  if(deviceUnsafe)throw unsafeError();
  // Do not queue FILE intents raised before GREET verified this session.
  if(command===TE_SYSEX_FILE&&!initialized)throw new Error('EP-series device is not connected.');
  const epoch=connectionEpoch,requestRestoreGuard=strictRestoreGuard;
  const task=requestQueue.then(async()=>{
    if(deviceUnsafe)throw unsafeError();
    if(epoch!==connectionEpoch||!output||!input)throw new Error('EP-series device is not connected.');
    const frame=buildTeSysex(command,payload,identityCode,output.id);
    return new Promise((resolve,reject)=>{
      let settled=false;
      const finishReject=error=>{
        if(settled)return;
        settled=true;
        clearTimeout(timer);
        pending.delete(frame.id);
        reject(error);
      };
      const finishResolve=value=>{
        if(settled)return;
        settled=true;
        clearTimeout(timer);
        pending.delete(frame.id);
        resolve(value);
      };
      const timer=setTimeout(async()=>{
        const error=new Error(`EP-series request timeout (command ${command})`);
        error.name='EPSeriesTimeoutError';
        error.code='EP_SERIES_TIMEOUT';
        rememberExpiredRequest(frame.id);
        if(strictFirmwareDebugDepth>0){
          pending.delete(frame.id);
          const sequence=firmwareDebugSequence;
          await new Promise(resolve=>setTimeout(resolve,FIRMWARE_DEBUG_GRACE_MS));
          if(settled)return;
          try{requestRestoreGuard?.();}catch(stale){finishReject(stale);return;}
          if(deviceUnsafe){
            finishReject(unsafeError());
            return;
          }
          if(firmwareDebugSequence!==sequence){
            enterUnsafeState('Firmware debug SysEx started after request timeout during '+strictFirmwareDebugLabel+': '+lastFirmwareDebugText);
            finishReject(unsafeError());
            return;
          }
        }
        finishReject(error);
      },timeout);
      pending.set(frame.id,{
        inputPort:input,
        reject:finishReject,
        resolve:v=>{
          if(v.status!==STATUS_OK)finishReject(new Error(formatDeviceRejection(v)));
          else finishResolve(v);
        }
      });
      try{
        if(canDispatch){
          // No async work or observer callback between this local veto and native send.
          if(canDispatch()!==true)throw new Error(dispatchVetoMessage);
          output.send(frame.bytes);
          notifyMidiActivity('tx',{command,requestId:frame.id});
        }else{
          notifyMidiActivity('tx',{command,requestId:frame.id});
          output.send(frame.bytes);
        }
      }catch(error){
        finishReject(error);
      }
    });
  });
  requestQueue=task.catch(()=>{});
  return task;
}

export async function connectEp133(){
  if(deviceUnsafe)throw unsafeError();
  if(initialized){
    if(input?.state==='connected'&&output?.state==='connected')return{...getConnectedDeviceInfo(),input,output};
    disconnectEp133();
  }
  if(connectingPromise)return connectingPromise;
  publishRuntimeEvent({type:'CONNECT_STARTED'});
  connectingPromise=(async()=>{
  if(!navigator.requestMIDIAccess)throw new Error('Web MIDI is not supported by this browser.');
  const access=midiAccess||await navigator.requestMIDIAccess({sysex:true});
  midiAccess=access;
  midiAccess.onstatechange=handleMidiStateChange;
  const inputs=[...access.inputs.values()];
  const outputs=[...access.outputs.values()];
  if(!outputs.length||!inputs.length)throw new Error('No MIDI ports found. Connect an EP-series device by USB and try again.');
  startListeners(inputs);
  let found=null;
  for(const out of outputs){
    if(deviceUnsafe)throw unsafeError();
    try{
      const identityPromise=waitForIdentity();
      out.send(IDENTITY_SYSEX);
      const identity=await Promise.race([identityPromise,new Promise(r=>setTimeout(()=>r(null),2200))]);
      if(identity){
        const parsed=parseIdentityResponse(identity.data);
        if(parsed&&isDiscoverableEpIdentitySku(parsed.sku)){found={out,parsed,input:identity.inputPort};break;}
      }
    }catch{}
  }
  if(!found){
    stopListeners();
    throw new Error('Supported EP-series device was not found on the available MIDI ports. Supported models: EP-133 (64/128 MB), EP-40, EP-1320.');
  }
  output=found.out;
  input=found.input;
  identityCode=found.parsed.midiId;
  const greet=await sendRequest(TE_SYSEX_GREET);
  if(!greet||greet.status!==STATUS_OK)throw new Error('EP-series GREET failed.');
  identityCode=greet.identityCode;
  const greetText=new TextDecoder().decode(greet.rawData);
  const metadata=assertFileMetadata(
    metadataStringToObject(greetText),
    'device GREET metadata'
  );
  const baseSku=String(metadata?.base_sku||'').toUpperCase();
  const identitySku=found.parsed.sku;
  // TE032AS002 is an observed EP-133 identity variant, NOT a separately
  // hardware-verified SKU. Only its GREET base_sku=TE032AS001 may select
  // the verified EP-133 profile. Other/missing base_sku stays AS002 and
  // therefore has no registry-backed write capabilities.
  if(identitySku!=='TE032AS002'&&baseSku&&baseSku!==identitySku)
    throw new Error('EP-series GREET base SKU conflicts with MIDI identity.');
  const effectiveSku=identitySku==='TE032AS002'&&baseSku==='TE032AS001'
    ?baseSku:identitySku;
  const identity=assertDeviceIdentity({
    sku:effectiveSku,firmware:metadata?.os_version||'',midiId:found.parsed.midiId
  });
  if(identity.sku==='TE032AS002'){
    // Accept read-only discovery for unconfirmed base_sku, while enforcing
    // the conservative EP-133 firmware floor. Do not alias capability evidence.
    validateFirmware('TE032AS001',metadata);
  }else validateFirmware(identity.sku,metadata);
  const verifiedInfo={sku:identity.sku,identitySku:found.parsed.sku,baseSku:baseSku||null,metadata};
  const originEpoch=connectionEpoch,originInput=input,originOutput=output;
  const {ownership,operation}=getDeviceRuntimeSnapshot();
  const assertOrigin=()=>{
    const now=getDeviceRuntimeSnapshot();
    if(deviceUnsafe||connectionEpoch!==originEpoch||input!==originInput||output!==originOutput||
      input?.state!=='connected'||output?.state!=='connected'||
      now.connection.status!=='connecting'||now.ownership.status!==ownership.status||
      now.ownership.generation!==ownership.generation||now.operation.generation!==operation.generation)
      throw new Error('EP-series connection or ownership changed during recovery identity check.');
  };
  let recoveryIdentityProof=null;
  // No FILE request may be queued until the asynchronous proof has settled.
  // Missing/ambiguous GREET fields or unavailable native SHA-256 leave this
  // otherwise supported device connected read-only, not silently trusted.
  try{
    // A replacement-character decode can collapse different malformed raw
    // serial byte strings. Discovery retains its existing tolerant decode;
    // only a complete, strictly decoded GREET can issue write authority.
    const exactGreetText=new TextDecoder('utf-8',{fatal:true}).decode(greet.rawData);
    recoveryIdentityProof=await createRecoveryIdentityProof(verifiedInfo,{greetText:exactGreetText,assertOrigin});
  }catch{assertOrigin();}
  assertOrigin();
  initialized=true;
  deviceInfo={...verifiedInfo,recoveryIdentityProof};
  publishRuntimeEvent({type:'DEVICE_CONNECTED',connectionEpoch,device:deviceRuntimeSummary(deviceInfo),
    recoveryIdentity:recoveryConnectionIdentity(deviceInfo)});
  notifyConnection();
  return{...deviceInfo,input,output};
  })();
  try{return await connectingPromise;}
  catch(error){
    const reason=String(error?.message||error);
    if(input||output||listeners.size)disconnectEp133(reason);
    else publishRuntimeEvent({type:'DEVICE_DISCONNECTED',connectionEpoch,reason});
    throw error;
  }finally{connectingPromise=null;}
}

export function disconnectEp133(reason='device disconnected'){
  connectionEpoch+=1;
  requestQueue=Promise.resolve();
  stopListeners();
  for(const p of pending.values())p.reject?.(new Error('Disconnected'));
  pending.clear();
  recentlyExpiredRequestIds.clear();
  input=null;output=null;initialized=false;identityCode=0;deviceInfo=null;
  publishRuntimeEvent({type:'DEVICE_DISCONNECTED',connectionEpoch,reason});
  notifyConnection();
}

export function isConnected(){return !deviceUnsafe&&initialized&&!!input&&!!output;}

const READ_SUBCOMMANDS=new Set([TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_LIST,TE_SYSEX_FILE_GET,TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_INFO]);
const WRITE_SUBCOMMANDS=new Set([TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_PUT,TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_PLAYBACK,TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE_MOVED]);

function requestReadWithGuard(command,payload,timeout,assertOrigin,dispatchVetoMessage='Restore readback session changed before dispatch.'){
  if(command!==TE_SYSEX_FILE)return Promise.reject(new Error(`EP-series read-only command rejected: ${command}`));
  const subcommand=payload[0];
  if(!READ_SUBCOMMANDS.has(subcommand))return Promise.reject(new Error(`EP-series read-only FILE subcommand rejected: ${subcommand}`));
  if(subcommand===TE_SYSEX_FILE_METADATA&&payload[1]!==TE_SYSEX_FILE_METADATA_GET)return Promise.reject(new Error(`EP-series read-only METADATA subcommand rejected: ${payload[1]}`));
  if(assertOrigin)return sendRequest(command,payload,timeout,()=>{assertOrigin();return true;},dispatchVetoMessage);
  return sendRequest(command,payload,timeout);
}
export function requestRead(command,payload=new Uint8Array(),timeout=2000){
  return requestReadWithGuard(command,payload,timeout);
}
export function requestSessionBoundRestoreRead(payload,timeout,assertRestoreSession){
  if(typeof assertRestoreSession!=='function')return Promise.reject(new Error('Restore FILE readback requires an originating session guard.'));
  return requestReadWithGuard(TE_SYSEX_FILE,payload,timeout,assertRestoreSession);
}

// Sample Recovery only uses FILE_INIT, FILE_LIST and METADATA_GET. Even
// another read command is outside its two-method scoped capability.
export function requestSessionBoundRecoveryRead(payload,timeout,assertRecoveryOrigin){
  const subcommand=payload?.[0];
  const allowed=subcommand===TE_SYSEX_FILE_INIT||subcommand===TE_SYSEX_FILE_LIST||
    (subcommand===TE_SYSEX_FILE_METADATA&&payload[1]===TE_SYSEX_FILE_METADATA_GET);
  if(!allowed||typeof assertRecoveryOrigin!=='function')
    return Promise.reject(new Error('Sample recovery read-only session guard requires INIT, LIST or METADATA GET.'));
  return requestReadWithGuard(TE_SYSEX_FILE,payload,timeout,assertRecoveryOrigin,
    'Sample recovery read origin changed before dispatch.');
}

function requestFileWithGuard(command,payload,timeout,canDispatch,dispatchVetoMessage){
  if(command!==TE_SYSEX_FILE)return Promise.reject(new Error(`EP-series FILE command rejected: ${command}`));
  const subcommand=payload[0];
  if(!WRITE_SUBCOMMANDS.has(subcommand))return Promise.reject(new Error(`EP-series unsupported FILE subcommand: ${subcommand}`));
  if(subcommand===TE_SYSEX_FILE_METADATA&&payload[1]!==TE_SYSEX_FILE_METADATA_SET&&payload[1]!==TE_SYSEX_FILE_METADATA_SET_PAGED)return Promise.reject(new Error(`EP-series write METADATA subcommand rejected: ${payload[1]}`));
  // An unverified GREET base_sku may browse via FILE_INIT and read commands,
  // but must never send FILE_PUT, METADATA_SET, DELETE, MOVE or PLAYBACK.
  if(deviceInfo&&!isSupportedEpSku(deviceInfo.sku)&&subcommand!==TE_SYSEX_FILE_INIT)
    return Promise.reject(new Error('EP identity '+deviceInfo.identitySku+' has no verified base_sku; FILE writes are disabled.'));
  if(!initialized)return Promise.reject(new Error('EP-series device is not connected.'));
  if(subcommand!==TE_SYSEX_FILE_INIT){
    const proof=readLiveRecoveryIdentityProof(deviceInfo);
    if(!proof)return Promise.reject(new Error('Verified EP recovery identity is unavailable. FILE writes are disabled.'));
    const opening=getDeviceRuntimeSnapshot();
    const check=()=>{
      const current=getDeviceRuntimeSnapshot();
      try{deviceRuntime.assertRecoveryBinding(proof.bindingDigest,proof.unitDigest);}catch{return false;}
      return readLiveRecoveryIdentityProof(deviceInfo)===proof&&
        current.connection.status==='connected'&&current.connection.epoch===connectionEpoch&&current.connection.epoch===opening.connection.epoch&&
        current.connection.device?.recoveryProofAvailable===true&&current.connection.device.sku===proof.sku&&
        current.connection.device.firmware===proof.firmware&&current.ownership.status==='owned'&&
        current.ownership.generation===opening.ownership.generation&&
        current.operation.generation===opening.operation.generation&&current.operation.active?.id===opening.operation.active?.id&&
        current.recovery.hydrated===true&&current.safety.status==='safe';
    };
    if(!check())return Promise.reject(new Error('EP recovery identity or FILE authority is blocked. FILE writes are disabled.'));
    // Keep an existing native slot/session veto conjunctive and synchronous.
    // The durable scan and proof must still authorize this exact owner/lease
    // immediately before native send, not only when the request was queued.
    return sendRequest(command,payload,timeout,()=>{
      if(!check())throw new Error('EP recovery identity or FILE authority changed before dispatch.');
      if(canDispatch&&canDispatch()!==true)return false;
      return check();
    },dispatchVetoMessage||'EP recovery identity changed before FILE dispatch.');
  }
  return sendRequest(command,payload,timeout,canDispatch,dispatchVetoMessage);
}
export function requestFile(command,payload=new Uint8Array(),timeout=2000){
  return requestFileWithGuard(command,payload,timeout);
}
// A legacy restore may send only the same PUT/SET/INIT frames as the ordinary upload.
export function requestSessionBoundRestoreFile(payload,timeout,assertRestoreSession){
  const subcommand=payload?.[0];
  const allowed=subcommand===TE_SYSEX_FILE_INIT||subcommand===TE_SYSEX_FILE_PUT||
    (subcommand===TE_SYSEX_FILE_METADATA&&
      (payload[1]===TE_SYSEX_FILE_METADATA_SET||payload[1]===TE_SYSEX_FILE_METADATA_SET_PAGED));
  if(!allowed||typeof assertRestoreSession!=='function')
    return Promise.reject(new Error('Restore FILE session guard requires an existing upload frame.'));
  return requestFileWithGuard(TE_SYSEX_FILE,payload,timeout,()=>{assertRestoreSession();return true;},
    'Restore FILE session changed before dispatch.');
}

export function requestObservedPropertyMetadata(payload,timeout,canDispatchObservedProperty){
  const firstSet=payload?.[0]===TE_SYSEX_FILE_METADATA&&
    (payload[1]===TE_SYSEX_FILE_METADATA_SET||
      (payload[1]===TE_SYSEX_FILE_METADATA_SET_PAGED&&payload[2]===TE_SYSEX_FILE_METADATA_SET_PAGED_TYPE_INIT));
  if(!firstSet||typeof canDispatchObservedProperty!=='function')
    return Promise.reject(new Error('Observed sample guard requires a first metadata SET request.'));
  return requestFileWithGuard(TE_SYSEX_FILE,payload,timeout,canDispatchObservedProperty,
    'Sample in this slot changed before the property write was sent.');
}
// The controller may veto only the native sample PUT INIT, not arbitrary FILE traffic.
export async function requestObservedSamplePutInit(payload,timeout,canDispatchObservedSamplePutInit,canDispatchObservedSamplePutData){
  if(!isObservedSamplePutInitPayload(payload)||typeof canDispatchObservedSamplePutInit!=='function'||typeof canDispatchObservedSamplePutData!=='function')
    throw new Error('Observed sample upload guard requires a sample FILE_PUT INIT request and continuation authority.');
  // The caller's typed array can change while the native queue awaits. Admit
  // and send an immutable byte snapshot, never re-read its mutable header.
  const admitted=payload.slice();
  const epoch=connectionEpoch,requestedId=readU16(admitted,3),total=readU32(admitted,7);
  const init=await requestFileWithGuard(TE_SYSEX_FILE,admitted,timeout,canDispatchObservedSamplePutInit,
    'Sample destination changed before FILE_PUT INIT was sent.');
  // Supply an operation-scoped continuation, not a publicly callable raw DATA
  // helper. It cannot authorize a different INIT, FID, epoch or page sequence.
  if(init.rawData.length<2||readU16(init.rawData,0)!==requestedId)return init;
  let open=true,pendingPage=false,page=0,remaining=total;
  const sendObservedSamplePutData=async(bytes,pageTimeout)=>{
    const count=bytes?.length-4;
    if(!open||pendingPage||epoch!==connectionEpoch||!isObservedSamplePutDataPayload(bytes)||
      readU16(bytes,2)!==page||count>remaining||(count===0&&remaining!==0)){
      open=false;throw new Error('Observed sample FILE_PUT continuation is no longer valid.');
    }
    const admittedPage=bytes.slice();
    pendingPage=true;
    try{
      const reply=await requestFileWithGuard(TE_SYSEX_FILE,admittedPage,pageTimeout,
        ()=>open&&epoch===connectionEpoch&&canDispatchObservedSamplePutData()===true,
        'Sample destination changed before FILE_PUT DATA or EOF was sent.');
      remaining-=count;page++;
      if(count===0)open=false;
      return reply;
    }catch(error){open=false;throw error;}
    finally{pendingPage=false;}
  };
  return{...init,sendObservedSamplePutData};
}
export function requestObservedPlaybackStart(payload,timeout,canDispatchObservedPlayback){
  if(payload?.[0]!==TE_SYSEX_FILE_PLAYBACK||payload[1]!==TE_SYSEX_FILE_PLAYBACK_START||payload.length!==12||typeof canDispatchObservedPlayback!=='function')
    return Promise.reject(new Error('Observed preview guard requires an exact FILE_PLAYBACK START request.'));
  return requestFileWithGuard(TE_SYSEX_FILE,payload,timeout,canDispatchObservedPlayback,
    'Selected sample changed before preview was sent.');
}
export function requestObservedCopyRollbackDelete(payload,timeout,canDispatchObservedCopyRollback){
  if(payload?.[0]!==TE_SYSEX_FILE_DELETE||payload.length!==3||typeof canDispatchObservedCopyRollback!=='function')
    return Promise.reject(new Error('Observed COPY rollback guard requires an exact FILE_DELETE request.'));
  return requestFileWithGuard(TE_SYSEX_FILE,payload,timeout,canDispatchObservedCopyRollback,
    'Copy rollback target changed before DELETE was sent.');
}

export function requestObservedSampleMove(payload,timeout,canDispatchObservedMove){
  if(payload?.[0]!==TE_SYSEX_FILE_MOVED||payload.length!==7||typeof canDispatchObservedMove!=='function')
    return Promise.reject(new Error('Observed sample MOVE guard requires an exact FILE_MOVE request.'));
  return requestFileWithGuard(TE_SYSEX_FILE,payload,timeout,canDispatchObservedMove,
    'Sample MOVE source, destination or authority changed before dispatch.');
}

export function getMidiPorts(){return{input,output};}
export function getConnectedDeviceInfo(){
  if(!deviceInfo)return null;
  return{
    sku:deviceInfo.sku,
    identitySku:deviceInfo.identitySku,
    baseSku:deviceInfo.baseSku,
    metadata:{...(deviceInfo.metadata||{})},
    recoveryIdentityProof:deviceInfo.recoveryIdentityProof||null
  };
}
export function getDeviceSessionToken(){
  if(!isConnected())return null;
  const serial=deviceInfo?.metadata?.serialNumber||deviceInfo?.metadata?.serial||'';
  return [connectionEpoch,output?.id||'',input?.id||'',deviceInfo?.sku||'',serial].join(':');
}

export function onFileEvent(listener){
  if(typeof listener!=='function')return()=>{};
  fileEventListeners.add(listener);
  return()=>fileEventListeners.delete(listener);
}
export function waitForFileEvent(predicate,{timeout=500}={}){
  if(typeof predicate!=='function')return Promise.resolve(null);
  return new Promise(resolve=>{
    let settled=false;
    const finish=value=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      fileEventListeners.delete(listener);
      resolve(value);
    };
    const listener=event=>{
      let matches=false;
      try{matches=!!predicate(event);}catch(error){console.warn('EP file event predicate failed',error)}
      if(matches)finish(event);
    };
    const timer=setTimeout(()=>finish(null),Math.max(0,Number(timeout)||0));
    fileEventListeners.add(listener);
  });
}

export function onMidiActivity(listener){
  if(typeof listener!=='function')return()=>{};
  midiActivityListeners.add(listener);
  return()=>midiActivityListeners.delete(listener);
}
export function onUnexpectedFileTraffic(listener){
  if(typeof listener!=='function')return()=>{};
  unexpectedFileTrafficListeners.add(listener);
  return()=>unexpectedFileTrafficListeners.delete(listener);
}

export function onConnectionChange(listener){
  if(typeof listener!=='function')return()=>{};
  connectionListeners.add(listener);
  try{listener({connected:isConnected(),unsafe:deviceUnsafe,unsafeReason:deviceUnsafeReason,device:deviceInfo});}catch(error){console.warn('EP connection listener failed',error)}
  return()=>connectionListeners.delete(listener);
}
