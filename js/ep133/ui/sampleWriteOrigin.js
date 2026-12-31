// UI-observed authority only; this does not assert atomic firmware exclusion.
export function createSampleWriteOrigin({captureBatchSession,assertBatchSession,getSoundsParentId,isConnected,getDeviceRuntimeSnapshot}={}){
  let generation=0;
  const observeRuntime=state=>{
    if(state?.ownership?.status!=='owned'||state?.connection?.status!=='connected'||
      state?.safety?.status!=='safe'||state?.recovery?.hydrated!==true)generation++;
  };
  const capture=()=>Object.freeze({session:captureBatchSession(),parentId:Number(getSoundsParentId())||0,generation});
  const assertOrigin=origin=>{
    assertBatchSession(origin.session);
    if(origin.generation!==generation||!isConnected()||!origin.parentId||Number(getSoundsParentId())!==origin.parentId)
      throw new Error('Sample operation origin changed; reconnect and review the selection again.');
  };
  const captureLease=()=>getDeviceRuntimeSnapshot?.()?.operation?.active;
  const assertLease=lease=>{
    if(!getDeviceRuntimeSnapshot)return;
    const state=getDeviceRuntimeSnapshot();
    if(!lease||lease.mode!=='mutation'||state.operation?.active?.id!==lease.id||
      state.connection?.epoch!==lease.epoch||state.connection?.status!=='connected'||
      state.ownership?.status!=='owned'||state.safety?.status!=='safe'||state.recovery?.hydrated!==true)
      throw new Error('Sample operation no longer owns its original FILE lease.');
  };
  return{observeRuntime,capture,assertOrigin,captureLease,assertLease};
}
