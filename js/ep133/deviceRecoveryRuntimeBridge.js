import{getDeviceRuntimeSnapshot,dispatchDeviceRuntimeEvent,deviceRuntime}from './deviceRuntime.js';
import{hashDeviceIdentity}from './projectRecovery.js?v=20261001-1';
import{recoveryConnectionIdentity}from './deviceRuntimeState.js';
import{classifyRecoveryDevice,readLiveRecoveryIdentityProof}from './recoveryIdentityProof.js';
import{unresolvedSample,unresolvedProject}from './recoveryJournalStatus.js';

// Concurrent scans may not publish an older read after a later scan begins.
const activeRecoveryScans=new WeakMap();

let recoveryRescanHandler=null;
export function setDeviceRecoveryRescanHandler(handler){
  if(handler!=null&&typeof handler!=='function')throw new TypeError('Device recovery rescan handler must be a function.');
  recoveryRescanHandler=handler||null;
}
const requestRecoveryRescan=()=>{
  if(!recoveryRescanHandler)return;
  try{Promise.resolve(recoveryRescanHandler()).catch(error=>console.warn('EP recovery runtime rescan failed',error));}
  catch(error){console.warn('EP recovery runtime rescan failed',error);}
};
const recordMatchesDevice=(record,deviceInfo)=>classifyRecoveryDevice(record?.device,deviceInfo)==='matched';
const recoveryReason=(record,source)=>String(
  record?.recoveryDetail?.reason||record?.error||
  (source==='sample'?'Persisted sample mutation requires authoritative recovery verification.':'Persisted project write requires authoritative recovery verification.')
);
const sortBlockers=(a,b)=>{
  const aTime=Date.parse(a.createdAt||'')||0,bTime=Date.parse(b.createdAt||'')||0;
  return aTime-bTime||String(a.id||'').localeCompare(String(b.id||''));
};

