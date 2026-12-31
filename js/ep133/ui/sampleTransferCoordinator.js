import{planSampleTransferTargets}from '../sampleMemory.js?v=20261001-1';

export function createSampleTransferCoordinator({
  sampleStore,getActiveDeviceProfile,
  isConnected,isSynchronized,getSoundsParentId,
  hasPendingPropertyWrites,hasPendingIdentity=()=>false,
  moveTransfer,copyTransfer,
  planTransfers=planSampleTransferTargets
}={}){
  const transfer=async(sources,dropSlot,{copy=false,draggedId}={})=>{
    if(!isConnected?.())throw new Error('EP device is disconnected.');
    if(!isSynchronized?.()||!getSoundsParentId?.())throw new Error('Sample library is still synchronizing.');

    const profile=getActiveDeviceProfile?.()||{};
    if(!profile.sampleTransfers)
      throw new Error('MOVE/COPY SAMPLE METADATA IS NOT VERIFIED FOR '+(profile.name||'THIS EP')+'.');
    if(hasPendingPropertyWrites?.())
      throw new Error('Wait for the pending sample property write to finish before moving or copying samples.');

    const requested=Array.from(sources||[]);
    const sourceIds=requested.map(item=>Number(item?.id));
    const canonicalSources=sourceIds.map(id=>sampleStore?.getSlot?.(id)).filter(slot=>slot?.file);
    const plan=planTransfers(sampleStore?.getSlots?.()||[],sourceIds,draggedId,dropSlot?.id);

    if(plan.length!==requested.length||canonicalSources.length!==requested.length)
      throw new Error('No valid free destination slots are available.');
    if(plan.some(({sourceId,targetId})=>hasPendingIdentity(sourceId)||hasPendingIdentity(targetId)))
      throw new Error('Wait for the affected sample identity reconciliation to finish before MOVE/COPY.');

    const sourceById=new Map(canonicalSources.map(item=>[item.id,item]));
    if(copy)return copyTransfer(plan,sourceById,canonicalSources);
    // A numeric slot alone cannot authorize a different displayed occupant.
    for(const selected of requested){
      const current=sourceById.get(selected.id);
      if(!current||!selected.file||
        Number(selected.nodeId||selected.id)!==Number(current.nodeId||current.id)||
        selected.file.name!==current.file.name||selected.file.size!==current.file.size||
        selected.meta?.name!==current.meta?.name||selected.meta?.crc!==current.meta?.crc)
        throw new Error('Sample MOVE source changed; reload the library and select it again.');
    }
    return moveTransfer(plan,sourceById,{hasPendingIdentity});
  };

  return{transfer};
}
