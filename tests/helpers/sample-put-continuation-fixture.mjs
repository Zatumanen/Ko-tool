import assert from 'node:assert/strict';

const mode=process.argv[2];
const local=path=>import('../../'+path);
const {createSampleStore}=await local('js/ep133/sampleStore.js');
const {createSampleTransferCoordinator}=await local('js/ep133/ui/sampleTransferCoordinator.js');
const {createSampleCopyController}=await local('js/ep133/ui/sampleCopyController.js');
const {createSampleUploadController}=await local('js/ep133/ui/sampleUploadController.js');
const {createFileEventController}=await local('js/ep133/ui/fileEvents.js');
const {createSampleVerificationController}=await local('js/ep133/ui/sampleVerification.js');
const {buildFileItemFromInfo}=await local('js/ep133/ui/fileModel.js');
const {createSampleTransactionRuntime}=await local('js/ep133/sampleTransactionRuntime.js');
const {createMemorySampleRecoveryStore}=await local('js/ep133/sampleRecovery.js');
const {createFakeEpMidi,importFilesystemPair}=await local('tests/helpers/fake-ep-midi.mjs');
const {withFileTransportTransaction}=await local('js/ep133/fileTransport.js');
const {getDeviceRuntimeSnapshot,onDeviceRuntimeChange,dispatchDeviceRuntimeEvent}=await local('js/ep133/deviceRuntime.js');
const {collectSampleTransactionEvidence,classifySampleTransactionResidualState}=await local('js/ep133/sampleTransactionContract.js');
const {prepareSampleTransferMetadata,createTransferFileName,prepareSampleLocalMetadata,normalizeFileName,uploadSampleToSlotWithTransport}=await local('js/ep133/sampleFilesystem.js');
const {TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_LIST,TE_SYSEX_FILE_GET,TE_SYSEX_FILE_PUT,TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_GET,TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_MIDI_ID,MIDI_SYSEX_TE}=await local('js/ep133/constants.js');
const {packedLength,packToBuffer}=await local('js/ep133/packing.js');
const {buildFilePutInitPayload,buildFilePutDataPayload}=await local('js/ep133/fileProtocol.js');
const noop=()=>{},pcm=Uint8Array.of(0,1,2,3,4,5),name='kick',meta={name,channels:1,samplerate:46875,format:'s16',crc:0};
const isCopy=mode.startsWith('copy');
const gap=mode.endsWith('-gap'),eofGap=mode.endsWith('eof-gap');
const positive=mode.endsWith('positive')||mode.endsWith('finalize-change')||gap||mode==='raw-stream';
const duplicate=mode.endsWith('duplicate-add');
const wrong=mode.startsWith('unexpected');
let present=isCopy?new Set([7]):new Set(),eventInjected=false,seen=[],reconciliations=[];
let wireName=null,createdMetadata={...meta},writtenData=[];
const getName=id=>id===7?name:wireName??name;
const getMeta=id=>id===7?meta:createdMetadata;
const zstr=(bytes,offset)=>{let end=bytes.indexOf(0,offset);if(end<0)end=bytes.length;return new TextDecoder().decode(bytes.slice(offset,end));};