export async function syncDeviceRuntimeRecovery({
  runtime,deviceInfo,listSampleTransactions,listProjectCheckpoints
}={}){
  if(!runtime||typeof runtime.getSnapshot!=='function'||typeof runtime.dispatch!=='function'||typeof runtime.assertEpoch!=='function')
    throw new TypeError('Device recovery hydration requires a runtime state instance.');
  if(!deviceInfo)throw new TypeError('Device recovery hydration requires connected device info.');
  if(typeof listSampleTransactions!=='function'||typeof listProjectCheckpoints!=='function')
    throw new TypeError('Device recovery hydration requires sample and project recovery readers.');
  const snapshot=runtime.getSnapshot();
  if(snapshot.connection.status!=='connected')throw new Error('Device recovery hydration requires a connected device.');
  const connectionEpoch=snapshot.connection.epoch,ownershipGeneration=snapshot.ownership.generation;
  const identity=recoveryConnectionIdentity(deviceInfo),scan={};
  const assertConnection=()=>{
    runtime.assertEpoch(connectionEpoch);
    const current=runtime.getSnapshot();
    if(current.connection.status!=='connected'||current.ownership.status!=='owned'||
      current.ownership.generation!==ownershipGeneration)throw new Error('Recovery scan ownership authority changed; verify again.');
    runtime.assertRecoveryScanIdentity(identity);
  };
  const assertOrigin=()=>{
    assertConnection();
    if(activeRecoveryScans.get(runtime)!==scan)throw new Error('Recovery scan was superseded; verify again.');
  };
  // Invalid old-device input cannot supersede a legitimate current scan.
  assertConnection();
  activeRecoveryScans.set(runtime,scan);
  assertOrigin();
  runtime.dispatch({type:'RECOVERY_SCAN_STARTED',connectionEpoch});
  let samples,projects;
  try{
    [samples,projects]=await Promise.all([listSampleTransactions(),listProjectCheckpoints()]);
    assertOrigin();
    for(const [source,records,isUnresolved] of [
      ['sample',samples,unresolvedSample],['project',projects,unresolvedProject]
    ]){
      if(!Array.isArray(records))throw new Error('Invalid '+source+' recovery journal collection.');
      for(const record of records){
        if(!isUnresolved(record))continue;
        const binding=classifyRecoveryDevice(record?.device,deviceInfo);
        if(binding==='foreign-unit')continue;
        // A legacy hash cannot prove either ownership or non-ownership.
        // Preserve unresolved records and block, even when their FNV differs;
        // never infer an upgrade, discard, ACK or current-device association.
        if(binding!=='matched')
          throw new Error('Unresolved '+source+' recovery journal '+(binding==='same-unit-mismatch'?
            'device identity matches the unit but model or firmware differs':'device identity proof is '+binding)+
            '. Keep the journal and request recovery review; do not acknowledge or retry writes.');
        if(typeof record.id!=='string'||!record.id.trim())
          throw new Error('Unresolved '+source+' recovery journal for this device has no valid record ID. Keep the journal and request recovery review.');
      }
    }
  }catch(error){
    assertOrigin();
    runtime.dispatch({
      type:'RECOVERY_SCAN_FAILED',connectionEpoch,
      reason:'Local recovery scan failed: '+String(error?.message||error)
    });
    throw error;
  }
  assertOrigin();
  const blockers=[
    ...(Array.isArray(samples)?samples:[])
      .filter(record=>recordMatchesDevice(record,deviceInfo)&&unresolvedSample(record))
      .map(record=>({id:String(record.id||''),source:'sample',createdAt:record.createdAt,reason:recoveryReason(record,'sample')})),
    ...(Array.isArray(projects)?projects:[])
      .filter(record=>recordMatchesDevice(record,deviceInfo)&&unresolvedProject(record))
      .map(record=>({id:String(record.id||''),source:'project',createdAt:record.createdAt,reason:recoveryReason(record,'project')}))
  ].filter(item=>item.id).sort(sortBlockers);
  assertOrigin();
  if(blockers.length){
    const blocker=blockers[0];
    runtime.dispatch({
      type:'RECOVERY_REQUIRED',connectionEpoch,
      transactionId:blocker.id,source:blocker.source,reason:blocker.reason
    });
  }
  assertOrigin();
  runtime.dispatch({type:'RECOVERY_SCAN_COMPLETED',connectionEpoch});
  return Object.freeze({connectionEpoch,blocker:blockers[0]||null,count:blockers.length});
}

// Event authority is captured with the journal device before any asynchronous work.
export function captureSampleRecoveryOrigin(deviceInfo){
  const {connection,ownership,operation,safety}=getDeviceRuntimeSnapshot();
  const proof=readLiveRecoveryIdentityProof(deviceInfo);
  return Object.freeze({
    connected:connection.status==='connected'&&connection.device?.identityVerified===true,
    connectionEpoch:connection.epoch,deviceKey:connection.device?.deviceKey??null,
    owned:ownership.status==='owned',ownershipGeneration:ownership.generation,
    operationId:operation.active?.id??null,operationMode:operation.active?.mode??null,
    operationGeneration:operation.generation,safetyStatus:safety.status,
    sku:String(deviceInfo?.sku||'').toUpperCase(),
    firmware:String(deviceInfo?.metadata?.os_version||deviceInfo?.metadata?.sw_version||deviceInfo?.firmware||''),
    identityHash:hashDeviceIdentity(deviceInfo||{}),
    unitDigest:proof?.unitDigest||null,bindingDigest:proof?.bindingDigest||null
  });
}

const matchesSampleRecoveryOrigin=(origin,{connection,ownership,operation})=>origin?.connected===true&&
  connection.status==='connected'&&connection.device?.identityVerified===true&&
  Number.isInteger(origin.connectionEpoch)&&origin.connectionEpoch===connection.epoch&&
  origin.owned===true&&ownership.status==='owned'&&Number.isInteger(origin.ownershipGeneration)&&origin.ownershipGeneration===ownership.generation&&
  Number.isInteger(origin.operationGeneration)&&origin.operationGeneration===operation.generation&&
  origin.operationId===(operation.active?.id??null)&&origin.operationMode===(operation.active?.mode??null)&&
  origin.deviceKey===(connection.device.deviceKey??null)&&origin.sku===String(connection.device.sku||'').toUpperCase()&&
  origin.firmware===String(connection.device.firmware||'')&&/^[0-9a-f]{64}$/.test(origin.bindingDigest||'')&&
  /^[0-9a-f]{64}$/.test(origin.unitDigest||'')&&connection.device.recoveryProofAvailable===true;

