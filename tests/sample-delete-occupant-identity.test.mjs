import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleDeleteController} from '../js/ep133/ui/sampleDeleteController.js';

const noop=()=>{};
function run({targetMeta={name:'kick',crc:0},currentMeta=targetMeta,liveInfoName='kick',liveMeta={name:'kick',crc:0},verification={file:'verified',metadata:'verified'}}={}){
  const origin={id:7,nodeId:7,file:{name:'kick',size:80},meta:targetMeta,node:{fileType:'file',isDeletable:true},verification};
  const latest={...origin,meta:currentMeta};
  const deletes=[];
  const ctl=createSampleDeleteController({
    sampleStore:{getSlot:()=>latest,removeFile:noop,countOccupied:()=>0},getSoundsParentId:()=>1000,
    getSoundsMetadata:()=>({}),isConnected:()=>true,isSynchronized:()=>true,hasPendingPropertyWrites:()=>false,
    confirmAction:async()=>true,captureBatchSession:()=>1,assertBatchSession:noop,getDeviceSessionToken:()=>1,
    setMutating:noop,setGlobalProgress:noop,hideGlobalProgress:noop,waitForMetadataUpdate:noop,
    syncMetadataAfterMutation:noop,assertSlotsDeleted:noop,renderDeviceStats:noop,readDevice:noop,logTechnical:noop,
    withFileTransaction:async(_,operation)=>operation({getFileInfo:async()=>({nodeId:7,parentId:1000,fileSize:80,fileName:liveInfoName,flags:0x15}),
      getFileMetadata:async()=>liveMeta,deleteFile:async(id,options)=>{assert.equal(options.canDispatchObservedCopyRollback(),true);deletes.push(id)}})
  });
  return {deletes,pending:ctl.deleteSamples([origin])};
}
for(const [description,fixture] of [
  ['absence of original metadata',{targetMeta:null,liveInfoName:'other',liveMeta:{name:'other',crc:99}}],
  ['missing CRC even with the same name',{targetMeta:{name:'kick'}}],
  ['cached metadata despite matching CRC',{verification:{file:'verified',metadata:'cached'}}],
  ['unverified sample despite matching CRC',{verification:{file:'unverified',metadata:'verified'}}],
  ['missing fresh CRC cannot mean zero',{liveMeta:{name:'kick',crc:null}}],
  ['renamed file with the same bytes and display name',{liveInfoName:'other'}],
  ['replacement before the confirmation controller opens',{currentMeta:{name:'other',crc:9},liveMeta:{name:'other',crc:9}}]
])test('DELETE refuses '+description,async()=>{
  const {pending,deletes}=run(fixture);
  await assert.rejects(pending,/before delete|identity/i);assert.deepEqual(deletes,[]);
});
test('same verified file with legitimate zero CRC still dispatches precisely once',async()=>{
  const {pending,deletes}=run();assert.equal(await pending,true);assert.deepEqual(deletes,[7]);
});