const infoResponse=id=>{const n=new TextEncoder().encode(getName(id)),data=new Uint8Array(10+n.length),view=new DataView(data.buffer);view.setUint16(0,id);view.setUint16(2,1000);data[4]=0x35;view.setUint32(5,pcm.length);data.set(n,9);return data;};
const metadataResponse=(page,obj)=>{const json=new TextEncoder().encode(JSON.stringify(obj)),data=new Uint8Array(json.length+3);new DataView(data.buffer).setUint16(0,page);data.set(json,2);return data;};
const listResponse=page=>{const ids=page===0?[...present]:[];const out=[page>>8,page&255];for(const id of ids){out.push(id>>8,id&255,0x35,0,0,0,pcm.length,...new TextEncoder().encode(getName(id)),0);}return Uint8Array.from(out);};
const emitChange=(type,id=8,filename=getName(id))=>{eventInjected=true;present.add(id);const payload=Uint8Array.of(type,id>>8,id&255,3,232,0,0,0,pcm.length,...new TextEncoder().encode(filename),0);const frame=new Uint8Array(11+packedLength(payload.length));frame.set([0xf0,...TE_MIDI_ID,0x33,MIDI_SYSEX_TE,0,0,TE_SYSEX_FILE,0]);packToBuffer(payload,frame.subarray(10,-1));frame[frame.length-1]=0xf7;midi.input.emit(frame);seen.push(['event-emit',type,id,filename]);};
const midi=createFakeEpMidi({sku:'TE032AS001',onRequest:async({rawData})=>{
 switch(rawData[0]){
 case TE_SYSEX_FILE_INIT:return{payload:Uint8Array.of(0,0,0,2,0)};
 case TE_SYSEX_FILE_LIST:return{payload:listResponse((rawData[1]<<8)|rawData[2])};
 case TE_SYSEX_FILE_INFO:return{payload:infoResponse((rawData[1]<<8)|rawData[2])};
 case TE_SYSEX_FILE_GET:if(rawData[1]===0){const id=(rawData[2]<<8)|rawData[3],n=new TextEncoder().encode(getName(id)),data=new Uint8Array(8+n.length),view=new DataView(data.buffer);view.setUint32(3,pcm.length);data.set(n,7);return{payload:data};}return{payload:Uint8Array.of(0,0,...pcm)};
 case TE_SYSEX_FILE_METADATA:if(rawData[1]===TE_SYSEX_FILE_METADATA_GET){const id=(rawData[2]<<8)|rawData[3];return{payload:metadataResponse((rawData[4]<<8)|rawData[5],id===1000?{free_space_in_bytes:10000}:getMeta(id))};}
  seen.push(['native-metadata-set']);if(mode==='rollback'){emitChange(TE_SYSEX_FILE_EVENT_FILE_UPDATED);return{status:3};}
  if(rawData[1]===1){const patch=JSON.parse(zstr(rawData,4));createdMetadata={...createdMetadata,...patch};}return{};
 case TE_SYSEX_FILE_PUT:
  if(rawData[1]===0){
   seen.push(['native-put-init',...rawData.slice(0,11)]);wireName=zstr(rawData,11);
   if(wrong){if(mode==='unexpected-short')return{payload:new Uint8Array()};const id=mode==='unexpected-zero'?0:mode==='unexpected-outside'?1000:9;present.add(id);return{payload:Uint8Array.of(id>>8,id&255)};}
   if(!positive&&!duplicate&&mode!=='rollback'&&mode!=='upload-post-put')return{status:3};
   const end=rawData.indexOf(0,11);createdMetadata={...createdMetadata,...JSON.parse(new TextDecoder().decode(rawData.slice(end+1)))};
   present.add(8);if(positive||duplicate){emitChange(TE_SYSEX_FILE_EVENT_FILE_ADDED,8,wireName);if(duplicate)emitChange(TE_SYSEX_FILE_EVENT_FILE_ADDED,8,wireName);}
   return{payload:Uint8Array.of(0,8)};
  }
  if(rawData.length>4){seen.push(['native-data',...rawData.slice(4)]);writtenData.push(...rawData.slice(4));}
  if(mode==='upload-post-put'&&rawData.length===4)emitChange(TE_SYSEX_FILE_EVENT_FILE_UPDATED,8);
  return{};
 case TE_SYSEX_FILE_DELETE:seen.push(['native-delete',...rawData]);present.delete(8);return{};
 default:return{};
 }
}});midi.install();
const {device,filesystem}=await importFilesystemPair();
try{
 filesystem.resetFileSystemState();await device.connectEp133();
 if(mode==='raw-stream'){
   const start=midi.requests.length;
   const original=buildFilePutInitPayload(8,1000,pcm.length,'sample',meta);
   const pending=device.requestObservedSamplePutInit(original,2000,()=>true,()=>true);
   original[0]=TE_SYSEX_FILE_DELETE; // mutating caller buffer must not change admitted native command
   const stream=await pending;
   assert.deepEqual(midi.requests.slice(start).map(r=>Array.from(r.rawData).slice(0,2)),[[TE_SYSEX_FILE_PUT,0]],'queued INIT must retain admitted header');
   const data=buildFilePutDataPayload(0,pcm),pendingPage=stream.sendObservedSamplePutData(data,2000);
   data[0]=TE_SYSEX_FILE_DELETE;
   await pendingPage;
   await stream.sendObservedSamplePutData(buildFilePutDataPayload(1,new Uint8Array()),2000);
   await assert.rejects(()=>stream.sendObservedSamplePutData(buildFilePutDataPayload(2,pcm),2000),/continuation is no longer valid/);
   const actual=midi.requests.slice(start).map(r=>Array.from(r.rawData));
   assert.deepEqual(actual.map(r=>r.slice(0,2)),[[TE_SYSEX_FILE_PUT,0],[TE_SYSEX_FILE_PUT,1],[TE_SYSEX_FILE_PUT,1]]);
   assert.deepEqual(actual[1].slice(4),[...pcm]);
   const invalid=await device.requestObservedSamplePutInit(buildFilePutInitPayload(8,1000,pcm.length,'sample',meta),2000,()=>true,()=>true);
   const before=midi.requests.length;
   await assert.rejects(()=>invalid.sendObservedSamplePutData(buildFilePutDataPayload(1,pcm),2000),/continuation is no longer valid/);
   await assert.rejects(()=>invalid.sendObservedSamplePutData(buildFilePutDataPayload(0,pcm),2000),/continuation is no longer valid/);
   assert.deepEqual(midi.requests.slice(before),[],'wrong page cannot authorize subsequent raw data');
 }else{
 const sampleStore=createSampleStore(),folder={nodeId:1000,fileName:'/sounds',fileType:'folder'};
 const source={nodeId:7,fileName:'/sounds/kick',fileType:'file',fileSize:pcm.length,isReadable:true,isDeletable:true,isMovable:true};
 sampleStore.replaceFiles(isCopy?[folder,source]:[folder]);sampleStore.setSoundsParentId(1000);if(isCopy)sampleStore.setMetadata(7,meta);
 const rs=createMemorySampleRecoveryStore();const recoveryStore={...rs,persistent:true,async updateTransaction(id,patch){
  const j=patch.journal?.at(-1);
  if(['copy','copy-matching','copy-source','copy-ownership','upload-ownership'].includes(mode)&&!eventInjected&&j?.phase==='MUTATE'&&j?.status==='started'&&j?.detail?.action==='upload'){
   if(mode.endsWith('ownership')){eventInjected=true;dispatchDeviceRuntimeEvent({type:'OWNERSHIP_LOST'});dispatchDeviceRuntimeEvent({type:'OWNERSHIP_ACQUIRED'});seen.push(['lost-reacquired']);}
   else if(mode==='copy-source')emitChange(TE_SYSEX_FILE_EVENT_FILE_UPDATED,7,name);
   else emitChange(TE_SYSEX_FILE_EVENT_FILE_ADDED,8,mode==='copy-matching'?'mv007_008':name);
  }
  if(mode.endsWith('finalize-change')&&j?.phase==='FINALIZE'&&j?.status==='completed'&&!seen.some(x=>x[0]==='finalize-change')){
   seen.push(['finalize-change']);wireName='external replacement';createdMetadata={...createdMetadata,name:'external replacement',crc:222};emitChange(TE_SYSEX_FILE_EVENT_FILE_UPDATED,8,wireName);
  }
  return rs.updateTransaction(id,patch);
 }};
 const runtime=createSampleTransactionRuntime({getConnectedDeviceInfo:device.getConnectedDeviceInfo,recoveryStore});
 const withFileTransaction=(label,operation,{strict=false}={})=>withFileTransportTransaction(label,async fileOps=>{const ops={...fileOps,uploadSampleToSlot:args=>uploadSampleToSlotWithTransport(args,fileOps)};return strict?runtime.run({label,operation,fileOps:ops}):operation(ops);},{strict});
 const events=createFileEventController({isConnected:device.isConnected,getDeviceSessionToken:device.getDeviceSessionToken,sampleStore,getSoundsParentId:()=>1000,getSoundsMetadata:()=>({}),withFileTransaction,fileItemFromInfo:info=>buildFileItemFromInfo(info,sampleStore.getFiles()),renderDeviceStats:noop,logTechnical:noop});
 const verification=createSampleVerificationController({sampleStore});
 const common={getDeviceRuntimeSnapshot,hasPendingIdentity:events.hasPendingIdentity,sampleStore,getSoundsParentId:()=>1000,getSoundsMetadata:()=>({free_space_in_bytes:10000}),withFileTransaction,isConnected:device.isConnected,isSynchronized:()=>true,captureBatchSession:()=>device.getDeviceSessionToken(),assertBatchSession:t=>assert.equal(t,device.getDeviceSessionToken()),getDeviceSessionToken:device.getDeviceSessionToken,getActiveDeviceProfile:()=>({sampleTransfers:true,playModes:[],advancedSampleMetadataWrites:true}),setMutating:noop,setGlobalProgress:()=>{if(gap&&seen.some(x=>x[0]===(eofGap?'native-data':'native-put-init'))&&!seen.some(x=>x[0]==='gap-scheduled')){seen.push(['gap-scheduled']);queueMicrotask(()=>emitChange(TE_SYSEX_FILE_EVENT_FILE_UPDATED,8,'external replacement'));}},hideGlobalProgress:noop,renderDeviceStats:noop,logTechnical:noop,refreshSoundsRuntimeMetadata:ops=>ops?ops.getFileMetadata(1000):filesystem.getFileMetadata(1000),assertSlotsEmpty:verification.assertSlotsEmpty,assertSlotsDeleted:verification.assertSlotsDeleted,fileItemFromInfo:info=>buildFileItemFromInfo(info,sampleStore.getFiles()),waitForMetadataUpdate:noop,syncMetadataAfterMutation:noop,prepareSampleLocalMetadata,normalizeFileName,readDevice:noop,markDeviceUnsafe:device.markDeviceUnsafe};
 const copy=createSampleCopyController({...common,prepareSampleTransferMetadata,createTransferFileName});
 const upload=createSampleUploadController({...common,getMemory:()=>null,getSoundFormats:()=>[],getDeviceConnectionEpoch:()=>getDeviceRuntimeSnapshot().connection.epoch,isDeviceUnsafe:device.isDeviceUnsafe,setSoundsMetadata:noop,markUploadPending:events.markUploadPending,clearUploadPending:events.clearUploadPending,setTimeoutFn:noop,showError:noop,prepareSample:async()=>{if(mode==='upload')emitChange(TE_SYSEX_FILE_EVENT_FILE_ADDED);return{data:pcm.slice(),channels:1,samplerate:46875,format:'s16'};}});
 const off=device.onFileEvent(event=>{copy.observeFileEvent(event);upload.observeFileEvent?.(event);reconciliations.push(events.handleFileEvent(event));seen.push(['accepted',event.type,event.data.nodeId,events.hasPendingIdentity(8),sampleStore.getSlot(8).meta]);});
 const runtimeOff=onDeviceRuntimeChange(state=>{copy.observeRuntime?.(state);upload.observeRuntime?.(state);});
 const start=midi.requests.length;
 const coordinator=createSampleTransferCoordinator({...common,hasPendingPropertyWrites:()=>false,hasPendingIdentity:events.hasPendingIdentity,copyTransfer:copy.copyTransfer});
 let result,err;
 try{result=isCopy?await coordinator.transfer([sampleStore.getSlot(7)],sampleStore.getSlot(8),{copy:true,draggedId:7}):await upload.uploadFilesToSlot(sampleStore.getSlot(8),[new File([pcm],'sample.wav',{type:'audio/wav'})]);seen.push(['result',result.targetIds||result.successes,result.failures?.map(f=>f.error?.message)]);}catch(e){err=e;seen.push(['operation-error',e.message]);}
 await Promise.allSettled(reconciliations);
 const native=midi.requests.slice(start).map(r=>Array.from(r.rawData));
 const puts=native.filter(r=>r[0]===TE_SYSEX_FILE_PUT&&r[1]===0),dataPages=native.filter(r=>r[0]===TE_SYSEX_FILE_PUT&&r[1]===1),deletes=native.filter(r=>r[0]===TE_SYSEX_FILE_DELETE),metaWrites=native.filter(r=>r[0]===TE_SYSEX_FILE_METADATA&&r[1]===1);
 const records=await rs.listTransactions();
 console.log(JSON.stringify({mode,result:result?.targetIds||result?.successes,err:err?.message,seen,puts:puts.length,dataPages:dataPages.length,deletes:deletes.length,metaWrites:metaWrites.length,present:[...present],writes:writtenData,unsafe:device.isDeviceUnsafe(),records:records.map(x=>({status:x.status,detail:x.recoveryDetail,evidence:collectSampleTransactionEvidence(x).unexpectedPutIds})),slot8:sampleStore.getSlot(8)},null,2));
 assert.deepEqual(deletes,[],'no automatic DELETE of unverified occupants');
 if(wrong){
  assert.equal(puts.length,1);assert.equal(dataPages.length,0);assert.equal(metaWrites.length,0);
  assert.equal(device.isDeviceUnsafe(),true);
  const rec=records.find(x=>x.status==='requires-recovery');assert.ok(rec);
  const fid=mode==='unexpected-short'?null:mode==='unexpected-zero'?0:mode==='unexpected-outside'?1000:9;
  const evidence=collectSampleTransactionEvidence(rec);
  assert.deepEqual(evidence.unexpectedPutIds,[fid]);assert.deepEqual(evidence.affectedSlots,fid===9?[8,9]:[8]);
  if(fid!==9)assert.equal(classifySampleTransactionResidualState(rec,[{slot:8,present:false}]).acknowledgeSafe,false);
 }else if(gap){
  const event=seen.findIndex(x=>x[0]==='event-emit'&&x[3]==='external replacement'),data=seen.findIndex(x=>x[0]==='native-data');
  assert.ok(event>=0,'external event delivered before actual DATA admission');
  if(eofGap){assert.equal(dataPages.length,1,'one admitted data page completed before conflict, EOF must be vetoed');assert.ok(data>=0&&data<event);}else assert.equal(dataPages.length,0,'accepted replacement must veto queued DATA before native send');
  assert.equal(metaWrites.length,0);assert.equal(device.isDeviceUnsafe(),true);assert.ok(records.some(x=>x.status==='requires-recovery'));
  assert.ok(!result?.targetIds?.length&&!result?.successes?.length);
 }else if(mode.endsWith('finalize-change')){
  // An accepted replacement before outer completion must not present old COPY/UPLOAD as successful.
  assert.ok(!result?.targetIds?.length&&!result?.successes?.length,'replacement during final journal must not report stale success');
  if(isCopy){assert.match(err?.message||'',/state changed|destination changed/i);assert.equal(sampleStore.getSlot(8).meta?.crc,222,'reconcile newer occupant rather than republish old copy');assert.ok(records.some(x=>x.status==='succeeded'),'original verified operation history remains truthful');}
 }else if(positive){
  assert.deepEqual(result?.targetIds||result?.successes,[8]);assert.equal(puts.length,1);assert.deepEqual(writtenData,[...pcm]);assert.equal(device.isDeviceUnsafe(),false);
  assert.ok(metaWrites.length>0);assert.ok(records.some(x=>x.status==='succeeded'));
 }else if(duplicate){
  assert.equal(puts.length,1);assert.equal(dataPages.length,0);assert.equal(metaWrites.length,0);assert.equal(device.isDeviceUnsafe(),true);
  assert.ok(records.some(x=>x.status==='requires-recovery'));
 }else if(mode==='rollback'||mode==='upload-post-put'){
  assert.equal(puts.length,1);assert.equal(present.has(8),true);assert.ok(records.some(x=>x.status==='requires-recovery'));
 }else{
  assert.ok(seen.some(x=>x[0]==='accepted'||x[0]==='lost-reacquired'));
  assert.equal(puts.length,0,'no native PUT INIT after accepted change before dispatch');
 }
 off();runtimeOff();
 }
}finally{device.disconnectEp133();midi.restore();}