export function publishSampleRecoveryEvent(event){
  const snapshot=getDeviceRuntimeSnapshot();
  const sameAuthority=()=>{
    const current=getDeviceRuntimeSnapshot();
    try{deviceRuntime.assertRecoveryBinding(event?.origin?.bindingDigest,event?.origin?.unitDigest);}catch{return false;}
    return matchesSampleRecoveryOrigin(event?.origin,current)&&
      ((event.type!=='verified'&&event.type!=='acknowledged')||
        (current.safety.status!=='unsafe'&&(current.operation.active?.mode??'read')==='read'));
  };
  if(!sameAuthority())return;
  const connectionEpoch=event.origin.connectionEpoch; // Never stamp an old event with the current epoch.
  if(event.type==='rescan'){requestRecoveryRescan();return;}
  const transactionId=String(event?.transactionId||'');
  if(!transactionId)return;
  try{
    if(event.type==='required'){
      dispatchDeviceRuntimeEvent({
        type:'RECOVERY_REQUIRED',connectionEpoch,transactionId,source:'sample',
        reason:String(event.reason||'Sample recovery verification is required.')
      });
      return;
    }
    if(snapshot.recovery.transaction?.id!==transactionId)return;
    if(event.type==='verified'){
      dispatchDeviceRuntimeEvent({
        type:'RECOVERY_VERIFIED',connectionEpoch,transactionId,source:'sample',verification:event.verification||null
      });
      return;
    }
    if(event.type==='acknowledged'){
      const current=getDeviceRuntimeSnapshot();
      if(!sameAuthority()||current.recovery.transaction?.id!==transactionId)return;
      if(current.recovery.transaction?.verified!==true&&event.verification){
        dispatchDeviceRuntimeEvent({
          type:'RECOVERY_VERIFIED',connectionEpoch,transactionId,source:'sample',verification:event.verification
        });
      }
      if(!sameAuthority())return;
      dispatchDeviceRuntimeEvent({type:'RECOVERY_SCAN_STARTED',connectionEpoch});
      if(!sameAuthority())return;
      dispatchDeviceRuntimeEvent({
        type:'RECOVERY_ACKNOWLEDGED',connectionEpoch,transactionId,source:'sample'
      });
      if(sameAuthority())requestRecoveryRescan();
    }
  }catch(error){console.warn('Sample recovery runtime bridge failed',error);}
}

export function publishProjectRecoveryEvent(event){
  const snapshot=getDeviceRuntimeSnapshot();
  if(snapshot.connection.status!=='connected')return;
  const connectionEpoch=snapshot.connection.epoch;
  const transactionId=String(event?.checkpointId||'');
  if(!transactionId)return;
  try{
    if(event.type==='required'){
      dispatchDeviceRuntimeEvent({
        type:'RECOVERY_REQUIRED',connectionEpoch,transactionId,source:'project',
        reason:String(event.reason||'Project recovery verification is required.')
      });
      return;
    }
    if(event.type!=='resolved'||snapshot.recovery.transaction?.id!==transactionId)return;
    dispatchDeviceRuntimeEvent({type:'RECOVERY_SCAN_STARTED',connectionEpoch});
    dispatchDeviceRuntimeEvent({
      type:'RECOVERY_VERIFIED',connectionEpoch,transactionId,source:'project',
      verification:{classification:String(event.status||'resolved'),summary:'Persisted project recovery state was resolved after verified device I/O.',deviceMutated:true,verifiedAt:new Date().toISOString()}
    });
    dispatchDeviceRuntimeEvent({type:'RECOVERY_ACKNOWLEDGED',connectionEpoch,transactionId,source:'project'});
    requestRecoveryRescan();
  }catch(error){console.warn('Project recovery runtime bridge failed',error);}
}
