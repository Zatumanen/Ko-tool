import assert from 'node:assert/strict';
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
const {prepareSampleTransferMetadata,createTransferFileName,prepareSampleLocalMetadata,normalizeFileName,uploadSampleToSlotWithTransport}=await local('js/ep133/sampleFilesystem.js');
const {TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_LIST,TE_SYSEX_FILE_GET,TE_SYSEX_FILE_PUT,TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_GET,TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_ADDED,TE_MIDI_ID,MIDI_SYSEX_TE}=await local('js/ep133/constants.js');
const {packedLength,packToBuffer}=await local('js/ep133/packing.js');
const {buildFilePutInitPayload,buildFilePutDataPayload}=await local('js/ep133/fileProtocol.js');
const {collectSampleTransactionEvidence,classifySampleTransactionResidualState}=await local('js/ep133/sampleTransactionContract.js');
const mode=process.argv[2];
const isCopy=mode.startsWith('copy'); const isOwnership=mode.endsWith('ownership');
const unexpected=mode.startsWith('unexpected-fid');
const noop=()=>{},pcm=Uint8Array.of(0,1,2,3,4,5),name='kick',meta={name,channels:1,samplerate:46875,format:'s16',crc:0};
let present=isCopy?new Set([7]):new Set(),eventInjected=false,seen=[],reconciliation;
const infoResponse=(id)=>{const data=new Uint8Array(14),view=new DataView(data.buffer);view.setUint16(0,id);view.setUint16(2,1000);data[4]=0x35;view.setUint32(5,pcm.length);data.set(new TextEncoder().encode(name),9);return data;};
const metadataResponse=(page,obj)=>{const json=new TextEncoder().encode(JSON.stringify(obj)),data=new Uint8Array(json.length+3);new DataView(data.buffer).setUint16(0,page);data.set(json,2);return data;};
const listResponse=page=>{const ids=page===0?[...present]:[];const data=new Uint8Array(2+ids.length*12),view=new DataView(data.buffer);view.setUint16(0,page);for(let n=0;n<ids.length;n++){const off=2+12*n;view.setUint16(off,ids[n]);data[off+2]=0x35;view.setUint32(off+3,pcm.length);data.set(new TextEncoder().encode(name),off+7);}return data;};
const emitChange=(type,id=8,filename=name)=>{eventInjected=true;present.add(id);const payload=Uint8Array.of(type,0,id,3,232,0,0,0,pcm.length,...new TextEncoder().encode(filename),0);const frame=new Uint8Array(11+packedLength(payload.length));frame.set([0xf0,...TE_MIDI_ID,0x33,MIDI_SYSEX_TE,0,0,TE_SYSEX_FILE,0]);packToBuffer(payload,frame.subarray(10,-1));frame[frame.length-1]=0xf7;midi.input.emit(frame);seen.push(['event-emit',type]);};
const midi=createFakeEpMidi({sku:'TE032AS001',onRequest:async({rawData})=>{
 switch(rawData[0]){
 case TE_SYSEX_FILE_INIT:return{payload:Uint8Array.of(0,0,0,2,0)};
 case TE_SYSEX_FILE_LIST:return{payload:listResponse((rawData[1]<<8)|rawData[2])};
 case TE_SYSEX_FILE_INFO:return{payload:infoResponse((rawData[1]<<8)|rawData[2])};
 case TE_SYSEX_FILE_GET:if(rawData[1]===0){const data=new Uint8Array(12),view=new DataView(data.buffer);view.setUint32(3,pcm.length);data.set(new TextEncoder().encode(name),7);return{payload:data};}return{payload:Uint8Array.of(0,0,...pcm)};
 case TE_SYSEX_FILE_METADATA:if(rawData[1]===TE_SYSEX_FILE_METADATA_GET){const id=(rawData[2]<<8)|rawData[3];return{payload:metadataResponse((rawData[4]<<8)|rawData[5],id===1000?{free_space_in_bytes:10000}:id===8&&eventInjected?{...meta,crc:91}:meta)};}seen.push(['native-metadata-set']);if(mode==='rollback'){emitChange(TE_SYSEX_FILE_EVENT_FILE_UPDATED);return{status:3};}return{};
 case TE_SYSEX_FILE_PUT:if(rawData[1]===0){seen.push(['native-put-init',...rawData.slice(0,11)]);if(unexpected){if(mode==='unexpected-fid-short')return{payload:new Uint8Array()};const id=mode==='unexpected-fid-outside'?1000:9;present.add(id);return{payload:Uint8Array.of(id>>8,id&255)};}if(mode!=='rollback'&&mode!=='upload-post-put')return{status:3};present.add(8);return{payload:Uint8Array.of(0,8)};}if(mode==='upload-post-put'&&rawData.length===4)emitChange(TE_SYSEX_FILE_EVENT_FILE_UPDATED);return{};
 case TE_SYSEX_FILE_DELETE:seen.push(['native-delete',...rawData]);present.delete(8);return{};
 default:return{};
 }
}});midi.install();
const {device,filesystem}=await importFilesystemPair();
try{
 filesystem.resetFileSystemState();await device.connectEp133();
 if(mode==='invalid-guard'){
   const start=midi.requests.length,valid=buildFilePutInitPayload(8,1000,pcm.length,'sample',meta);
   const project=buildFilePutInitPayload(1000,2000,pcm.length,'project',meta);
   const directory=buildFilePutInitPayload(8,1000,pcm.length,'folder',meta,{isDirectory:true});
   const empty=buildFilePutInitPayload(8,1000,0,'sample',meta);
   for(const payload of [buildFilePutDataPayload(0,pcm),project,directory,empty,Uint8Array.of(6,0,8)])
     await assert.rejects(()=>device.requestObservedSamplePutInit(payload,2000,()=>true,()=>true),/sample FILE_PUT INIT request/);
   await assert.rejects(()=>device.requestObservedSamplePutInit(valid,2000,null,()=>true),/sample FILE_PUT INIT request/);
   await assert.rejects(()=>device.requestObservedSamplePutInit(valid,2000,()=>true),/continuation authority/);
   await assert.rejects(()=>device.requestObservedSamplePutInit(valid,2000,()=>true,null),/continuation authority/);
   assert.deepEqual(midi.requests.slice(start),[],'narrow observed guard never dispatches invalid raw messages');
 }else{
 const sampleStore=createSampleStore(),folder={nodeId:1000,fileName:'/sounds',fileType:'folder'};
 const source={nodeId:7,fileName:'/sounds/kick',fileType:'file',fileSize:pcm.length,isReadable:true,isDeletable:true,isMovable:true};
 sampleStore.replaceFiles(isCopy?[folder,source]:[folder]);sampleStore.setSoundsParentId(1000);if(isCopy)sampleStore.setMetadata(7,meta);
 const rs=createMemorySampleRecoveryStore();const recoveryStore={...rs,persistent:true,async updateTransaction(id,patch){const j=patch.journal?.at(-1);if((isCopy||isOwnership)&&!eventInjected&&j?.phase==='MUTATE'&&j?.status==='started'&&j?.detail?.action==='upload'){if(isOwnership){eventInjected=true;dispatchDeviceRuntimeEvent({type:'OWNERSHIP_LOST'});dispatchDeviceRuntimeEvent({type:'OWNERSHIP_ACQUIRED'});seen.push(['lost-reacquired']);}else if(mode==='copy-source')emitChange(TE_SYSEX_FILE_EVENT_FILE_UPDATED,7);else emitChange(TE_SYSEX_FILE_EVENT_FILE_ADDED,8,mode==='copy-matching'?'mv007_008':name);}return rs.updateTransaction(id,patch);}};
 const runtime=createSampleTransactionRuntime({getConnectedDeviceInfo:device.getConnectedDeviceInfo,recoveryStore});
 const withFileTransaction=(label,operation,{strict=false}={})=>withFileTransportTransaction(label,async fileOps=>{const ops={...fileOps,uploadSampleToSlot:args=>uploadSampleToSlotWithTransport(args,fileOps)};return strict?runtime.run({label,operation,fileOps:ops}):operation(ops);},{strict});
 const events=createFileEventController({isConnected:device.isConnected,getDeviceSessionToken:device.getDeviceSessionToken,sampleStore,getSoundsParentId:()=>1000,getSoundsMetadata:()=>({}),withFileTransaction,fileItemFromInfo:info=>buildFileItemFromInfo(info,sampleStore.getFiles()),renderDeviceStats:noop,logTechnical:noop});
 const verification=createSampleVerificationController({sampleStore});
 const common={hasPendingIdentity:events.hasPendingIdentity,getDeviceRuntimeSnapshot,sampleStore,getSoundsParentId:()=>1000,getSoundsMetadata:()=>({free_space_in_bytes:10000}),withFileTransaction,isConnected:device.isConnected,isSynchronized:()=>true,captureBatchSession:()=>device.getDeviceSessionToken(),assertBatchSession:t=>assert.equal(t,device.getDeviceSessionToken()),getDeviceSessionToken:device.getDeviceSessionToken,getActiveDeviceProfile:()=>({sampleTransfers:true,playModes:[],advancedSampleMetadataWrites:true}),setMutating:noop,setGlobalProgress:noop,hideGlobalProgress:noop,renderDeviceStats:noop,logTechnical:noop,refreshSoundsRuntimeMetadata:ops=>ops.getFileMetadata(1000),assertSlotsEmpty:verification.assertSlotsEmpty,assertSlotsDeleted:verification.assertSlotsDeleted,fileItemFromInfo:info=>buildFileItemFromInfo(info,sampleStore.getFiles()),waitForMetadataUpdate:noop,syncMetadataAfterMutation:noop,prepareSampleLocalMetadata,normalizeFileName,readDevice:noop,markDeviceUnsafe:noop};
 const copy=createSampleCopyController({...common,prepareSampleTransferMetadata,createTransferFileName});
 const upload=createSampleUploadController({...common,getMemory:()=>null,getSoundFormats:()=>[],getDeviceConnectionEpoch:()=>1,isDeviceUnsafe:()=>false,setSoundsMetadata:noop,markUploadPending:events.markUploadPending,clearUploadPending:events.clearUploadPending,setTimeoutFn:noop,showError:noop,prepareSample:async()=>{if(mode==='upload')emitChange(TE_SYSEX_FILE_EVENT_FILE_ADDED);return{data:pcm.slice(),channels:1,samplerate:46875,format:'s16'};}});
 const off=device.onFileEvent(event=>{copy.observeFileEvent(event);upload.observeFileEvent?.(event);reconciliation=events.handleFileEvent(event);seen.push(['accepted',event.type,event.data.nodeId,events.hasPendingIdentity(8),sampleStore.getSlot(8).meta]);});
 const rOff=onDeviceRuntimeChange(state=>{copy.observeRuntime?.(state);upload.observeRuntime?.(state);});
 const start=midi.requests.length;
 const coordinator=createSampleTransferCoordinator({...common,hasPendingPropertyWrites:()=>false,hasPendingIdentity:events.hasPendingIdentity,copyTransfer:copy.copyTransfer});
 try{const result=isCopy?await coordinator.transfer([sampleStore.getSlot(7)],sampleStore.getSlot(8),{copy:true,draggedId:7}):await upload.uploadFilesToSlot(sampleStore.getSlot(8),[new File([pcm],'sample.wav',{type:'audio/wav'})]);seen.push(['result',result.successes,result.failures?.map(f=>f.error?.message)]);}catch(e){seen.push(['operation-error',e.message]);}
 await reconciliation;
 if(!unexpected)assert.ok(isOwnership?seen.some(x=>x[0]==='lost-reacquired'):seen.some(x=>x[0]==='accepted'&&x[2]===(mode==='copy-source'?7:8)),'exercise accepted external change');
 const actions=midi.requests.slice(start).map(r=>Array.from(r.rawData));
 const puts=actions.filter(r=>r[0]===TE_SYSEX_FILE_PUT&&r[1]===0),deletes=actions.filter(r=>r[0]===TE_SYSEX_FILE_DELETE);
 assert.deepEqual(deletes,[],'never send automatic DELETE against unverified replacement');
 if(unexpected){
   assert.equal(puts.length,1,'original PUT INIT reached native wire');
   assert.deepEqual(actions.filter(r=>r[0]===TE_SYSEX_FILE_PUT&&r[1]===1),[],'never stream PCM to unexpected acknowledged destination');
   assert.equal(seen.some(x=>x[0]==='native-metadata-set'),false);
   assert.equal(device.isDeviceUnsafe(),true,'unknown open stream must stay locked');
   const transaction=(await rs.listTransactions()).find(x=>x.status==='requires-recovery');
   assert.ok(transaction,'durable recovery must remain required');
   const evidence=collectSampleTransactionEvidence(transaction);
   const observed=mode==='unexpected-fid-short'?null:mode==='unexpected-fid-outside'?1000:9;
   assert.deepEqual(evidence.unexpectedPutIds,[observed]);
   assert.deepEqual(evidence.affectedSlots,observed===9?[8,9]:[8]);
   if(observed!==9)assert.equal(classifySampleTransactionResidualState(transaction,[{slot:8,present:false}]).acknowledgeSafe,false);
 }else if(mode==='rollback'||mode==='upload-post-put'){
   assert.equal(puts.length,1,'original upload reached native PUT');
   assert.equal(present.has(8),true,'preserve uncertain observed occupant');
   assert.ok((await rs.listTransactions()).some(x=>x.status==='requires-recovery'),'durable recovery must remain required');
   if(mode==='upload-post-put')assert.equal(seen.some(x=>x[0]==='native-metadata-set'),false,'never mutate metadata of replacement');
 }else assert.deepEqual(puts,[],'never send PUT INIT on stale selected origin');
 off();rOff();
 }
}finally{device.disconnectEp133();midi.restore();}
