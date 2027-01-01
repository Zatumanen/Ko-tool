import test from 'node:test';
import assert from 'node:assert/strict';
import{packedLength,packToBuffer,unpackInPlace}from '../js/ep133/packing.js';
import{parseIdentityResponse,isSupportedEpSku,buildTeSysex,encodeTeSysex,parseTeSysex}from '../js/ep133/sysex.js';

import{buildFileDeletePayload,buildFileInitPayload,buildFileListPayload,buildFileGetInitPayload,buildFileGetDataPayload,buildMetadataGetPayload,assertProjectWriteActiveGuard}from '../js/ep133/filesystem.js';
import{parseProjectArchive,validateProjectArchive,compareProjectArchiveMembers,patchProjectArchiveMembers,patchPadRecord,patchProjectPad,encodePatternMember,patchScenesMember,patchSettingsMember,patchFxSettingsMember,buildProjectFromNative,getProjectReferencedSampleSlots,preflightProjectSampleDependencies}from '../js/ep133/projectArchive.js';
import{getEpProjectProfile,assertProjectTransportSupported,assertProjectAuthoringSupported,assertProjectReloadSupported}from '../js/ep133/projectProfile.js';
import{CAPABILITY_EVIDENCE,capabilityEvidence,compareFirmwareVersions,firmwareMatchesRange,resolveCapabilityEvidence,canReadCapability,canPreserveCapability,canWriteCapability,assertCapabilityWritable}from '../js/ep133/capabilityEvidence.js';
import{CAPABILITY_KEYS,EVIDENCE_REGISTRY,validateEvidenceRegistry,listCapabilityEvidence,resolveRegisteredCapabilityEvidence}from '../js/ep133/evidenceRegistry.js';
import{readProjectModel,readProjectPattern,buildProjectFromModel}from '../js/ep133/projectReader.js';
import{createProjectSequencer}from '../js/ep133/projectSequencer.js';
import{auditProjectArchiveBytes}from '../js/ep133/projectHil.js';
import{PROJECT_RUNTIME_SETTLE_MS,createProjectRuntimeGate}from '../js/ep133/projectRuntime.js';
import{outputFileName}from '../js/output-name.js';
import{normalizeFileName,stripSampleUploadPrefix}from '../js/ep133/sampleFilesystem.js';
import{pickerTypesForFile}from '../js/save-file.js';
const writeTarText=(bytes,offset,length,text)=>{
  for(let i=0;i<length;i++)bytes[offset+i]=0;
  for(let i=0;i<text.length&&i<length;i++)bytes[offset+i]=text.charCodeAt(i);
};
const makeTarMember=(path,data=new Uint8Array(),type='0')=>{
  const payload=data instanceof Uint8Array?data:new Uint8Array(data);
  const header=new Uint8Array(512);
  writeTarText(header,0,100,path);
  writeTarText(header,100,8,type==='5'?'0000755\0':'0000644\0');
  if(payload.length)writeTarText(header,124,12,payload.length.toString(8)+'\0');
  header[156]=type.charCodeAt(0);
  header.fill(0x20,148,156);
  let checksum=0;
  for(const byte of header)checksum+=byte;
  const checksumText=checksum.toString(8)+'\0';
  writeTarText(header,148,8,checksumText);
  for(let i=148+checksumText.length;i<156;i++)header[i]=0x20;
  const padded=new Uint8Array(Math.ceil(payload.length/512)*512);
  padded.set(payload);
  return[header,padded];
};
const makeProjectTar=members=>{
  const chunks=[];
  let size=1024;
  for(const member of members){
    const pair=makeTarMember(member.path,member.data,member.type||'0');
    chunks.push(...pair);
    size+=pair[0].length+pair[1].length;
  }
  const out=new Uint8Array(size);
  let offset=0;
  for(const chunk of chunks){out.set(chunk,offset);offset+=chunk.length;}
  return out;
};
const validPadRecord=()=>{
  const pad=new Uint8Array(26);
  pad[1]=1;
  pad[16]=100;
  pad[20]=255;
  pad[24]=60;
  return pad;
};
const notePattern=()=>Uint8Array.from([0,1,1,0,0,0,0,60,100,24,0,0]);
const ep40NotePattern=()=>Uint8Array.from([1,1,0xff,0xff,1,0,0,0,0,60,100,24,0,0]);
const validEp40PadRecord=()=>{
  const pad=new Uint8Array(29);
  pad[1]=1;
  pad[16]=100;
  pad[20]=255;
  pad[24]=60;
  return pad;
};
const scenesWithA1=()=>{
  const scenes=new Uint8Array(712);
  scenes.set([0,0,0,0,0,4,4],0);
  for(let scene=0;scene<99;scene++){
    const offset=7+scene*6;
    scenes[offset+4]=4;
    scenes[offset+5]=4;
  }
  scenes[7]=1;
  return scenes;
};

test('external Font Awesome stylesheet is pinned by SRI',async()=>{
  const fs=await import('node:fs/promises');
  const html=await fs.readFile(new URL('../index.html',import.meta.url),'utf8');
  const link=html.match(/<link[^>]+font-awesome\/6\.4\.0\/css\/all\.min\.css[^>]*>/)?.[0]||'';
  assert.match(link,/integrity="sha512-iecdLmaskl7CVkqkXNQ\/ZH\/XLlvWZOJyj7Yy7tcenmpD1ypASozpmT\/E0iPtmFIB46ZmdtAc9eNBvH0H\/ZpiBw=="/);
  assert.match(link,/crossorigin="anonymous"/);
  assert.match(link,/referrerpolicy="no-referrer"/);
});

test('processed output filenames replace the source extension',()=>{
  assert.equal(outputFileName('song.wav'),'song_x2.wav');
  assert.equal(outputFileName('take.final.wav'),'take.final_x2.wav');
  assert.equal(outputFileName('beat.mp3'),'beat_x2.wav');
  assert.equal(outputFileName('README'),'README_x2.wav');
});


test('save picker advertises the real output container',()=>{
  assert.deepEqual(pickerTypesForFile('beat_x2.wav','audio/wav'),[{description:'WAV audio',accept:{'audio/wav':['.wav']}}]);
  assert.deepEqual(pickerTypesForFile('drums_x2.zip','application/zip'),[{description:'ZIP archive',accept:{'application/zip':['.zip']}}]);
});
test('7-bit packing roundtrip',()=>{for(const length of [0,1,7,8,31,433]){const data=Uint8Array.from({length},(_,i)=>(i*37+129)&255);const out=new Uint8Array(packedLength(length));if(length)packToBuffer(data,out);const decoded=unpackInPlace(out);assert.deepEqual([...decoded],[...data]);}});
test('TE SysEx frame roundtrip',()=>{const payload=Uint8Array.from([0,127,128,255,42]);const frame=buildTeSysex(5,payload,123);const parsed=parseTeSysex(frame.bytes);assert.equal(parsed.command,5);assert.deepEqual([...parsed.rawData],[...payload]);});

test('TE SysEx golden request vector matches the production frame and packed7 layout',()=>{
  const payload=Uint8Array.from([0x80,0x01,0xff,0x7f,0x00,0x55,0xaa]);
  const frame=encodeTeSysex(5,payload,0x33,0x123);
  assert.equal(frame.id,0x123);
  assert.deepEqual([...frame.bytes],[
    0xf0,0x00,0x20,0x76,0x33,0x40,0x62,0x23,0x05,
    0x45,0x00,0x01,0x7f,0x7f,0x00,0x55,0x2a,0xf7
  ]);
});

test('TE SysEx golden response vector strips raw status before unpacking payload',()=>{
  const bytes=Uint8Array.from([
    0xf0,0x00,0x20,0x76,0x33,0x40,0x22,0x23,0x05,0x00,
    0x45,0x00,0x01,0x7f,0x7f,0x00,0x55,0x2a,0xf7
  ]);
  const parsed=parseTeSysex(bytes);
  assert.equal(parsed.isRequest,false);
  assert.equal(parsed.requestId,0x123);
  assert.equal(parsed.status,0);
  assert.deepEqual([...parsed.rawData],[0x80,0x01,0xff,0x7f,0x00,0x55,0xaa]);
});

test('TE request id zero is reserved for identity pending',()=>{
  for(let i=0;i<4096;i++)assert.notEqual(buildTeSysex(5,new Uint8Array(),0,'request-id-zero-test').id,0);
});

test('EP-133 identity parser',()=>{const p=32,a=1;const response=Uint8Array.from([0xF0,0x7E,0x00,0x06,0x02,0x00,0x20,0x76,p&127,p>>7,a&127,a>>7,0,0,0,0,0xF7]);assert.equal(parseIdentityResponse(response).sku,'TE032AS001');});


test('capability evidence never promotes observed or preserve-only data to write permission',()=>{
  const verified=capabilityEvidence(CAPABILITY_EVIDENCE.HARDWARE_VERIFIED,{read:true,preserve:true,source:'HIL'});
  const official=capabilityEvidence(CAPABILITY_EVIDENCE.OFFICIAL_TOOL_OBSERVED,{read:true,preserve:true});
  const captured=capabilityEvidence(CAPABILITY_EVIDENCE.CAPTURE_OBSERVED,{read:true,preserve:true});
  const preserved=capabilityEvidence(CAPABILITY_EVIDENCE.PRESERVE_ONLY,{read:true,preserve:true});
  const unsafe=capabilityEvidence(CAPABILITY_EVIDENCE.UNSAFE,{read:false,preserve:false});
  assert.equal(canWriteCapability(verified),true);
  assert.equal(canWriteCapability(official),false);
  assert.equal(canWriteCapability(captured),false);
  assert.equal(canWriteCapability({...captured,write:true}),false);
  assert.equal(canWriteCapability(preserved),false);
  assert.equal(canPreserveCapability(captured),true);
  assert.equal(canReadCapability(preserved),true);
  assert.equal(canReadCapability(unsafe),false);
  assert.throws(()=>assertCapabilityWritable(captured,'captured field'),/capture-observed/);
});

test('firmware-scoped evidence grants write only inside the verified range',()=>{
  const evidence=capabilityEvidence(CAPABILITY_EVIDENCE.HARDWARE_VERIFIED,{
    read:true,preserve:true,source:'HIL',firmwareRange:{min:'2.5.1',max:'2.5.3'}
  });
  assert.equal(compareFirmwareVersions('2.5.1','2.5.0'),1);
  assert.equal(compareFirmwareVersions('2.5.1','2.5.1.0'),0);
  assert.equal(compareFirmwareVersions('0.100.38','0.99.99'),1);
  assert.equal(compareFirmwareVersions('not-a-version','2.5.1'),null);
  assert.equal(firmwareMatchesRange('2.5.2',evidence.firmwareRange),true);
  assert.equal(firmwareMatchesRange('2.6.0',evidence.firmwareRange),false);

  const matched=resolveCapabilityEvidence(evidence,'2.5.2');
  assert.equal(matched.level,CAPABILITY_EVIDENCE.HARDWARE_VERIFIED);
  assert.equal(matched.firmwareMatch,true);
  assert.equal(canWriteCapability(matched),true);

  for(const firmware of ['', '2.5.0','2.6.0']){
    const unresolved=resolveCapabilityEvidence(evidence,firmware);
    assert.equal(unresolved.level,CAPABILITY_EVIDENCE.UNVERIFIED);
    assert.equal(unresolved.firmwareMatch,false);
    assert.equal(canReadCapability(unresolved),true);
    assert.equal(canPreserveCapability(unresolved),true);
    assert.equal(canWriteCapability(unresolved),false);
    assert.match(unresolved.reason,/Authoring is disabled/);
  }
});

test('evidence registry is complete, uniquely scoped, and keeps provenance with explicit rights',()=>{
  assert.equal(validateEvidenceRegistry(),true);
  assert.equal(EVIDENCE_REGISTRY.length,30);
  const ids=new Set(EVIDENCE_REGISTRY.map(record=>record.id));
  assert.equal(ids.size,EVIDENCE_REGISTRY.length);

  for(const sku of ['TE032AS001','TE032AS005','TE032AS006']){
    const records=listCapabilityEvidence({sku});
    assert.equal(records.length,10);
    assert.deepEqual(
      new Set(records.map(record=>record.capability)),
      new Set(Object.values(CAPABILITY_KEYS))
    );
    for(const record of records){
      assert.match(record.recordedAt,/^\d{4}-\d{2}-\d{2}$/);
      assert.equal(typeof record.rights.read,'boolean');
      assert.equal(typeof record.rights.write,'boolean');
      assert.equal(typeof record.rights.preserve,'boolean');
      assert.equal(record.rights.write,record.level===CAPABILITY_EVIDENCE.HARDWARE_VERIFIED);
    }
  }

  const verified=listCapabilityEvidence({
    sku:'TE032AS001',
    capability:CAPABILITY_KEYS.PROJECT_AUTHORING
  })[0];
  assert.equal(verified.id,'ep133-project-authoring-os-2.5.1');
  assert.equal(verified.sourceType,'hil');
  assert.deepEqual(verified.firmwareRange,{min:'2.5.1',max:'2.5.1'});
  assert.equal(verified.rights.write,true);

  const medieval=listCapabilityEvidence({
    sku:'TE032AS005',
    capability:CAPABILITY_KEYS.PROJECT_AUTHORING
  })[0];
  assert.equal(medieval.sourceType,'unverified');
  assert.equal(medieval.rights.write,false);
  assert.equal(medieval.artifactId,null);
});

test('registered evidence resolves firmware scope without losing registry provenance',()=>{
  const verified=resolveRegisteredCapabilityEvidence(
    'TE032AS006',CAPABILITY_KEYS.SAMPLE_TRANSFERS,'2.5.1'
  );
  assert.equal(verified.level,CAPABILITY_EVIDENCE.HARDWARE_VERIFIED);
  assert.equal(verified.evidenceId,'ep40-sample-transfers-os-2.5.1');
  assert.equal(verified.sourceType,'hil');
  assert.equal(verified.recordedAt,'2026-09-30');
  assert.equal(canWriteCapability(verified),true);

  const future=resolveRegisteredCapabilityEvidence(
    'TE032AS006',CAPABILITY_KEYS.SAMPLE_TRANSFERS,'2.5.2'
  );
  assert.equal(future.level,CAPABILITY_EVIDENCE.UNVERIFIED);
  assert.equal(future.baseLevel,CAPABILITY_EVIDENCE.HARDWARE_VERIFIED);
  assert.equal(future.evidenceId,'ep40-sample-transfers-os-2.5.1');
  assert.equal(future.firmwareMatch,false);
  assert.equal(canReadCapability(future),true);
  assert.equal(canPreserveCapability(future),true);
  assert.equal(canWriteCapability(future),false);

  const unknown=resolveRegisteredCapabilityEvidence(
    'TE032AS999',CAPABILITY_KEYS.SAMPLE_METADATA,'2.5.1'
  );
  assert.equal(unknown.level,CAPABILITY_EVIDENCE.UNVERIFIED);
  assert.equal(canReadCapability(unknown),false);
  assert.match(unknown.reason,/No evidence registry entry exists/);
});

test('device and project profiles share the compatibility matrix and evidence facade',async()=>{
  const fs=await import('node:fs/promises');
  const [deviceProfile,projectProfile,registry,capabilities,matrix]=await Promise.all([
    fs.readFile(new URL('../js/ep133/deviceProfile.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/projectProfile.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/evidenceRegistry.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/deviceCapabilities.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/deviceCompatibilityMatrix.js',import.meta.url),'utf8')
  ]);
  for(const source of [deviceProfile,projectProfile]){
    assert.match(source,/getEpCompatibility/);
    assert.match(source,/resolveDeviceCapabilities/);
    assert.doesNotMatch(source,/resolveRegisteredCapabilityEvidence/);
    assert.doesNotMatch(source,/capabilityEvidence\(/);
  }
  assert.match(capabilities,/resolveRegisteredCapabilityEvidence/);
  assert.match(registry,/hardware-verified|HARDWARE_VERIFIED/);
  assert.match(registry,/firmwareRange/);
  assert.match(registry,/recordedAt/);
  assert.match(registry,/artifactId/);
  assert.match(matrix,/DEVICE_COMPATIBILITY_MATRIX/);
});

test('EP-series identity accepts supported TE032 SKUs',()=>{
  for(const sku of ['TE032AS001','TE032AS005','TE032AS006'])assert.equal(isSupportedEpSku(sku),true);
  assert.equal(isSupportedEpSku('TE032AS002'),false);
  assert.equal(isSupportedEpSku('TE010AS033'),false);
});

test('EP SKU profiles keep device-specific play modes and gate writes by firmware evidence',()=>{
  const ep133=getEpDeviceProfile('TE032AS001','2.5.1');
  const ep1320=getEpDeviceProfile('TE032AS005','1.0.2');
  const ep40=getEpDeviceProfile('TE032AS006','2.5.1');
  assert.deepEqual(ep133.playModes,['oneshot','key','legato']);
  assert.deepEqual(ep1320.playModes,['oneshot','key','legato']);
  assert.deepEqual(ep40.playModes,['oneshot','key','legato','loop']);
  assert.equal(ep133.advancedSampleMetadataWrites,true);
  assert.equal(ep40.advancedSampleMetadataWrites,true);
  assert.equal(ep1320.advancedSampleMetadataWrites,false);
  assert.equal(ep1320.sampleTransfers,false);
  assert.equal(ep133.evidence.sampleMetadata.level,CAPABILITY_EVIDENCE.HARDWARE_VERIFIED);
  assert.equal(ep133.evidence.sampleMetadata.firmwareMatch,true);
  assert.deepEqual(ep133.evidence.sampleMetadata.firmwareRange,{min:'2.5.1',max:'2.5.1'});
  assert.equal(ep40.evidence.sampleTransfers.level,CAPABILITY_EVIDENCE.HARDWARE_VERIFIED);
  assert.equal(ep1320.evidence.sampleMetadata.level,CAPABILITY_EVIDENCE.UNVERIFIED);
  assert.equal(canWriteCapability(ep1320.evidence.sampleMetadata),false);

  for(const firmware of ['', '2.5.2','3.0.0']){
    const future=getEpDeviceProfile('TE032AS001',firmware);
    assert.equal(future.advancedSampleMetadataWrites,false);
    assert.equal(future.sampleTransfers,false);
    assert.equal(future.evidence.sampleMetadata.level,CAPABILITY_EVIDENCE.UNVERIFIED);
    assert.equal(future.evidence.sampleMetadata.firmwareMatch,false);
    assert.equal(canReadCapability(future.evidence.sampleMetadata),true);
    assert.equal(canPreserveCapability(future.evidence.sampleMetadata),true);
  }

  for(const profile of [ep133,ep1320,ep40]){
    assert.equal(profile.sampleBars.authoring,false);
    assert.deepEqual(profile.sampleBars.writeValues,[]);
    assert.equal(profile.sampleBars.evidence.level,CAPABILITY_EVIDENCE.PRESERVE_ONLY);
    assert.match(profile.sampleBars.evidence.source,/power-of-2[- ]clamp/);
    assert.equal(canWriteCapability(profile.sampleBars.evidence),false);
  }
  assert.deepEqual(ep1320.fallbackTabs,ep40.fallbackTabs);
  assert.deepEqual(getEpDeviceProfile('TE032AS005','1.5').fallbackTabs.map(tab=>tab.range),[[1,69],[70,114],[115,127],[128,155],[156,220],[221,999]]);
  assert.deepEqual(ep40.fallbackTabs.map(tab=>tab.range),[[1,99],[100,199],[200,299],[300,399],[400,499],[500,599],[600,699],[700,799],[800,899],[900,999]]);
});

import{createSampleSlots,EP_SAMPLE_SLOT_COUNT,DEFAULT_SAMPLE_TABS,getSampleDisplayName,calculateSampleDuration,findNextFreeSampleSlot,canTransferMoveSample,planSampleTransferTargets}from '../js/ep133/sampleMemory.js';
import{getEpDeviceProfile}from '../js/ep133/deviceProfile.js';
import{requestRead,parseFileEvent,formatDeviceRejection,parseFirmwareDebugFrame}from '../js/ep133/device.js';
import{parseMetadataResponse,calculateMaxPayloadLength,buildFilePutInitPayload,buildFilePutDataPayload,buildFileInfoPayload,buildFileMovePayload,parseFileMoveResponse,buildMetadataSetPayload,prepareSampleTransferMetadata,prepareSampleWritableMetadata,prepareSampleCreateMetadata,prepareSampleLocalMetadata,createTransferFileName,validateFileGetChunk,validateFilePutPage}from '../js/ep133/filesystem.js';
test('My EP upload records are verified by the connected EP before showing success',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/sampleUploadController.js',import.meta.url),'utf8');
  assert.match(source,/await fileOps\.getFileInfo\(fileId\)/);
  assert.match(source,/await fileOps\.getFileMetadata\(fileId\)/);
  assert.match(source,/await verifySamplePcm\(fileOps,fileId,expectedPcm/);
  assert.match(source,/sampleStore\.upsertFile\(completedUpload\.fileItem,\{state:'ready',verification:'verified'/);
  assert.match(source,/sampleStore\.setMetadata\(target\.id,completedUpload\.actual,\{verification:'verified'\}\)/);
  assert.match(source,/void hydrateUploadedFileItem\(id\)/);
});

test('local uploaded sample metadata keeps transport fields needed by My EP rows',()=>{
  const metadata={
    name:'kick',
    channels:1,
    samplerate:32000,
    format:'s16',
    'sound.pitch':-12,
    'sound.playmode':'oneshot',
    'envelope.release':255,
    'time.mode':'off'
  };
  const local=prepareSampleLocalMetadata(metadata,{
    allowedPlayModes:['oneshot','key','legato'],
    allowAdvancedMetadata:true,
    barWriteMode:'omit'
  });
  assert.equal(local.name,'kick');
  assert.equal(local.channels,1);
  assert.equal(local.samplerate,32000);
  assert.equal(local.format,'s16');
  assert.equal(local['sound.pitch'],-12);
  assert.equal(local['sound.playmode'],'oneshot');
  assert.equal(local['envelope.release'],255);
  assert.equal(local['time.mode'],'off');
});

test('EP uploader always starts at the next free slot, including single-file drops',()=>{
  const slots=createSampleSlots([
    {nodeId:1,fileName:'/sounds/one',fileSize:2},
    {nodeId:3,fileName:'/sounds/three',fileSize:2},
    {nodeId:4,fileName:'/sounds/four',fileSize:2}
  ]);
  assert.equal(findNextFreeSampleSlot(slots,1),2);
  assert.equal(findNextFreeSampleSlot(slots,2),2);
  assert.equal(findNextFreeSampleSlot(slots,3),5);
  assert.equal(findNextFreeSampleSlot(slots,999),999);
  slots[998].file={name:'last'};
  assert.equal(findNextFreeSampleSlot(slots,999),-1);
});

test('My EP styles are isolated from the SpeedUpperCut base stylesheet',async()=>{
  const fs=await import('node:fs/promises');
  const [base,myEp,html]=await Promise.all([
    fs.readFile(new URL('../css/base.css',import.meta.url),'utf8'),
    fs.readFile(new URL('../css/my-ep.css',import.meta.url),'utf8'),
    fs.readFile(new URL('../index.html',import.meta.url),'utf8')
  ]);
  assert.doesNotMatch(base,/\.ep133-/);
  assert.match(myEp,/\.ep133-browser/);
  assert.match(html,/css\/my-ep\.css\?v=20261001-1/);
});

test('My EP browser modules pass a real Node syntax check',async()=>{
  const {execFileSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  for(const relative of ['../js/ep133/ui.js','../js/ep133/ui/sampleLibrarySync.js','../js/ep133/ui/samplePropertiesController.js','../js/ep133/ui/sampleReadController.js','../js/ep133/ui/sampleDeleteController.js','../js/ep133/ui/sampleUploadController.js','../js/ep133/ui/sampleMoveController.js','../js/ep133/ui/sampleCopyController.js','../js/ep133/ui/sampleRenameController.js','../js/ep133/ui/sampleTransferCoordinator.js','../js/ep133/ui/sampleVerification.js','../js/ep133/ui/deviceView.js','../js/ep133/ui/deviceSessionOwnership.js','../js/ep133/ui/globalSearchController.js','../js/ep133/ui/projectReadOnlyController.js','../js/ep133/ui/projectEditorController.js','../js/ep133/ui/projectSequencerController.js','../js/ep133/ui/backupRestoreController.js','../js/ep133/sampleProperties.js','../js/ep133/sampleStore.js','../js/ep133/sampleMemory.js','../js/ep133/capabilityEvidence.js','../js/ep133/evidenceRegistry.js','../js/ep133/deviceProfile.js','../js/ep133/projectProfile.js','../js/ep133/projectRuntime.js','../js/ep133/projectDependencies.js','../js/ep133/projectEditor.js','../js/ep133/projectSequencerUi.js','../js/ep133/backupBundle.js','../js/ep133/projectRecovery.js','../js/ep133/projectTransactionJournal.js','../js/ep133/projectFilesystem.js','../js/ep133/projectArchive.js','../js/ep133/projectReader.js','../js/ep133/projectSequencer.js','../js/ep133/projectHil.js','../js/ep133/deviceOperationCoordinator.js','../js/ep133/device.js','../js/ep133/fileProtocol.js','../js/ep133/sampleFilesystem.js','../js/ep133/fileScheduler.js','../js/ep133/fileTransport.js','../js/ep133/filesystem.js','../js/ep133/audio.js']){
    execFileSync(process.execPath,['--check',fileURLToPath(new URL(relative,import.meta.url))],{stdio:'pipe'});
  }
});


test('EP connection requires model agreement and scopes the AS002 GREET alias',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/device.js',import.meta.url),'utf8');
  assert.match(source,/const baseSku=String\(metadata\?\.base_sku\|\|''\)\.toUpperCase\(\)/);
  assert.match(source,/identitySku!=='TE032AS002'&&baseSku&&baseSku!==identitySku/);
  assert.match(source,/const effectiveSku=identitySku==='TE032AS002'&&baseSku==='TE032AS001'\s*\?baseSku:identitySku/);
  assert.match(source,/isDiscoverableEpIdentitySku\(parsed\.sku\)/);
  assert.match(source,/const identity=assertDeviceIdentity\(\{/);
  assert.match(source,/validateFirmware\(identity\.sku,metadata\)/);
  assert.match(source,/const verifiedInfo=\{sku:identity\.sku,identitySku:found\.parsed\.sku,baseSku:baseSku\|\|null,metadata\}/);
  assert.match(source,/deviceInfo=\{\.\.\.verifiedInfo,recoveryIdentityProof\}/);
});

test('SpeedUpperCut lazy-loads the My EP dependency graph',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/app.js',import.meta.url),'utf8');
  assert.doesNotMatch(source,/^import\{initEp133Browser\}from/m);
  assert.match(source,/import\('\.\/ep133\/ui\.js\?v=20261001-1'\)/);
  assert.match(source,/myEpIcon\?\.addEventListener\('click',[\s\S]*\{once:true\}\)/);
  assert.match(source,/myEpIcon\?\.addEventListener\('keydown',lazyMyEpKeydown\)/);
  assert.match(source,/removeEventListener\('keydown',lazyMyEpKeydown\)/);
});

test('My EP checks device file size, name and PCM metadata before advancing the upload queue',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/sampleUploadController.js',import.meta.url),'utf8');
  assert.match(source,/for\(let index=0;index<targets\.length;index\+\+\)/);
  assert.match(source,/await runUploadTransaction\(async fileOps=>\{/);
  assert.match(source,/await assertSlotsEmpty\(\[target\.id\],fileOps\)/);
  assert.match(source,/Number\(fileItem\.fileSize\)!==prepared\.data\.byteLength/);
  assert.match(source,/Uploaded sample name differs from device metadata readback/);
  assert.match(source,/Uploaded sample audio parameters differ from device readback/);
});

test('SpeedUpperCut statistics separate disk file size from offline EP PCM storage',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/app.js',import.meta.url),'utf8');
  assert.match(source,/FILE SIZE/);
  assert.match(source,/EP STORAGE/);
  assert.match(source,/Direct import estimate/);
  assert.match(source,/sourceEpStorage/);
  assert.match(source,/epStorage/);
  assert.doesNotMatch(source,/Space saved:/);
});

test('My EP cache-busting chain keeps deep EP modules on the same release token',async()=>{
  const fs=await import('node:fs/promises');
  const read=path=>fs.readFile(new URL('../'+path,import.meta.url),'utf8');
  const [html,app,ui,workspace,index]=await Promise.all([
    read('index.html'),read('js/app.js'),read('js/ep133/ui.js'),read('js/ep133/ui/createEpWorkspace.js'),read('js/ep133/index.js')
  ]);
  const token=html.match(/js\/app\.js\?v=([^"']+)/)?.[1];
  assert.ok(token);
  const fileProtocol=await read('js/ep133/fileProtocol.js');
  const sampleFilesystem=await read('js/ep133/sampleFilesystem.js');
  const projectFilesystem=await read('js/ep133/projectFilesystem.js');
  const projectDependencies=await read('js/ep133/projectDependencies.js');
  const projectEditor=await read('js/ep133/projectEditor.js');
  const projectSequencerUi=await read('js/ep133/projectSequencerUi.js');
  const backupBundle=await read('js/ep133/backupBundle.js');
  const projectRecovery=await read('js/ep133/projectRecovery.js');
  const projectTransactionJournal=await read('js/ep133/projectTransactionJournal.js');
  const filesystem=await read('js/ep133/filesystem.js');
  const fileScheduler=await read('js/ep133/fileScheduler.js');
  const fileTransport=await read('js/ep133/fileTransport.js');
  const sampleLibrarySync=await read('js/ep133/ui/sampleLibrarySync.js');
  const samplePropertiesController=await read('js/ep133/ui/samplePropertiesController.js');
  const sampleReadController=await read('js/ep133/ui/sampleReadController.js');
  const sampleDeleteController=await read('js/ep133/ui/sampleDeleteController.js');
  const sampleUploadController=await read('js/ep133/ui/sampleUploadController.js');
  const sampleMoveController=await read('js/ep133/ui/sampleMoveController.js');
  const sampleCopyController=await read('js/ep133/ui/sampleCopyController.js');
  const sampleStore=await read('js/ep133/sampleStore.js');
  const sampleMemory=await read('js/ep133/sampleMemory.js');
  const globalSearchController=await read('js/ep133/ui/globalSearchController.js');
  const projectReadOnlyController=await read('js/ep133/ui/projectReadOnlyController.js');
  const projectEditorController=await read('js/ep133/ui/projectEditorController.js');
  const projectSequencerController=await read('js/ep133/ui/projectSequencerController.js');
  const backupRestoreController=await read('js/ep133/ui/backupRestoreController.js');
  const deviceSessionOwnership=await read('js/ep133/ui/deviceSessionOwnership.js');
  const connectionLifecycle=await read('js/ep133/ui/connectionLifecycle.js');
  assert.equal(app.includes("./ep133/ui.js?v="+token),true);
  assert.equal(ui.includes("./ui/createEpWorkspace.js?v="+token),true);
  assert.equal(workspace.includes("../deviceRuntime.js"),true);
  assert.doesNotMatch(workspace,/deviceRuntime\.js\?v=/);
  assert.equal(workspace.includes("../index.js?v="+token),true);
  assert.equal(workspace.includes("./sampleUploadController.js?v="+token),true);
  assert.equal(workspace.includes("./sampleMoveController.js?v="+token),true);
  assert.equal(workspace.includes("./sampleCopyController.js?v="+token),true);
  assert.equal(workspace.includes("../deviceProfile.js?v="+token),true);
  assert.equal(workspace.includes("./samplePropertiesController.js?v="+token),true);
  assert.equal(workspace.includes("../sampleStore.js?v="+token),true);
  assert.equal(workspace.includes("../sampleMemory.js?v="+token),true);
  assert.equal(workspace.includes("./sessionGuard.js?v="+token),true);
  assert.equal(workspace.includes("./feedback.js?v="+token),true);
  assert.equal(workspace.includes("./fileModel.js?v="+token),true);
  assert.equal(workspace.includes("./fileEvents.js?v="+token),true);
  assert.equal(workspace.includes("./connectionLifecycle.js?v="+token),true);
  assert.equal(workspace.includes("./projectReadOnlyController.js?v="+token),true);
  assert.equal(workspace.includes("./projectEditorController.js?v="+token),true);
  assert.equal(workspace.includes("./projectSequencerController.js?v="+token),true);
  assert.equal(workspace.includes("./backupRestoreController.js?v="+token),true);
  assert.equal(projectReadOnlyController.includes("summarizeProjectReadOnly"),true);
  assert.equal(projectEditorController.includes("../projectEditor.js?v="+token),true);
  assert.equal(projectSequencerController.includes("../projectSequencerUi.js?v="+token),true);
  assert.equal(backupRestoreController.includes("../backupBundle.js?v="+token),true);
  assert.equal(connectionLifecycle.includes("./deviceSessionOwnership.js?v="+token),true);
  assert.equal(deviceSessionOwnership.includes("ep-sample-util"),true);
  assert.equal(workspace.includes("./sampleLibrarySync.js?v="+token),true);
  assert.equal(workspace.includes("./sampleReadController.js?v="+token),true);
  assert.equal(workspace.includes("./sampleDeleteController.js?v="+token),true);
  assert.equal(workspace.includes("./sampleUploadController.js?v="+token),true);
  assert.equal(samplePropertiesController.includes("../sampleProperties.js?v="+token),true);
  assert.equal(sampleReadController.includes("../audio.js?v="+token),true);
  assert.equal(sampleDeleteController.includes('../constants.js?v='+token),true);
  assert.equal(sampleDeleteController.includes('../deviceCapabilities.js?v='+token),true);
  assert.equal((sampleDeleteController.match(/from [\'\"]/g)||[]).length,2);
  assert.equal(sampleUploadController.includes("../audio.js?v="+token),true);
  assert.equal(workspace.includes("./devicePadSelectionController.js?v="+token),true);
  assert.equal(sampleUploadController.includes("./fileModel.js?v="+token),false);
  assert.equal(sampleMoveController.includes('../constants.js?v='+token),true);
  assert.equal((sampleMoveController.match(/from [\'\"]/g)||[]).length,1);
  for(const controller of [sampleCopyController,sampleUploadController])
    assert.equal(controller.includes('./samplePcmVerification.js?v='+token),true);
  assert.doesNotMatch(await read('js/ep133/ui/samplePcmVerification.js'),/from [\'\"]/);
  assert.equal(sampleLibrarySync.includes("../sampleStore.js?v="+token),true);
  assert.equal(sampleStore.includes("./sampleMemory.js?v="+token),true);
  assert.equal(sampleMemory.includes("./ui/globalSearchController.js?v="+token),true);
  assert.equal(globalSearchController.includes("filterSampleSearchResults"),true);
  assert.equal(index.includes("./filesystem.js?v="+token),true);
  assert.equal(index.includes("./device.js?v="+token),true);
  assert.equal(index.includes("./capabilityEvidence.js?v="+token),true);
  assert.equal(index.includes("./projectReader.js?v="+token),true);
  assert.equal(index.includes("./projectEditor.js?v="+token),true);
  assert.equal(index.includes("./projectDependencies.js?v="+token),true);
  assert.equal(index.includes("./backupBundle.js?v="+token),true);
  assert.equal(index.includes("./projectRecovery.js?v="+token),true);
  assert.equal(backupBundle.includes("../zip.js?v="+token),true);
  assert.equal(index.includes("./projectTransactionJournal.js?v="+token),true);
  assert.equal(projectFilesystem.includes("./projectArchive.js?v="+token),true);
  assert.equal(projectFilesystem.includes("./projectReader.js?v="+token),true);
  assert.equal(projectFilesystem.includes("preflightProjectSampleDependencies"),true);
  assert.equal(projectFilesystem.includes("./projectRecovery.js?v="+token),true);
  assert.equal(projectDependencies.includes("buildProjectDependencyReport"),true);
  assert.equal(projectEditor.includes("./projectReader.js?v="+token),true);
  assert.equal(projectEditor.includes("./projectArchive.js?v="+token),true);
  assert.equal(projectFilesystem.includes("./projectTransactionJournal.js?v="+token),true);
  assert.equal(projectFilesystem.includes("./projectProfile.js?v="+token),true);
  assert.equal(projectFilesystem.includes("./projectRuntime.js?v="+token),true);
  assert.equal(index.includes("./projectSequencer.js?v="+token),true);
  assert.equal(index.includes("./projectSequencerUi.js?v="+token),true);
  assert.equal(index.includes("./projectHil.js?v="+token),true);
  const [reader,sequencer,hil,deviceProfile,projectProfile,evidenceRegistry]=await Promise.all([
    read('js/ep133/projectReader.js'),read('js/ep133/projectSequencer.js'),read('js/ep133/projectHil.js'),
    read('js/ep133/deviceProfile.js'),read('js/ep133/projectProfile.js'),read('js/ep133/evidenceRegistry.js')
  ]);
  assert.equal(reader.includes("./projectArchive.js?v="+token),true);
  assert.equal(sequencer.includes("./projectArchive.js?v="+token),true);
  assert.equal(sequencer.includes("./projectReader.js?v="+token),true);
  assert.equal(projectSequencerUi.includes("./projectSequencer.js?v="+token),true);
  assert.equal(hil.includes("./filesystem.js?v="+token),true);
  assert.equal(hil.includes("./projectReader.js?v="+token),true);
  assert.equal(filesystem.includes("./device.js?v="+token),true);
  assert.equal(filesystem.includes("./fileTransport.js?v="+token),true);
  assert.equal(filesystem.includes("./fileProtocol.js?v="+token),true);
  assert.equal(filesystem.includes("./sampleFilesystem.js?v="+token),true);
  assert.equal(filesystem.includes("./projectFilesystem.js?v="+token),true);
  assert.equal(filesystem.includes("./projectRecovery.js?v="+token),true);
  assert.equal(projectRecovery.includes("indexedDB"),true);
  assert.equal(projectTransactionJournal.includes("PRECHECK"),true);
  assert.equal(fileTransport.includes("./device.js?v="+token),true);
  assert.equal(fileTransport.includes("./fileScheduler.js?v="+token),true);
  assert.equal(fileTransport.includes("./fileProtocol.js?v="+token),true);
  assert.equal(index.includes("./evidenceRegistry.js?v="+token),true);
  assert.equal(deviceProfile.includes("./deviceCompatibilityMatrix.js?v=20261008-1"),true);
  assert.equal(projectProfile.includes("./deviceCompatibilityMatrix.js?v=20261008-1"),true);
  assert.equal(evidenceRegistry.includes("./deviceCompatibilityMatrix.js?v=20261008-1"),true);
  assert.equal(evidenceRegistry.includes("./capabilityEvidence.js?v="+token),true);
});

test('My EP loads sample-bank tabs from /sounds metadata like the reference tool',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/sampleLibrarySync.js',import.meta.url),'utf8');
  assert.match(source,/withFileTransaction\('sample library bootstrap',operation\)/);
  assert.match(source,/fileOps\.listDirectory\(0,'\/'\)/);
  assert.match(source,/fileOps\.listDirectory\(soundsParentId,'\/sounds',onSoundsPage,onSoundEntry\)/);
  assert.match(source,/const soundsMetadata=await fileOps\.getFileMetadata\(soundsParentId\)/);
  assert.match(source,/const activeTabs=resolveSampleTabs\(soundsMetadata\?\.tabs,activeDeviceProfile\.fallbackTabs\)/);
  assert.match(source,/memory\.setTabs\(activeTabs,preferredTabIndex\)/);
});

test('sample memory creates 999 slots and maps sound node id to slot',()=>{
  const slots=createSampleSlots([
    {nodeId:1,fileName:'/sounds/kick.wav',fileSize:1234},
    {nodeId:137,fileName:'/sounds/bass.wav',fileSize:5678},
    {nodeId:1000,fileName:'/sounds/ignored.wav',fileSize:1},
    {nodeId:50,fileName:'/other/file.wav',fileSize:1}
  ]);
  assert.equal(slots.length,EP_SAMPLE_SLOT_COUNT);
  assert.equal(slots[0].file.name,'kick.wav');
  assert.equal(slots[136].file.name,'bass.wav');
  assert.equal(slots[2].file,null);
  assert.deepEqual(DEFAULT_SAMPLE_TABS.map(x=>x.range),[[1,99],[100,199],[200,299],[300,399],[400,499],[500,599],[600,699],[700,799],[800,899],[900,999]]);
});


test('EP sample duration matches the reference PCM length calculation',()=>{
  const slot={file:{size:93750},meta:{samplerate:46875,channels:1}};
  assert.equal(calculateSampleDuration(slot),1);
  assert.equal(calculateSampleDuration({file:{size:46874},meta:{samplerate:46875,channels:1}})<1,true);
  assert.equal(calculateSampleDuration({file:{size:100},meta:{}}),null);
});

test('My EP leaves Space unused and previews occupied samples on Arrow navigation',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/sampleMemory.js',import.meta.url),'utf8');
  assert.doesNotMatch(source,/event\.key===' '/);
  assert.match(source,/event\.key==='ArrowUp'\|\|event\.key==='ArrowDown'/);
  assert.match(source,/setSelection\(\[target\],target,\{preview:!!slots\[target-1\]\?\.file/);
});

test('sample display name prefers device metadata name over filesystem slot filename',()=>{
  const slots=createSampleSlots([{nodeId:7,fileName:'/sounds/007.wav',fileSize:123}]);
  slots[6].meta={name:'my-kick.wav'};
  assert.equal(getSampleDisplayName(slots[6]),'my-kick.wav');
});


test('EP metadata response parser reads JSON text and completion marker',()=>{
  const bytes=Uint8Array.from([0,0,...new TextEncoder().encode('{"name":"kick_808.wav"}'),0]);
  assert.deepEqual(parseMetadataResponse(bytes,0),{text:'{"name":"kick_808.wav"}',done:true});
});

test('EP metadata GET is permitted by the read-only request gate',()=>{
  assert.equal(typeof requestRead,'function');
});


test('EP device rejection preserves the firmware reason text',()=>{
  const raw=new TextEncoder().encode('invalid id\0');
  assert.equal(formatDeviceRejection({status:3,rawData:raw}),'EP-series device returned status 3: invalid id');
  assert.equal(formatDeviceRejection({status:3,rawData:new Uint8Array()}),'EP-series device returned status 3');
});

test('EP firmware debug frames are detected before normal protocol parsing',()=>{
  const frame=Uint8Array.from([0xF0,0x00,0x20,0x76,0x33,0x33,...new TextEncoder().encode('err lfs 6327'),0xF7]);
  assert.equal(parseFirmwareDebugFrame(frame),'err lfs 6327');
  assert.equal(parseFirmwareDebugFrame(Uint8Array.from([0xF0,0x00,0x20,0x76,0x33,0x40,0xF7])),null);
});

test('EP firmware debug frames stay production-compatible outside strict transactions',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/device.js',import.meta.url),'utf8');
  const start=source.indexOf('const debugText=parseFirmwareDebugFrame(data)');
  const block=source.slice(start,source.indexOf("if(data[1]===0x7E)",start));
  assert.match(block,/console\.warn\('EP firmware\/debug SysEx:',debugText\)/);
  assert.match(block,/if\(strictFirmwareDebugDepth>0\)enterUnsafeState/);
  assert.doesNotMatch(block,/if\(debugText\)\{\s*enterUnsafeState/);
});

test('EP strict project transactions passively preflight firmware debug loops before sending requests',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/device.js',import.meta.url),'utf8');
  assert.match(source,/const FIRMWARE_DEBUG_PREFLIGHT_MS=1200,FIRMWARE_DEBUG_GRACE_MS=2500/);
  const start=source.indexOf('export async function passiveFirmwareDebugPreflight');
  const end=source.indexOf('export async function withStrictFirmwareDebugGuard',start);
  const block=source.slice(start,end);
  assert.match(block,/const sequence=firmwareDebugSequence/);
  assert.match(block,/await new Promise\(resolve=>setTimeout\(resolve,wait\)\)/);
  assert.match(block,/firmwareDebugSequence!==sequence/);
  const guard=source.slice(end,source.indexOf('export function formatDeviceRejection',end));
  assert.match(guard,/if\(strictFirmwareDebugDepth===0&&preflightMs>0\)await passiveFirmwareDebugPreflight/);
  assert.ok(guard.indexOf('passiveFirmwareDebugPreflight')<guard.indexOf('strictFirmwareDebugDepth+=1'));
});

test('EP strict transactions use a post-timeout debug grace window while normal requests keep the 2s timeout',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/device.js',import.meta.url),'utf8');
  const start=source.indexOf('async function sendRequest');
  const end=source.indexOf('export async function connectEp133',start);
  const block=source.slice(start,end);
  assert.match(block,/timeout=2000/);
  assert.match(block,/if\(strictFirmwareDebugDepth>0\)/);
  assert.match(block,/pending\.delete\(frame\.id\)/);
  assert.match(block,/setTimeout\(resolve,FIRMWARE_DEBUG_GRACE_MS\)/);
  assert.match(block,/Firmware debug SysEx started after request timeout/);
});

test('EP request timeouts match TE while interrupted streams keep the safety lock',async()=>{
  const fs=await import('node:fs/promises');
  const deviceSource=await fs.readFile(new URL('../js/ep133/device.js',import.meta.url),'utf8');
  const transportSource=await fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8');
  assert.match(deviceSource,/async function sendRequest\(command,payload=new Uint8Array\(\),timeout=2000,canDispatch,dispatchVetoMessage\)/);
  assert.match(deviceSource,/export function requestRead\(command,payload=new Uint8Array\(\),timeout=2000\)/);
  assert.match(deviceSource,/export function requestFile\(command,payload=new Uint8Array\(\),timeout=2000\)/);
  const sendStart=deviceSource.indexOf('async function sendRequest');
  const timerStart=deviceSource.indexOf('const timer=setTimeout',sendStart);
  const timerBlock=deviceSource.slice(timerStart,deviceSource.indexOf('pending.set',timerStart));
  assert.match(timerBlock,/error\.name='EPSeriesTimeoutError'/);
  assert.match(timerBlock,/if\(strictFirmwareDebugDepth>0\)/);
  assert.match(timerBlock,/if\(firmwareDebugSequence!==sequence\)\{\s*enterUnsafeState/);
  assert.match(timerBlock,/\}\s*finishReject\(error\);\s*\},timeout\)/);
  assert.match(transportSource,/FILE_PUT stream was interrupted before EOF/);
  assert.match(transportSource,/FILE_GET stream was interrupted before the declared byte count/);
  assert.match(transportSource,/Paged METADATA SET was interrupted before EOF/);
});

test('EP transfer metadata preserves reference TE fields with required playmode release coupling',()=>{
  assert.deepEqual(
    prepareSampleTransferMetadata({
      channels:1,samplerate:46875,format:'s16',crc:123,
      name:'kick','sound.playmode':'oneshot','envelope.release':255,'time.mode':'off',
      'sample.start':-1,'sample.end':100,'sample.mode':'multi',
      regions:[{'sample.start':0,'sample.end':100}],'sound.pitch':0
    }),
    {
      channels:1,samplerate:46875,format:'s16',name:'kick',
      'sound.playmode':'oneshot','envelope.release':255,'time.mode':'off',
      'sample.start':-1,'sample.end':100,'sample.mode':'multi',
      regions:[{'sample.start':0,'sample.end':100}],'sound.pitch':0
    }
  );
  assert.deepEqual(
    prepareSampleTransferMetadata({'time.mode':2,name:'short'}),
    {'time.mode':'bar',name:'short'}
  );
  assert.throws(
    ()=>prepareSampleTransferMetadata({'sound.playmode':'oneshot',name:'no-release'}),
    /requires 'envelope.release'/
  );
});

test('EP post-upload metadata preserves TE start end mode and regions',()=>{
  assert.deepEqual(
    prepareSampleWritableMetadata({
      channels:1,samplerate:46875,format:'s16',crc:123,name:'kick',
      'sample.start':-1,'sample.end':100,'sample.mode':'multi',
      'sound.playmode':'oneshot','envelope.release':255,'sound.pitch':2,'time.mode':'free',
      regions:[{'sample.start':0,'sample.end':100}]
    }),
    {
      name:'kick','sample.start':-1,'sample.end':100,'sample.mode':'multi',
      'sound.playmode':'oneshot','envelope.release':255,'sound.pitch':2,'time.mode':'free',
      regions:[{'sample.start':0,'sample.end':100}]
    }
  );
});


test('EP writable metadata excludes unverified keys and transport-only fields',()=>{
  assert.deepEqual(
    prepareSampleWritableMetadata({
      name:'kick',channels:2,samplerate:46875,format:'s16',crc:123,
      'sound.future':{enabled:true},'sample.experimental':[1,2,3],'sound.rootnote':64
    }),
    {name:'kick','sound.rootnote':64}
  );
  assert.deepEqual(
    prepareSampleWritableMetadata({'sound.future':1},{allowAdvancedMetadata:false}),
    {}
  );
});

test('EP upload create metadata is limited to the official stream fields',()=>{
  assert.deepEqual(
    prepareSampleCreateMetadata({
      name:'Kick Long Filename.wav',channels:2,samplerate:46875,format:'s16',crc:123,
      'sound.pitch':2,regions:[{start:0,end:100}]
    }),
    {name:'kick lo.filename',channels:2,samplerate:46875,format:'s16',crc:123}
  );
  assert.deepEqual(
    prepareSampleCreateMetadata({name:'bad',channels:3,samplerate:1,format:'f32'}),
    {name:'bad'}
  );
});

test('EP writable sample metadata follows current TE validators and preserves nonempty modes',()=>{
  assert.deepEqual(
    prepareSampleWritableMetadata({
      name:'Safe.wav','sound.playmode':'loop','envelope.release':255,'sound.bpm':60,
      'sound.amplitude':200,'sound.rootnote':1,'sample.start':-1
    }),
    {name:'safe','sound.playmode':'loop','envelope.release':255,'sound.bpm':60,'sound.amplitude':200,'sound.rootnote':1,'sample.start':-1}
  );
  assert.deepEqual(
    prepareSampleWritableMetadata({
      name:'Safe.wav','sound.playmode':'future-mode','envelope.release':64,'time.mode':'free','sound.bars':3,
      'sound.pitch':99,'sound.pan':17,'sound.bpm':181,'sound.amplitude':201,'sound.rootnote':0
    }),
    {name:'safe','sound.playmode':'future-mode','envelope.release':64,'time.mode':'free','sound.bars':3,'sound.bpm':181}
  );
});

test('sample writable metadata preserves the hardware-verified 1..200 BPM range',()=>{
  assert.equal(prepareSampleWritableMetadata({'sound.bpm':1})['sound.bpm'],1);
  assert.equal(prepareSampleWritableMetadata({'sound.bpm':200})['sound.bpm'],200);
  assert.equal('sound.bpm' in prepareSampleWritableMetadata({'sound.bpm':0}),false);
  assert.equal('sound.bpm' in prepareSampleWritableMetadata({'sound.bpm':201}),false);
});

test('EP metadata keeps TE forward-compatible strings but enforces explicit device whitelists',()=>{
  assert.throws(
    ()=>prepareSampleWritableMetadata({'sound.playmode':'loop','envelope.release':255},{allowedPlayModes:['oneshot','key','legato']}),
    /not allowed by the connected EP profile/
  );
  assert.equal(
    prepareSampleWritableMetadata({'sound.playmode':'future-mode','envelope.release':15})['sound.playmode'],
    'future-mode'
  );
  assert.deepEqual(
    prepareSampleTransferMetadata({'sound.playmode':'future-mode','envelope.release':15}),
    {'sound.playmode':'future-mode','envelope.release':15}
  );
  assert.throws(
    ()=>prepareSampleWritableMetadata({'sound.playmode':'key'}),
    /requires 'envelope.release'/
  );
  assert.throws(
    ()=>prepareSampleTransferMetadata({'sound.playmode':'key'}),
    /requires 'envelope.release'/
  );
  assert.equal(
    prepareSampleWritableMetadata({'sound.playmode':1,'envelope.release':15})['sound.playmode'],
    'key'
  );
  assert.equal(prepareSampleWritableMetadata({'time.mode':2})['time.mode'],'bar');
});

test('Medieval profile fails closed for unverified advanced sample metadata writes',()=>{
  const source={
    name:'chant','sound.playmode':'oneshot','envelope.release':255,
    'sound.pitch':2,'time.mode':'bpm','sound.bpm':120,'sound.bars':2
  };
  assert.deepEqual(
    prepareSampleWritableMetadata(source,{
      allowedPlayModes:['oneshot','key','legato'],
      allowAdvancedMetadata:false,
      allowedBarValues:[1,2]
    }),
    {name:'chant'}
  );
});

test('EP metadata preserves unknown values only without an explicit device whitelist',()=>{
  assert.throws(
    ()=>prepareSampleWritableMetadata({'sound.bars':4},{allowedBarValues:[1,2]}),
    /not allowed by the connected EP profile/
  );
  assert.throws(
    ()=>prepareSampleTransferMetadata({'sound.bars':4},{allowedBarValues:[1,2]}),
    /not allowed by the connected EP profile/
  );
  assert.deepEqual(prepareSampleWritableMetadata({'sound.bars':4}),{'sound.bars':4});
  assert.deepEqual(prepareSampleWritableMetadata({'sound.bars':4},{barWriteMode:'omit'}),{});
  assert.throws(
    ()=>prepareSampleWritableMetadata({'sound.bars':4},{barWriteMode:'verified'}),
    /requires an explicit verified value set/
  );
  assert.deepEqual(
    prepareSampleWritableMetadata({'sound.bars':2},{barWriteMode:'verified',allowedBarValues:[1,2]}),
    {'sound.bars':2}
  );
  assert.deepEqual(prepareSampleWritableMetadata({'time.mode':'reverse'}),{'time.mode':'reverse'});
  assert.deepEqual(prepareSampleTransferMetadata({'sound.bars':4}),{'sound.bars':4});
  assert.deepEqual(
    prepareSampleTransferMetadata({'sound.playmode':'future-mode','envelope.release':15}),
    {'sound.playmode':'future-mode','envelope.release':15}
  );
  assert.throws(
    ()=>prepareSampleTransferMetadata(
      {'sound.playmode':'loop','envelope.release':255},
      {allowedPlayModes:['oneshot','key','legato']}
    ),
    /not allowed by the connected EP profile/
  );
});

test('EP slot transfer uses a temporary filesystem name and rolls back created destinations before source deletion',async()=>{
  assert.equal(createTransferFileName(7,42),'mv007_042');
  const fs=await import('node:fs/promises');
  const sampleSource=await fs.readFile(new URL('../js/ep133/sampleFilesystem.js',import.meta.url),'utf8');
  const copySource=await fs.readFile(new URL('../js/ep133/ui/sampleCopyController.js',import.meta.url),'utf8');
  assert.match(sampleSource,/const displayName=metadataNameIsPrepared/);
  assert.match(sampleSource,/nameIsPrepared:true/);
  assert.match(sampleSource,/filename:wireName/);
  assert.match(copySource,/const transferName=createTransferFileName\(source\.id,target\.id\)/);
  assert.match(copySource,/if\(!created\.includes\(createdId\)\)created\.push\(createdId\)/);
  assert.match(copySource,/for\(const id of \[\.\.\.created\]\.reverse\(\)\)/);
});

test('EP sample layer validates metadata before injected PUT metadata SET FILE_INIT transport',async()=>{
  const fs=await import('node:fs/promises');
  const [sample,filesystem]=await Promise.all([
    fs.readFile(new URL('../js/ep133/sampleFilesystem.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/filesystem.js',import.meta.url),'utf8')
  ]);
  const validation=sample.indexOf('const writableMetadata=prepareSampleWritableMetadata');
  const put=sample.indexOf('const fileId=await putFile(',validation);
  const metadata=sample.indexOf('await setFileMetadata(fileId,writableMetadata',put);
  const init=sample.indexOf('await initFileSystem()',metadata);
  assert.ok(validation>=0&&put>validation&&metadata>put&&init>metadata);
  assert.doesNotMatch(sample,/requestFile|requestRead|fileScheduler|runFileOperation/);
  assert.match(filesystem,/const sampleUploadForTransport=\(args,fileOps\)=>uploadSampleToSlotWithTransport/);
  assert.match(filesystem,/export function uploadSampleToSlot\(args\)[\s\S]*withFileTransportTransaction\([\s\S]*\{strict:true\}/);
});

test('all public mutating FILE APIs use the strict firmware debug guard',async()=>{
  const fs=await import('node:fs/promises');
  const [transport,filesystem]=await Promise.all([
    fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/filesystem.js',import.meta.url),'utf8')
  ]);
  assert.match(transport,/function runGuardedFileMutation\(label,operation\)\{[\s\S]*runFileOperation\(\(\)=>withStrictFirmwareDebugGuard\(operation,label\),label,\{mode:'mutation'\}\)/);
  assert.match(transport,/export async function putFile\(args\)\{return runGuardedFileMutation\('FILE_PUT mutation'/);
  assert.match(transport,/export async function deleteFile[\s\S]*runGuardedFileMutation\('FILE_DELETE mutation'/);
  assert.match(transport,/export async function moveFile[\s\S]*runGuardedFileMutation\('FILE_MOVE mutation'/);
  assert.match(transport,/export async function setFileMetadata[\s\S]*runGuardedFileMutation\('METADATA_SET mutation'/);
  assert.match(filesystem,/withFileTransportTransaction\([\s\S]*'sample upload transaction'[\s\S]*\{strict:true\}/);
});

test('EP FILE init ambiguity and browser lock guards remain explicit',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8');
  assert.match(source,/FILE_PUT init timed out after request dispatch; device write state is unknown/);
  assert.match(source,/FILE_GET init timed out after request dispatch; device read state is unknown/);
  assert.match(source,/Paged METADATA SET init timed out after request dispatch; device write state is unknown/);
  assert.match(source,/navigator\?\.locks/);
});

test('My EP native MOVE never falls back to copy-delete or PCM readback',async()=>{
  const fs=await import('node:fs/promises');
  const transfer=await fs.readFile(new URL('../js/ep133/ui/sampleTransferCoordinator.js',import.meta.url),'utf8');
  const move=await fs.readFile(new URL('../js/ep133/ui/sampleMoveController.js',import.meta.url),'utf8');
  assert.match(transfer,/if\(copy\)return copyTransfer\(plan,sourceById,canonicalSources\)/);
  assert.match(transfer,/return moveTransfer\(plan,sourceById,\{hasPendingIdentity\}\)/);
  assert.doesNotMatch(transfer,/getFile\(/);
  assert.doesNotMatch(transfer,/deleteFile\(/);
  assert.match(move,/await fileOps\.getFile\(snapshot\.nodeId\)/);
  assert.doesNotMatch(move,/getFile\(sourceNodeId\)/);
  assert.doesNotMatch(move,/deleteFile\(/);
});

test('My EP confirms destructive deletes through authoritative /sounds LIST',async()=>{
  const fs=await import('node:fs/promises');
  const verification=await fs.readFile(new URL('../js/ep133/ui/sampleVerification.js',import.meta.url),'utf8');
  const source=await fs.readFile(new URL('../js/ep133/ui/sampleDeleteController.js',import.meta.url),'utf8');
  assert.match(verification,/const assertSlotsDeleted=async\(ids,fileOps=null\)=>/);
  assert.match(verification,/const files=await readAuthoritativeFiles\(fileOps\)/);
  assert.match(source,/await assertDeleteTargetUnchanged\(slot,fileOps\)/);
  assert.match(source,/await assertSlotsDeleted\(canonicalTargets\.map\(slot=>slot\.id\),fileOps\)/);
});

test('My EP keeps event-first metadata sync lease-aware for destructive mutations but not the normal upload fast path',async()=>{
  const fs=await import('node:fs/promises');
  const ui=await fs.readFile(new URL('../js/ep133/ui/createEpWorkspace.js',import.meta.url),'utf8');
  const deletes=await fs.readFile(new URL('../js/ep133/ui/sampleDeleteController.js',import.meta.url),'utf8');
  const uploads=await fs.readFile(new URL('../js/ep133/ui/sampleUploadController.js',import.meta.url),'utf8');
  assert.match(ui,/const waitForMetadataUpdate=nodeId=>waitForFileEvent/);
  assert.match(ui,/\{timeout:500\}/);
  assert.match(ui,/const readMetadata=fileOps\?\.getFileMetadata\|\|getFileMetadata/);
  assert.match(ui,/const metadata=event\?\.data\?\.metadata\|\|await readMetadata\(nodeId\)/);
  const uploadStart=uploads.indexOf('const uploadFilesToSlot=async');
  const uploadBlock=uploads.slice(uploadStart);
  const uploadSuccess=uploadBlock.slice(0,uploadBlock.indexOf('}catch(error){'));
  assert.doesNotMatch(uploadSuccess,/waitForMetadataUpdate\(soundsParentId\)/);
  assert.doesNotMatch(uploadSuccess,/syncMetadataAfterMutation\(soundsParentId/);
  assert.match(deletes,/const metadataUpdate=waitForMetadataUpdate\(soundsParentId\)/);
  assert.match(deletes,/await syncMetadataAfterMutation\(soundsParentId,metadataUpdate,fileOps\)/);
});

test('My EP aborts batches when the connected MIDI session changes',async()=>{
  const fs=await import('node:fs/promises');
  const device=await fs.readFile(new URL('../js/ep133/device.js',import.meta.url),'utf8');
  const ui=await fs.readFile(new URL('../js/ep133/ui/createEpWorkspace.js',import.meta.url),'utf8');
  const batchControllers=await Promise.all([
    '../js/ep133/ui/sampleLibrarySync.js',
    '../js/ep133/ui/sampleReadController.js',
    '../js/ep133/ui/sampleDeleteController.js',
    '../js/ep133/ui/sampleUploadController.js',
    '../js/ep133/ui/sampleMoveController.js',
    '../js/ep133/ui/sampleCopyController.js'
  ].map(path=>fs.readFile(new URL(path,import.meta.url),'utf8')));
  const {createSessionGuard}=await import('../js/ep133/ui/sessionGuard.js');
  assert.match(device,/export function getDeviceSessionToken\(\)/);
  assert.match(device,/connectionEpoch,output\?\.id/);
  assert.match(ui,/createSessionGuard\(getDeviceSessionToken\)/);
  for(const source of batchControllers)assert.match(source,/assertBatchSession\(sessionToken\)/);
  let token='session-a';
  const guard=createSessionGuard(()=>token);
  const captured=guard.captureBatchSession();
  assert.equal(captured,'session-a');
  guard.assertBatchSession(captured);
  token='session-b';
  assert.throws(()=>guard.assertBatchSession(captured),/EP device connection changed during the operation; batch aborted/);
  token=null;
  assert.throws(()=>guard.captureBatchSession(),/EP device is disconnected/);
});

test('EP native MOVE can verify source and destination CRC without downloading PCM',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8');
  const start=source.indexOf('async function moveFileUnlocked');
  const end=source.indexOf('export async function moveFile',start);
  const block=source.slice(start,end);
  assert.match(block,/const sourceMetadata=await getMetadataByNodeId\(fileId\)/);
  assert.match(block,/sourceCrc=normalizeCrc\(sourceMetadata\?\.crc\)/);
  assert.match(block,/metadata=await getMetadataByNodeId\(moved\.newFileId\)/);
  assert.match(block,/crcVerified=destinationCrc!==null&&destinationCrc===sourceCrc/);
  assert.doesNotMatch(block,/getFileUnlocked\(/);
});

test('EP MOVE reuses a verified source CRC without skipping destination CRC verification',async()=>{
  const fs=await import('node:fs/promises');
  const transport=await fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8');
  const move=await fs.readFile(new URL('../js/ep133/ui/sampleMoveController.js',import.meta.url),'utf8');
  const section=transport.slice(transport.indexOf('async function moveFileUnlocked'),
    transport.indexOf('export async function moveFile'));
  assert.match(section,/expectedSourceCrc/);
  assert.match(section,/sourceCrc=normalizeCrc\(expectedSourceCrc\)/);
  assert.match(section,/if\(sourceCrc===null\)\{[\s\S]*?getMetadataByNodeId\(fileId\)/);
  assert.match(section,/metadata=await getMetadataByNodeId\(moved\.newFileId\)/);
  assert.match(section,/crcVerified=destinationCrc!==null&&destinationCrc===sourceCrc/);
  assert.match(move,/source\.verification\?\.metadata==='verified'/);
  assert.match(move,/expectedSourceCrc/);
  assert.match(move,/verifyCrc:true/);
});

test('EP sample reorder uses one native FILE_MOVE transaction and resolves the authoritative destination',async()=>{
  assert.equal(canTransferMoveSample({file:{name:'kick'},node:{isReadable:false,isDeletable:false,isMovable:false}}),true);
  assert.equal(canTransferMoveSample({file:null,node:{isMovable:true}}),false);
  const fs=await import('node:fs/promises');
  const move=await fs.readFile(new URL('../js/ep133/ui/sampleMoveController.js',import.meta.url),'utf8');
  const transfer=await fs.readFile(new URL('../js/ep133/ui/sampleTransferCoordinator.js',import.meta.url),'utf8');
  assert.match(move,/await fileOps\.moveFile\(sourceNodeId,soundsParentId,target\.id,\{\s*verifyCrc:true,expectedSourceCrc,expectedObservedSourceCrc:expected\.originalCrc,\s*canDispatchObservedMove:sourceCrc=>\{/);
  assert.match(move,/canDispatchObservedMove:sourceCrc=>\{[\s\S]*?assertPair\(\)/);
  assert.match(move,/assertPlanRevisions\(\);assertLease\(\)/);
  assert.match(move,/verifyNativeProjectSlotMove\(snapshot\.data,readback\.data/);
  assert.match(move,/markDeviceUnsafe\(reason\)/);
  assert.match(move,/if\(moved\.crcVerified!==true\)/);
  assert.match(move,/applyNativeMoveLocally\(source,target,moved\)/);
  assert.match(move,/const item=fileItemFromInfo\(moved\.info\)/);
  assert.match(move,/await fileOps\.getFile\(snapshot\.nodeId\)/);
  assert.doesNotMatch(move,/getFile\(sourceNodeId\)/);
  assert.doesNotMatch(move,/getFileMetadata\(/);
  assert.match(transfer,/return moveTransfer\(plan,sourceById,\{hasPendingIdentity\}\)/);
  assert.doesNotMatch(transfer,/NATIVE FILE_MOVE FAILED/);
});

test('My EP suppresses its own FILE_MOVED event and reconciles external moves in one read lease',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/fileEvents.js',import.meta.url),'utf8');
  const move=await fs.readFile(new URL('../js/ep133/ui/sampleMoveController.js',import.meta.url),'utf8');
  assert.match(source,/const pendingNativeMoveEvents=new Map\(\)/);
  assert.match(source,/marker\.session===getDeviceSessionToken\(\)/);
  assert.match(source,/if\(pendingNativeMoveEvents\.get\(key\)===marker\)pendingNativeMoveEvents\.delete\(key\)/);
  assert.match(source,/observation=observeNodes\(\[oldId,newId\]\)[\s\S]*if\(suppressionFor\(pendingNativeMoveEvents,key\)\)return/);
  assert.match(source,/withFileTransaction\('FILE event reconciliation',operation\)/);
  assert.match(source,/const info=await fileOps\.getFileInfo\(newId\)/);
  assert.match(source,/metadata=await readIdentityMetadata\(newId,observation,fileOps\)/);
  assert.match(source,/metadata=await fileOps\.getFileMetadata\(nodeId\)/);
  assert.match(source,/if\(!destinationCurrent\(\)\)\{retireSource\(\);return;\}/);
  assert.match(source,/event\.type===TE_SYSEX_FILE_EVENT_FILE_MOVED[\s\S]*await syncMovedFile\(payload,observation\)/);
  const movedBlock=source.match(/if\(event\.type===TE_SYSEX_FILE_EVENT_FILE_MOVED\)\{[\s\S]*?\n      \}/)?.[0]||'';
  assert.doesNotMatch(movedBlock,/readDevice\(/);
  assert.match(move,/suppressNativeMoveEvent\(sourceNodeId,target\.id\)/);
  assert.match(move,/clearNativeMoveSuppression\(sourceNodeId,target\.id\)/);
});

test('EP FILE payload sizing matches the authoritative 7-bit transport formula',()=>{
  assert.equal(calculateMaxPayloadLength(512-6),433);
  assert.equal(calculateMaxPayloadLength(1024-6),881);
});

test('EP FILE golden payload vectors match production big-endian framing',()=>{
  assert.deepEqual([...buildFileInitPayload()],[1,1,0x00,0x40,0x00,0x00]);
  assert.deepEqual([...buildFileListPayload(0x1234,1000)],[4,0x12,0x34,0x03,0xe8]);
  assert.deepEqual([...buildFileGetInitPayload(0x1234,0x01020304)],[3,0,0x12,0x34,1,2,3,4]);
  assert.deepEqual([...buildFileGetDataPayload(0xabcd)],[3,1,0xab,0xcd]);
  assert.deepEqual(
    [...buildMetadataGetPayload(1000,2,'active')],
    [7,2,0x03,0xe8,0,2,0x61,0x63,0x74,0x69,0x76,0x65,0]
  );
});

test('EP FILE_INFO payload uses the imported STAT opcode',()=>{
  assert.deepEqual([...buildFileInfoPayload(817)],[11,3,49]);
});

test('EP FILE_MOVE payload and response use the official three-u16 big-endian layout',()=>{
  assert.deepEqual([...buildFileMovePayload(7,1000,42)],[12,0,7,3,232,0,42]);
  assert.deepEqual(parseFileMoveResponse(Uint8Array.from([0,7,3,232,0,42])),{oldFileId:7,parentId:1000,newFileId:42});
  assert.throws(()=>buildFileMovePayload(7,1000,0x10000),/destination id must be a 16-bit integer/);
});

test('EP native FILE_MOVE mirrors TE timeout recovery and resolves FILE_INFO after init',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8');
  const start=source.indexOf('async function moveFileUnlocked');
  const end=source.indexOf('export async function moveFile',start);
  const block=source.slice(start,end);
  assert.match(block,/\{timeout=2000,verifyCrc=false,expectedSourceCrc=null,expectedObservedSourceCrc=null,canDispatchObservedMove\}=\{\}/);
  assert.match(block,/observedCrc!==null&&sourceCrc!==observedCrc/);
  assert.match(block,/requestObservedSampleMove\(payload,timeout,\(\)=>typeof canDispatchObservedMove==='function'&&canDispatchObservedMove\(sourceCrc\)===true\)/);
  assert.match(block,/if\(!isRequestTimeoutError\(error\)\)throw error/);
  assert.match(block,/timedOut=true/);
  assert.match(block,/await initFileSystemUnlocked\(\)/);
  assert.match(block,/const info=await getFileInfoUnlocked\(moved\.newFileId\)/);
  assert.match(block,/return\{\.\.\.moved,info,timedOut,metadata,sourceCrc,destinationCrc,crcVerified\}/);
});

test('EP FILE_PUT init targets the requested destination slot',()=>{
  const payload=buildFilePutInitPayload(127,42,1234,'kick 808',{channels:2,samplerate:46875,format:'s16'});
  const view=new DataView(payload.buffer);
  assert.equal(payload[0],2);
  assert.equal(payload[1],0);
  assert.equal(payload[2],5);
  assert.equal(view.getUint16(3),127);
  assert.equal(view.getUint16(5),42);
  assert.equal(view.getUint32(7),1234);
  assert.equal(new TextDecoder().decode(payload.slice(11)).startsWith('kick 808'),true);
  assert.equal(payload[19],0);
});

test('EP project archive PUT uses directory flags',()=>{const payload=buildFilePutInitPayload(1234,42,99,'01',null,{isDirectory:true,capabilities:[4]});assert.equal(payload[2],6);assert.equal(new DataView(payload.buffer).getUint16(3),1234);assert.equal(new DataView(payload.buffer).getUint16(5),42);});

test('EP project TAR validator accepts a minimal safe EP-133 project',()=>{
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:validPadRecord()},
    {path:'patterns/a01',data:notePattern()}
  ]);
  const parsed=parseProjectArchive(tar);
  assert.equal(parsed.length,2);
  assert.deepEqual(validateProjectArchive(tar),{
    members:2,files:2,directories:0,pads:1,patterns:1,scenes:0,live:0,unknownFiles:0,profile:'ep133'
  });
});

test('EP project TAR validator blocks firmware-dangerous pattern and pad headers',()=>{
  const badPattern=notePattern();
  badPattern[0]=3;
  assert.throws(()=>validateProjectArchive(makeProjectTar([{path:'patterns/a01',data:badPattern}])),/nonzero pattern header byte 0/);
  const badPad=validPadRecord();
  badPad[0]=1;
  assert.throws(()=>validateProjectArchive(makeProjectTar([{path:'pads/a/p01',data:badPad}])),/nonzero validity byte/);
});

test('EP-133 project writes reject the unsafe 27-byte Sample-Tool pad form',()=>{
  const pad=new Uint8Array(27);
  pad.set(validPadRecord());
  assert.throws(()=>validateProjectArchive(makeProjectTar([{path:'pads/a/p01',data:pad}])),/pad-record size 27/);
});

test('EP project TAR validator clamps automation by rejecting values above 32767',()=>{
  const pattern=Uint8Array.from([0,1,1,0,0,0,1,0,0,0,0x80,0]);
  assert.throws(()=>validateProjectArchive(makeProjectTar([{path:'patterns/a01',data:pattern}])),/automation record 0 exceeds 32767/);
});

test('EP project TAR validator rejects partial-zero scenes, missing patterns, and invalid unused scene signatures',()=>{
  const partial=scenesWithA1();
  assert.throws(()=>validateProjectArchive(makeProjectTar([
    {path:'patterns/a01',data:notePattern()},
    {path:'scenes',data:partial}
  ])),/partial-zero group-pattern reference/);
  const missing=scenesWithA1();
  missing.set([1,1,1,1],7);
  assert.throws(()=>validateProjectArchive(makeProjectTar([{path:'scenes',data:missing}])),/references missing patterns\/a01/);
  const empty=scenesWithA1();
  empty[7]=0;
  empty[11]=0;
  empty[12]=0;
  assert.throws(()=>validateProjectArchive(makeProjectTar([{path:'scenes',data:empty}])),/does not retain the required 4\/4 signature/);
});

test('EP project TAR parser rejects corrupt header checksums',()=>{
  const tar=makeProjectTar([{path:'patterns/a01',data:notePattern()}]);
  tar[10]^=1;
  assert.throws(()=>parseProjectArchive(tar),/checksum mismatch/);
});

test('project write guard refuses the active destination and detects active-project races',()=>{
  assert.equal(assertProjectWriteActiveGuard({
    destinationFid:9000,
    activeProjectFid:3000,
    requireInactive:true,
    expectedActiveProjectFid:3000
  }),3000);
  assert.throws(
    ()=>assertProjectWriteActiveGuard({destinationFid:9000,activeProjectFid:9000,requireInactive:true}),
    /destination project is currently active/
  );
  assert.throws(
    ()=>assertProjectWriteActiveGuard({destinationFid:9000,activeProjectFid:4000,expectedActiveProjectFid:3000}),
    /active project changed after preflight/
  );
});

test('EP project capability matrix separates EP-133 EP-40 and unverified EP-1320 authoring',()=>{
  const ep133=getEpProjectProfile('TE032AS001','2.5.1');
  const ep40=getEpProjectProfile('TE032AS006','2.5.1');
  const medieval=getEpProjectProfile('TE032AS005','1.0.2');
  assert.equal(ep133.patternDialect,'ep133');
  assert.equal(ep133.padRecordSize,26);
  assert.equal(ep133.sceneTimeSignatureAuthoring,true);
  assert.equal(ep40.patternDialect,'ep40');
  assert.equal(ep40.patternHeaderSize,6);
  assert.equal(ep40.padRecordSize,29);
  assert.equal(ep40.supportsLoop,true);
  assert.equal(ep40.supportsSupertone,true);
  assert.equal(ep40.nativeLiveWithPatternsObserved,true);
  assert.equal(ep40.nativeLiveWithFxObserved,true);
  assert.equal(ep40.sceneTimeSignatureAuthoring,false);
  assert.equal(medieval.projectTransport,true);
  assert.equal(medieval.projectAuthoring,false);
  assert.equal(medieval.projectReloadVerified,false);
  assert.equal(ep133.evidence.projectAuthoring.level,CAPABILITY_EVIDENCE.HARDWARE_VERIFIED);
  assert.equal(ep40.evidence.projectAuthoring.level,CAPABILITY_EVIDENCE.HARDWARE_VERIFIED);
  assert.equal(ep40.evidence.liveWithPatterns.level,CAPABILITY_EVIDENCE.CAPTURE_OBSERVED);
  assert.equal(medieval.evidence.projectTransport.level,CAPABILITY_EVIDENCE.UNVERIFIED);
  assert.equal(canReadCapability(medieval.evidence.projectTransport),true);
  assert.equal(canWriteCapability(medieval.evidence.projectTransport),false);
  assert.equal(canWriteCapability(medieval.evidence.projectAuthoring),false);
  assert.equal(assertProjectTransportSupported('TE032AS005','1.0.2').id,'ep1320');
  assert.throws(()=>assertProjectAuthoringSupported('TE032AS005','1.0.2'),/not been hardware-verified/);
  assert.throws(()=>assertProjectReloadSupported('TE032AS005','1.0.2'),/not hardware-verified/);

  for(const firmware of ['', '2.5.2','3.0.0']){
    const future=getEpProjectProfile('TE032AS001',firmware);
    assert.equal(future.projectTransport,true);
    assert.equal(future.projectAuthoring,false);
    assert.equal(future.projectReloadVerified,false);
    assert.equal(future.sceneTimeSignatureAuthoring,false);
    assert.equal(future.evidence.projectAuthoring.level,CAPABILITY_EVIDENCE.UNVERIFIED);
    assert.equal(future.evidence.projectAuthoring.firmwareMatch,false);
    assert.equal(canPreserveCapability(future.evidence.projectAuthoring),true);
    assert.throws(
      ()=>assertProjectAuthoringSupported('TE032AS001',firmware),
      /outside the verified firmware evidence 2\.5\.1/
    );
  }
});

test('EP-40 project validator accepts native 29-byte pads and 6-byte patterns',()=>{
  const profile=getEpProjectProfile('TE032AS006','2.5.1');
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:validEp40PadRecord()},
    {path:'patterns/a01',data:ep40NotePattern()}
  ]);
  const report=validateProjectArchive(tar,{profile});
  assert.equal(report.profile,'ep40');
  assert.equal(report.pads,1);
  assert.equal(report.patterns,1);
  assert.throws(()=>validateProjectArchive(tar,{profile:getEpProjectProfile('TE032AS001','2.5.1')}),/pad-record size 29/);
});

test('EP-40 scene patch preserves native time signatures but rejects semantic time-signature authoring',()=>{
  const profile=getEpProjectProfile('TE032AS006','2.5.1');
  const scenes=scenesWithA1();
  const preserved=patchScenesMember(scenes,{entries:[{scene:1,groupPatterns:[1,1,1,1]}]},{profile});
  assert.equal(preserved[11],4);
  assert.equal(preserved[12],4);
  assert.throws(
    ()=>patchScenesMember(scenes,{entries:[{scene:1,groupPatterns:[1,1,1,1],timeSignature:[3,4]}]},{profile}),
    /not hardware-verified for ep40/
  );
});

test('EP project validator rejects patterns serialized after scenes',()=>{
  const scenes=scenesWithA1();
  scenes.set([1,1,1,1],7);
  const tar=makeProjectTar([
    {path:'scenes',data:scenes},
    {path:'patterns/a01',data:notePattern()},
    {path:'patterns/b01',data:notePattern()},
    {path:'patterns/c01',data:notePattern()},
    {path:'patterns/d01',data:notePattern()}
  ]);
  assert.throws(()=>validateProjectArchive(tar),/after scenes/);
});

test('native TAR patcher preserves unspecified members and inserts new patterns before scenes',()=>{
  const scenes=scenesWithA1();
  scenes.set([1,1,1,1],7);
  const base=makeProjectTar([
    {path:'pads',type:'5'},
    {path:'pads/a',type:'5'},
    {path:'pads/a/p01',data:validPadRecord()},
    {path:'patterns',type:'5'},
    {path:'patterns/a01',data:notePattern()},
    {path:'patterns/b01',data:notePattern()},
    {path:'patterns/c01',data:notePattern()},
    {path:'patterns/d01',data:notePattern()},
    {path:'scenes',data:scenes},
    {path:'vendor_future',data:Uint8Array.from([9,8,7,6])}
  ]);
  const newPattern=notePattern();newPattern[1]=2;
  const patched=patchProjectArchiveMembers(base,{'patterns/a02':newPattern});
  const members=parseProjectArchive(patched);
  const names=members.map(member=>member.path);
  assert.ok(names.indexOf('patterns/a02')<names.indexOf('scenes'));
  assert.deepEqual([...members.find(member=>member.path==='vendor_future').data],[9,8,7,6]);
  assert.deepEqual([...members.find(member=>member.path==='patterns/a02').data],[...newPattern]);
});

test('semantic pad builder rejects unverified nonzero trim start',()=>{
  const pad=validPadRecord();
  assert.throws(()=>patchPadRecord(pad,{trimStart:1}),/Nonzero project pad trimStart authoring is not hardware-verified/);
  assert.equal(new DataView(patchPadRecord(pad,{trimStart:0}).buffer).getUint32(4,true),0);
});

test('native pad patcher requires complete playback reset when assigning a different sample slot',()=>{
  const pad=validPadRecord();
  assert.throws(()=>patchPadRecord(pad,{slot:2}),/requires trimStart/);
  const patched=patchPadRecord(pad,{
    slot:2,trimStart:0,trimLength:48000,sampleBpm:120,amplitude:100,
    release:255,timeMode:0,playMode:0,rootNote:60
  });
  assert.equal(patched[1],2);
  assert.equal(new DataView(patched.buffer,patched.byteOffset,patched.byteLength).getUint32(8,true),48000);
});

test('project sample dependency preflight reports missing shared sounds without rejecting backups',()=>{
  const pad1=validPadRecord();
  const pad2=validPadRecord();pad2[1]=42;
  const empty=validPadRecord();empty[1]=0;
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:pad1},
    {path:'pads/a/p02',data:pad2},
    {path:'pads/a/p03',data:empty}
  ]);
  assert.deepEqual(getProjectReferencedSampleSlots(tar),[1,42]);
  assert.deepEqual(
    preflightProjectSampleDependencies(tar,[1]),
    {referencedSampleSlots:[1,42],missingSampleSlots:[42],allSamplesAvailable:false}
  );
  assert.throws(()=>preflightProjectSampleDependencies(tar,[1],{strict:true}),/missing sample slots: 042/);
});

test('native project pad patch preserves the rest of the TAR',()=>{
  const base=makeProjectTar([
    {path:'pads/a/p01',data:validPadRecord()},
    {path:'vendor_future',data:Uint8Array.from([1,3,3,7])}
  ]);
  const patched=patchProjectPad(base,{
    group:'A',pad:1,slot:2,trimStart:0,trimLength:12345,sampleBpm:120,
    amplitude:100,release:255,timeMode:0,playMode:0,rootNote:60
  });
  const members=parseProjectArchive(patched);
  assert.equal(new DataView(members.find(member=>member.path==='pads/a/p01').data.buffer,
    members.find(member=>member.path==='pads/a/p01').data.byteOffset,26).getUint16(1,true),2);
  assert.deepEqual([...members.find(member=>member.path==='vendor_future').data],[1,3,3,7]);
});

test('unified Project Reader decodes verified EP-133 fields while preserving unknown native bytes',()=>{
  const profile=getEpProjectProfile('TE032AS001','2.5.1');
  const pad=validPadRecord();
  const padView=new DataView(pad.buffer);
  padView.setUint16(1,42,true);
  pad[3]=5;
  padView.setUint32(4,0,true);
  padView.setUint32(8,48000,true);
  padView.setFloat32(12,123.5,true);
  pad[16]=110;pad[17]=0xfe;pad[18]=0xfc;pad[19]=9;pad[20]=200;pad[21]=1;pad[22]=7;pad[23]=2;pad[24]=60;pad[25]=77;

  const pattern=Uint8Array.from([
    0,2,2,0x7f,
    0,0,1,5,0,0,64,0,
    24,0,16,64,100,48,0,31
  ]);
  const settings=new Uint8Array(224);
  settings.set([9,8,7,6],0);
  const settingsView=new DataView(settings.buffer);
  settingsView.setFloat32(4,126.5,true);
  for(let offset=24;offset<216;offset+=4)settingsView.setFloat32(offset,-1,true);
  settingsView.setFloat32(24+48+5*4,0.75,true);
  settings.set([3,4,1,5],216);
  settings.set([0,1,0xaa,0xbb],220);

  const fx=new Uint8Array(160);
  const fxView=new DataView(fx.buffer);
  fx[4]=2;
  fx.set([1,2,3,4],8);
  fxView.setFloat32(16,0.25,true);
  fxView.setFloat32(80,0.75,true);
  fxView.setFloat32(136,0.5,true);
  fxView.setFloat32(140,1,true);
  fxView.setFloat32(144,0.4,true);
  fxView.setFloat32(148,0.6,true);
  fxView.setUint16(152,0x8801,true);

  const scenes=scenesWithA1();
  scenes.set([1,1,1,1],7);
  const trailer=7+99*6;
  scenes[trailer+3]=1;
  scenes[trailer+11]=3;
  scenes.set([1,1,1],trailer+12);

  const tar=makeProjectTar([
    {path:'pads/a/p01',data:pad},
    {path:'patterns/a01',data:pattern},
    {path:'patterns/b01',data:notePattern()},
    {path:'patterns/c01',data:notePattern()},
    {path:'patterns/d01',data:notePattern()},
    {path:'scenes',data:scenes},
    {path:'settings',data:settings},
    {path:'fx_settings',data:fx},
    {path:'vendor_future',data:Uint8Array.from([4,3,2,1])}
  ]);

  const model=readProjectModel(tar,{profile});
  assert.equal(model.profile.id,'ep133');
  assert.equal(model.pads.a[0].sampleSlot,42);
  assert.equal(model.pads.a[0].midiChannel,5);
  assert.equal(model.pads.a[0].trimLength,48000);
  assert.equal(model.pads.a[0].pitch,-2);
  assert.equal(model.pads.a[0].pan,-4);
  assert.equal(model.pads.a[0].byte25,77);
  assert.equal(model.patterns[0].headerRecordCount,2);
  assert.deepEqual([...model.patterns[0].rawHeader],[0,2,2,0x7f]);
  assert.equal(model.patterns[0].automation[0].parameterName,'FX');
  assert.equal(model.patterns[0].automation[0].value,16384);
  assert.equal(model.patterns[0].notes[0].pad,3);
  assert.equal(model.patterns[0].notes[0].flag,31);
  assert.equal(model.scenes.currentScene,1);
  assert.deepEqual(model.scenes.song,[1,1,1]);
  assert.equal(model.settings.bpm,126.5);
  assert.equal(model.settings.faderAssignments.a.parameterName,'LPF');
  assert.equal(model.settings.groupFaders.b[5].value,0.75);
  assert.equal(Object.prototype.hasOwnProperty.call(model.settings,'scale'),false);
  assert.equal(Object.prototype.hasOwnProperty.call(model.settings,'rootNote'),false);
  assert.deepEqual([...model.settings.disputedTailRaw],[0,1,0xaa,0xbb]);
  assert.equal(model.fxSettings.effectName,'reverb');
  assert.equal(model.fxSettings.sidechain.routing.a.destination,true);
  assert.deepEqual(model.fxSettings.sidechain.routing.a.sourcePads,[1,12]);
  assert.deepEqual([...model.unknownMembers[0].data],[4,3,2,1]);
  assert.deepEqual([...buildProjectFromModel(model)],[...tar]);
});

test('unified Project Reader decodes EP-40 native pattern and supertone deltas',()=>{
  const profile=getEpProjectProfile('TE032AS006','2.5.1');
  const pad=validEp40PadRecord();
  const padView=new DataView(pad.buffer);
  padView.setUint16(1,1002,true);
  pad[23]=3;
  pad[26]=50;
  pad[27]=123;
  pad[28]=45;
  const pattern=Uint8Array.from([
    1,3,0xff,0xff,2,0,
    0,0,1,0,0,0xfc,0x7f,8,
    24,0,0,60,127,24,0,6
  ]);
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:pad},
    {path:'patterns/a01',data:pattern}
  ]);
  const model=readProjectModel(tar,{profile});
  const decodedPad=model.pads.a[0];
  assert.equal(decodedPad.playMode,3);
  assert.deepEqual(decodedPad.supertone,{engine:2,symbol:1003,knobX:123,knobY:45});
  assert.equal(decodedPad.pitchFraction,50);
  assert.equal(model.patterns[0].headerSize,6);
  assert.equal(model.patterns[0].recordCount,2);
  assert.equal(model.patterns[0].automation[0].flag,8);
  assert.equal(model.patterns[0].automation[0].value,32764);
  assert.equal(model.patterns[0].notes[0].flag,6);
  assert.equal(model.uncertainties.sceneTimeSignaturePersistence,'unresolved');
  assert.deepEqual([...buildProjectFromModel(model)],[...tar]);
});

test('EP-40 Project Reader exposes live/LSS as read-only armed pad state',()=>{
  const profile=getEpProjectProfile('TE032AS006','2.5.1');
  const live=new Uint8Array(48);
  live[0]=1;live[11]=1;live[12]=1;live[47]=1;
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:validEp40PadRecord()},
    {path:'live',data:live}
  ]);
  const model=readProjectModel(tar,{profile});
  assert.equal(model.live.groups.a[0].armed,true);
  assert.equal(model.live.groups.a[11].armed,true);
  assert.equal(model.live.groups.b[0].armed,true);
  assert.equal(model.live.groups.d[11].armed,true);
  assert.equal(model.patterns.length,0);
});

test('EP-40 native live plus populated patterns is accepted for read-only roundtrip but not promoted to authoring',()=>{
  const profile=getEpProjectProfile('TE032AS006','2.5.1');
  const live=new Uint8Array(48);live[0]=1;live[13]=1;
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:validEp40PadRecord()},
    {path:'patterns/a01',data:ep40NotePattern()},
    {path:'live',data:live}
  ]);
  const report=validateProjectArchive(tar,{profile});
  assert.equal(report.patterns,1);
  assert.equal(report.live,1);
  const model=readProjectModel(tar,{profile});
  assert.equal(model.uncertainties.liveWithPatterns,'observed-native-readonly');
  assert.deepEqual([...buildProjectFromModel(model)],[...tar]);
  assert.throws(()=>buildProjectFromNative(tar,{live:{armedPads:[]}}, {profile}),/not enabled/);
});

test('EP-40 native live plus fx_settings is accepted for read-only roundtrip after HIL evidence',()=>{
  const profile=getEpProjectProfile('TE032AS006','2.5.1');
  const live=new Uint8Array(48);live[0]=1;
  const fx=new Uint8Array(160);fx[4]=2;
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:validEp40PadRecord()},
    {path:'patterns/a01',data:ep40NotePattern()},
    {path:'live',data:live},
    {path:'fx_settings',data:fx}
  ]);
  const report=validateProjectArchive(tar,{profile});
  assert.equal(report.live,1);
  assert.equal(report.patterns,1);
  const model=readProjectModel(tar,{profile});
  assert.equal(model.uncertainties.liveWithPatterns,'observed-native-readonly');
  assert.equal(model.uncertainties.liveWithFx,'observed-native-readonly');
  assert.deepEqual([...buildProjectFromModel(model)],[...tar]);
  assert.throws(()=>buildProjectFromNative(tar,{live:{armedPads:[]}}, {profile}),/not enabled/);
});

test('Project Reader preserves unknown pattern records instead of inventing semantics',()=>{
  const profile=getEpProjectProfile('TE032AS001','2.5.1');
  const data=Uint8Array.from([0,1,1,0,0,0,3,9,8,7,6,5]);
  const member={path:'patterns/a01',data,header:new Uint8Array(512)};
  const pattern=readProjectPattern(member,{profile});
  assert.equal(pattern.notes.length,0);
  assert.equal(pattern.automation.length,0);
  assert.equal(pattern.unknownRecords.length,1);
  assert.deepEqual([...pattern.unknownRecords[0].raw],[0,0,3,9,8,7,6,5]);
});

test('Project Reader requires an explicit verified EP-133 or EP-40 profile',()=>{
  const tar=makeProjectTar([{path:'patterns/a01',data:notePattern()}]);
  assert.throws(()=>readProjectModel(tar),/requires an explicit EP-133 or EP-40/);
  assert.throws(()=>readProjectModel(tar,{profile:getEpProjectProfile('TE032AS005','1.0.2')}),/enabled only for EP-133 and EP-40/);
});

test('Sequencer Core edits EP-133 notes surgically and preserves native flags and header byte 3',()=>{
  const profile=getEpProjectProfile('TE032AS001','2.5.1');
  const pattern=Uint8Array.from([
    0,2,2,0x7f,
    0,0,1,5,0,0,64,0,
    24,0,16,64,100,24,0,31
  ]);
  const tar=makeProjectTar([{path:'patterns/a01',data:pattern}]);
  const model=readProjectModel(tar,{profile});
  const sequencer=createProjectSequencer(model);
  sequencer.editNote('A01','r1',{velocity:91,duration:48});
  const built=sequencer.buildArchive();
  const decoded=readProjectModel(built,{profile}).patterns[0];
  assert.deepEqual([...decoded.rawHeader],[0,2,2,0x7f]);
  assert.equal(decoded.automation[0].value,16384);
  assert.equal(decoded.automation[0].flag,0);
  assert.equal(decoded.notes[0].velocity,91);
  assert.equal(decoded.notes[0].duration,48);
  assert.equal(decoded.notes[0].flag,31);
});

test('Sequencer Core sorts generated records by hardware-proven tick ordering',()=>{
  const profile=getEpProjectProfile('TE032AS001','2.5.1');
  const pattern=Uint8Array.from([
    0,1,1,0,
    24,0,0,60,100,24,0,8
  ]);
  const model=readProjectModel(makeProjectTar([{path:'patterns/a01',data:pattern}]),{profile});
  const sequencer=createProjectSequencer(model);
  sequencer.addNote('A01',{tick:0,pad:2,note:62,velocity:90,duration:12});
  sequencer.addAutomation('A01',{tick:0,parameter:5,value:20000});
  const decoded=readProjectModel(sequencer.buildArchive(),{profile}).patterns[0];
  assert.deepEqual(decoded.records.map(record=>[record.kind,record.tick]),[
    ['automation',0],['note',0],['note',24]
  ]);
  assert.equal(decoded.records[0].flag,0);
  assert.equal(decoded.records[1].flag,0);
  assert.equal(decoded.records[2].flag,8);
});

test('Sequencer Core blocks structural edits when a pattern contains unknown native records',()=>{
  const profile=getEpProjectProfile('TE032AS001','2.5.1');
  const pattern=Uint8Array.from([
    0,1,2,0,
    0,0,3,9,8,7,6,5,
    24,0,0,60,100,24,0,31
  ]);
  const model=readProjectModel(makeProjectTar([{path:'patterns/a01',data:pattern}]),{profile});
  const sequencer=createProjectSequencer(model);
  sequencer.editNote('A01','r1',{velocity:80});
  assert.throws(()=>sequencer.editNote('A01','r1',{tick:48}),/unknown native records/);
  assert.throws(()=>sequencer.addNote('A01',{tick:0,pad:1,note:60,velocity:100,duration:24}),/unknown native records/);
  assert.throws(()=>sequencer.removeNote('A01','r1'),/unknown native records/);
  assert.throws(()=>sequencer.setPatternBars('A01',2),/unknown native records/);
  const decoded=readProjectModel(sequencer.buildArchive(),{profile}).patterns[0];
  assert.deepEqual([...decoded.unknownRecords[0].raw],[0,0,3,9,8,7,6,5]);
  assert.equal(decoded.notes[0].velocity,80);
  assert.equal(decoded.notes[0].flag,31);
});

test('Sequencer Core preserves EP-40 six-byte headers and native automation flags',()=>{
  const profile=getEpProjectProfile('TE032AS006','2.5.1');
  const pattern=Uint8Array.from([
    1,3,0xff,0xff,2,0,
    0,0,1,0,0,0xfc,0x7f,8,
    24,0,0,60,127,24,0,6
  ]);
  const model=readProjectModel(makeProjectTar([{path:'patterns/a01',data:pattern}]),{profile});
  const sequencer=createProjectSequencer(model);
  sequencer.editNote('A01','r1',{velocity:99});
  sequencer.addAutomation('A01',{tick:24,parameter:5,value:1234});
  const decoded=readProjectModel(sequencer.buildArchive(),{profile}).patterns[0];
  assert.deepEqual([...decoded.rawHeader],[1,3,0xff,0xff,3,0]);
  assert.equal(decoded.automation.find(item=>item.value===32764).flag,8);
  assert.equal(decoded.automation.find(item=>item.value===1234).flag,0);
  assert.equal(decoded.notes[0].flag,6);
  assert.equal(decoded.notes[0].velocity,99);
});

test('Sequencer Core preserves native EP-40 scene time signature when editing refs and gates new time-signature authoring',()=>{
  const profile=getEpProjectProfile('TE032AS006','2.5.1');
  const p=ep40NotePattern();
  const scenes=scenesWithA1();
  scenes.set([1,1,1,1,6,4],7);
  const tar=makeProjectTar([
    {path:'patterns/a01',data:p},
    {path:'patterns/b01',data:p},
    {path:'patterns/c01',data:p},
    {path:'patterns/d01',data:p},
    {path:'scenes',data:scenes}
  ]);
  const sequencer=createProjectSequencer(readProjectModel(tar,{profile}));
  sequencer.setScene(1,{groupPatterns:[1,1,1,1]});
  const decoded=readProjectModel(sequencer.buildArchive(),{profile});
  assert.deepEqual(decoded.scenes.entries[0].timeSignature,{numerator:6,denominator:4});
  assert.throws(
    ()=>sequencer.setScene(1,{groupPatterns:[1,1,1,1],timeSignature:[4,4]}),
    /EP-40 scene time-signature authoring remains unresolved/
  );
});

test('Sequencer Core patches verified project controls over native EP-133 templates',()=>{
  const profile=getEpProjectProfile('TE032AS001','2.5.1');
  const pad=validPadRecord();
  const scenes=scenesWithA1();scenes.set([1,1,1,1],7);scenes[7+99*6+3]=1;
  const settings=new Uint8Array(222);
  const sv=new DataView(settings.buffer);
  sv.setFloat32(4,120,true);
  for(let offset=24;offset<216;offset+=4)sv.setFloat32(offset,-1,true);
  settings[220]=0;settings[221]=1;
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:pad},
    {path:'patterns/a01',data:notePattern()},
    {path:'patterns/b01',data:notePattern()},
    {path:'patterns/c01',data:notePattern()},
    {path:'patterns/d01',data:notePattern()},
    {path:'scenes',data:scenes},
    {path:'settings',data:settings}
  ]);
  const sequencer=createProjectSequencer(readProjectModel(tar,{profile}));
  sequencer.setBpm(128);
  sequencer.setGroupFader({group:'A',parameter:5,baseValue:0.5});
  sequencer.setCurrentScene(1);
  sequencer.setSong([1]);
  sequencer.assignPad({
    group:'A',pad:1,slot:2,trimStart:0,trimLength:48000,sampleBpm:120,
    amplitude:100,release:255,timeMode:0,playMode:0,rootNote:60
  });
  const {readBuiltModel}=sequencer;
  const decoded=readBuiltModel();
  assert.equal(decoded.settings.bpm,128);
  assert.equal(decoded.settings.faderAssignments.a.parameter,5);
  assert.equal(decoded.settings.groupFaders.a[5].value,0.5);
  assert.equal(decoded.scenes.currentScene,1);
  assert.deepEqual(decoded.scenes.song,[1]);
  assert.equal(decoded.pads.a[0].sampleSlot,2);
  assert.equal(decoded.pads.a[0].trimLength,48000);
});

test('read-only HIL archive audit roundtrips EP-133 and reports missing sample dependencies',()=>{
  const profile=getEpProjectProfile('TE032AS001','2.5.1');
  const pad1=validPadRecord();
  const pad2=validPadRecord();new DataView(pad2.buffer).setUint16(1,42,true);
  const unknownPattern=Uint8Array.from([
    0,1,2,0,
    0,0,3,9,8,7,6,5,
    24,0,0,60,100,24,0,31
  ]);
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:pad1},
    {path:'pads/a/p02',data:pad2},
    {path:'patterns/a01',data:unknownPattern}
  ]);
  const audit=auditProjectArchiveBytes(tar,{profile,occupiedSlots:[1]});
  assert.equal(audit.roundtripByteExact,true);
  assert.equal(audit.pads.assigned,2);
  assert.equal(audit.patterns.unknownRecords,1);
  assert.deepEqual(audit.sampleDependencies.referencedSampleSlots,[1,42]);
  assert.deepEqual(audit.sampleDependencies.missingSampleSlots,[42]);
});

test('read-only HIL audit accepts observed native EP-40 live plus patterns plus fx_settings',()=>{
  const profile=getEpProjectProfile('TE032AS006','2.5.1');
  const live=new Uint8Array(48);live[0]=1;
  const fx=new Uint8Array(160);fx[4]=1;
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:validEp40PadRecord()},
    {path:'patterns/a01',data:ep40NotePattern()},
    {path:'live',data:live},
    {path:'fx_settings',data:fx}
  ]);
  const audit=auditProjectArchiveBytes(tar,{profile,occupiedSlots:[1]});
  assert.equal(audit.roundtripByteExact,true);
  assert.equal(audit.livePresent,true);
  assert.equal(audit.fxSettingsPresent,true);
  assert.equal(audit.uncertainties.liveWithFx,'observed-native-readonly');
});

test('read-only HIL audit accepts observed native EP-40 live plus patterns and stays byte-exact',()=>{
  const profile=getEpProjectProfile('TE032AS006','2.5.1');
  const live=new Uint8Array(48);live[0]=1;
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:validEp40PadRecord()},
    {path:'patterns/a01',data:ep40NotePattern()},
    {path:'live',data:live}
  ]);
  const audit=auditProjectArchiveBytes(tar,{profile,occupiedSlots:[1]});
  assert.equal(audit.roundtripByteExact,true);
  assert.equal(audit.livePresent,true);
  assert.equal(audit.patterns.count,1);
  assert.equal(audit.uncertainties.liveWithPatterns,'observed-native-readonly');
});

test('read-only HIL archive audit understands EP-40 supertone without treating it as a missing PCM sample',()=>{
  const profile=getEpProjectProfile('TE032AS006','2.5.1');
  const pad=validEp40PadRecord();
  const view=new DataView(pad.buffer);
  view.setUint16(1,1004,true);
  pad[23]=3;pad[27]=111;pad[28]=222;
  const tar=makeProjectTar([
    {path:'pads/a/p01',data:pad},
    {path:'patterns/a01',data:ep40NotePattern()}
  ]);
  const audit=auditProjectArchiveBytes(tar,{profile,occupiedSlots:[]});
  assert.equal(audit.roundtripByteExact,true);
  assert.equal(audit.pads.supertoneAssignments,1);
  assert.deepEqual(audit.sampleDependencies.referencedSampleSlots,[]);
  assert.equal(audit.sampleDependencies.allSamplesAvailable,true);
});

test('read-only project HIL path stays mutation-free and session-guarded',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/projectHil.js',import.meta.url),'utf8');
  const start=source.indexOf('export async function auditConnectedEpProjects');
  const end=source.indexOf('const activeFromMetadata',start);
  const block=source.slice(start,end);
  assert.match(block,/passiveFirmwareDebugPreflight\(1200,'read-only project HIL'\)/);
  assert.match(block,/const files=await listDeviceFiles\(\)/);
  assert.match(block,/const file=await getFile\(node\.nodeId\)/);
  assert.match(block,/getDeviceSessionToken\(\)!==sessionToken/);
  assert.doesNotMatch(block,/uploadProjectArchive|deleteFile|moveFile|setFileMetadata|requestFile|putFile/);
  assert.doesNotMatch(block,/Promise\.all\([^)]*getFile/);
});

test('no-op project write HIL requires exact destructive acknowledgement and an inactive empty scratch slot',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/projectHil.js',import.meta.url),'utf8');
  const start=source.indexOf('export async function runProjectNoopWriteHil');
  const block=source.slice(start);
  assert.match(block,/const expectedAck='ERASE PROJECT '\+number/);
  assert.match(block,/beforeActive===target\.nodeId/);
  assert.match(block,/Scratch project is not empty enough/);
  assert.match(block,/triggerCheckpointDownload/);
  assert.match(block,/performReload:false/);
  assert.match(block,/if\(!internalBackupMatched\)throw new Error\('Upload transaction checkpoint changed between preflight and write\.'\)/);
  assert.match(block,/readbackByteExact/);
  assert.match(block,/activeProjectUnchanged/);
});

test('project upload can verify PUT/readback without activating or reloading the project',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/projectFilesystem.js',import.meta.url),'utf8');
  const start=source.indexOf('const uploadProjectArchive=async');
  const end=source.indexOf('const downloadProjectArchive=async',start);
  const block=source.slice(start,end);
  assert.match(block,/performReload=true/);
  assert.match(block,/let reload=null/);
  assert.match(block,/if\(profile\.projectReloadVerified&&performReload\)/);
  assert.match(block,/transactionJournal\.skipPhase\(recoveryCheckpoint\.id,'RELOAD'/);
});

test('semantic pattern encoder emits verified EP-133 and EP-40 dialects',()=>{
  const ep133=getEpProjectProfile('TE032AS001','2.5.1');
  const ep40=getEpProjectProfile('TE032AS006','2.5.1');
  const spec={
    bars:2,
    events:[{tick:24,pad:3,note:60,velocity:100,duration:24}],
    automation:[{tick:0,parameter:5,value:16384}]
  };
  const a=encodePatternMember(spec,{profile:ep133});
  assert.deepEqual([...a.slice(0,4)],[0,2,2,0]);
  assert.deepEqual([...a.slice(4,12)],[0,0,1,5,0,0,64,0]);
  assert.equal(a[12+2],16);
  const b=encodePatternMember(spec,{profile:ep40});
  assert.deepEqual([...b.slice(0,6)],[1,2,255,255,2,0]);
  assert.deepEqual([...b.slice(6,14)],[0,0,1,5,0,0,64,0]);
  assert.throws(()=>encodePatternMember({events:[{tick:0,pad:1,note:60,velocity:100,duration:24,flag:255}]},{profile:ep133}),/flags must be 0/);
});

test('semantic scenes patch changes only verified chunks cursor and song bytes',()=>{
  const base=scenesWithA1();
  base.set([1,1,1,1],7);
  base[606]=77;
  const patched=patchScenesMember(base,{
    entries:[
      {index:1,groupPatterns:[2,2,2,2],timeSignature:[6,4]},
      {index:2,groupPatterns:[1,1,1,1],timeSignature:[4,4]}
    ],
    currentScene:2,
    song:[2,1,2]
  });
  assert.deepEqual([...patched.slice(7,13)],[2,2,2,2,6,4]);
  assert.deepEqual([...patched.slice(13,19)],[1,1,1,1,4,4]);
  const trailer=7+99*6;
  assert.equal(patched[trailer+3],2);
  assert.equal(patched[trailer+11],3);
  assert.deepEqual([...patched.slice(trailer+12,trailer+15)],[2,1,2]);
  assert.equal(patched[606],77);
});

test('native project validation preserves observed but undecoded pattern/settings header bytes',()=>{
  const pattern=notePattern();
  pattern[3]=0x7f;
  const settings=new Uint8Array(224);
  settings.set([9,8,7,6],0);
  const view=new DataView(settings.buffer);
  view.setFloat32(4,120,true);
  for(let offset=24;offset<216;offset+=4)view.setFloat32(offset,-1,true);
  const tar=makeProjectTar([
    {path:'patterns/a01',data:pattern},
    {path:'settings',data:settings}
  ]);
  const report=validateProjectArchive(tar);
  assert.equal(report.patterns,1);
  const patched=patchSettingsMember(settings,{bpm:130});
  assert.deepEqual([...patched.slice(0,4)],[9,8,7,6]);
});

test('settings patch preserves unknown bytes while changing only decoded fields',()=>{
  const settings=new Uint8Array(224);
  const view=new DataView(settings.buffer);
  view.setFloat32(4,120,true);
  for(let offset=24;offset<216;offset+=4)view.setFloat32(offset,-1,true);
  settings[220]=9;settings[221]=8;settings[222]=7;settings[223]=6;
  const patched=patchSettingsMember(settings,{
    bpm:140,
    groupFaders:[{group:'B',parameter:5,baseValue:0.75}]
  });
  const pv=new DataView(patched.buffer,patched.byteOffset,patched.byteLength);
  assert.equal(pv.getFloat32(4,true),140);
  assert.equal(patched[217],5);
  assert.ok(Math.abs(pv.getFloat32(24+48+5*4,true)-0.75)<1e-6);
  assert.deepEqual([...patched.slice(220,224)],[9,8,7,6]);
});

test('FX patch preserves unknown banks and authors only verified fields',()=>{
  const fx=new Uint8Array(160);
  fx[4]=1;
  fx[8]=123;
  const patched=patchFxSettingsMember(fx,{
    type:2,parameter1:0.25,parameter2:0.75,
    outputCompressor:{drive:0.5,speed:1},
    sidechain:{length:0.4,routing:{A:{destination:true,sourcePads:[1,12]}}}
  });
  const view=new DataView(patched.buffer,patched.byteOffset,patched.byteLength);
  assert.equal(patched[4],2);
  assert.equal(patched[8],123);
  assert.ok(Math.abs(view.getFloat32(16,true)-0.25)<1e-6);
  assert.ok(Math.abs(view.getFloat32(80,true)-0.75)<1e-6);
  assert.equal(view.getUint16(152,true),0x8801);
  assert.throws(()=>patchFxSettingsMember(fx,{sidechain:{shape:0.5}}),/not yet hardware-verified/);
});

test('safe semantic builder requires native templates for scenes settings and FX',()=>{
  const base=makeProjectTar([
    {path:'pads/a/p01',data:validPadRecord()},
    {path:'patterns/a01',data:notePattern()}
  ]);
  assert.throws(()=>buildProjectFromNative(base,{scenes:{entries:[]}}),/requires a native scenes member/);
  assert.throws(()=>buildProjectFromNative(base,{settings:{bpm:130}}),/requires a native device-written settings member/);
  assert.throws(()=>buildProjectFromNative(base,{fxSettings:{type:1}}),/requires a native device-written fx_settings member/);
  assert.throws(()=>buildProjectFromNative(base,{live:{armedPads:[]}}),/not enabled/);
});

test('safe semantic builder patches native project and inserts authored patterns before scenes',()=>{
  const scenes=scenesWithA1();
  scenes.set([1,1,1,1],7);
  const settings=new Uint8Array(222);
  const sv=new DataView(settings.buffer);
  sv.setFloat32(4,120,true);
  for(let offset=24;offset<216;offset+=4)sv.setFloat32(offset,-1,true);
  const base=makeProjectTar([
    {path:'pads/a/p01',data:validPadRecord()},
    {path:'patterns/a01',data:notePattern()},
    {path:'patterns/b01',data:notePattern()},
    {path:'patterns/c01',data:notePattern()},
    {path:'patterns/d01',data:notePattern()},
    {path:'scenes',data:scenes},
    {path:'settings',data:settings},
    {path:'vendor_future',data:Uint8Array.from([5,4,3,2,1])}
  ]);
  const built=buildProjectFromNative(base,{
    patterns:[{
      id:'A02',bars:2,
      events:[{tick:0,pad:1,note:60,velocity:110,duration:24}]
    }],
    scenes:{entries:[{index:1,groupPatterns:[2,1,1,1],timeSignature:[4,4]}],currentScene:1,song:[1]},
    settings:{bpm:128}
  });
  const members=parseProjectArchive(built);
  const names=members.map(member=>member.path);
  assert.ok(names.indexOf('patterns/a02')<names.indexOf('scenes'));
  assert.equal(new DataView(members.find(member=>member.path==='settings').data.buffer,
    members.find(member=>member.path==='settings').data.byteOffset,222).getFloat32(4,true),128);
  assert.deepEqual([...members.find(member=>member.path==='vendor_future').data],[5,4,3,2,1]);
  assert.equal(validateProjectArchive(built).patterns,5);
});

test('EP project readback comparison tolerates firmware-added members but verifies candidate payloads',()=>{
  const expected=makeProjectTar([
    {path:'pads/a/p01',data:validPadRecord()},
    {path:'patterns/a01',data:notePattern()}
  ]);
  const extraPad=validPadRecord();extraPad[1]=2;
  const actual=makeProjectTar([
    {path:'pads',type:'5'},
    {path:'pads/a/p01',data:validPadRecord()},
    {path:'pads/a/p02',data:extraPad},
    {path:'patterns/a01',data:notePattern()}
  ]);
  assert.equal(compareProjectArchiveMembers(expected,actual).matched,2);
});

test('EP project readback comparison rejects payload changes in candidate members',()=>{
  const expected=makeProjectTar([{path:'patterns/a01',data:notePattern()}]);
  const changed=notePattern();changed[4]=24;
  const actual=makeProjectTar([{path:'patterns/a01',data:changed}]);
  assert.throws(()=>compareProjectArchiveMembers(expected,actual),/payload mismatch.*patterns\/a01/);
});

test('EP project upload checkpoints, verifies, reloads, and rolls back in guarded order',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/projectFilesystem.js',import.meta.url),'utf8');
  const start=source.indexOf('const uploadProjectArchive=async');
  const end=source.indexOf('const downloadProjectArchive=async',start);
  const block=source.slice(start,end);
  assert.match(block,/withStrictFirmwareDebugGuard/);
  assert.match(block,/resolveProjectWritePreflight\(\{/);
  assert.match(source,/const backup=await getFile\(destination\.nodeId\)/);
  assert.match(block,/await onBackup\?\.\(/);
  assert.match(block,/const readback=await getFile\(destination\.nodeId\)/);
  assert.match(block,/compareProjectArchiveMembers\(data,readback\.data\)/);
  assert.match(block,/reloadProject\(destination\.nodeId,parent\.nodeId/);
  assert.match(block,/compareProjectArchiveMembers\(backup\.data,restored\.data\)/);
  assert.match(block,/error\.projectRollbackSucceeded=true/);
  assert.match(block,/const requireRecovery=async error=>\{[\s\S]*status:'requires-recovery'[\s\S]*markRequiresRecovery/);
  assert.match(block,/if\(!candidateWritten\|\|!isSessionCurrent\(\)\|\|isDeviceUnsafe\(\)\)\{\s*await requireRecovery\(error\);\s*throw error;/);
  assert.match(block,/const assertWriteSession=\(\)=>\{assertSession\?\.\(\);assertOrigin\(\);\}/);
  assert.match(block,/transactionJournal\.beginPhase\(recoveryCheckpoint\.id,'ROLLBACK',[\s\S]*?assertWriteSession\(\);\s*await putFile/);
  assert.match(block,/await recoveryStore\.saveCheckpoint\(recoveryCheckpoint\)/);
  assert.match(block,/transactionJournal\.completePhase\(recoveryCheckpoint\.id,'PRECHECK'/);
  assert.match(block,/transactionJournal\.beginPhase\(recoveryCheckpoint\.id,'CHECKPOINT'/);
  assert.match(block,/transactionJournal\.beginPhase\(recoveryCheckpoint\.id,'WRITE'/);
  assert.match(block,/transactionJournal\.beginPhase\(recoveryCheckpoint\.id,'READBACK'/);
  assert.match(block,/transactionJournal\.beginPhase\(recoveryCheckpoint\.id,'RELOAD'/);
  assert.match(block,/transactionJournal\.beginPhase\(recoveryCheckpoint\.id,'VERIFY'/);
  assert.match(block,/transactionJournal\.beginPhase\(recoveryCheckpoint\.id,'ROLLBACK'/);
  assert.match(block,/status:'rolled-back'/);
  const backupIndex=block.indexOf('resolveProjectWritePreflight');
  const checkpointIndex=block.indexOf('await recoveryStore.saveCheckpoint');
  const writeJournalIndex=block.indexOf("transactionJournal.beginPhase(recoveryCheckpoint.id,'WRITE'");
  const putIndex=block.indexOf('await putFile');
  assert.ok(backupIndex>=0&&checkpointIndex>backupIndex&&writeJournalIndex>checkpointIndex&&putIndex>writeJournalIndex);
  assert.ok(block.indexOf('compareProjectArchiveMembers(data,readback.data)')<block.indexOf("phase='RELOAD'"));
});

test('EP project reload cycles active project and verifies project group and pad metadata',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/projectFilesystem.js',import.meta.url),'utf8');
  const start=source.indexOf('const reloadProject=async');
  const end=source.indexOf('const reloadProjectArchive=async',start);
  const block=source.slice(start,end);
  assert.match(block,/setFileMetadata\(projectsNodeId,\{active:cycledProject\}\)/);
  assert.match(block,/await sleep\(200\)/);
  assert.match(block,/setFileMetadata\(projectsNodeId,\{active:projectId\}\)/);
  assert.match(block,/const activeProject=await getActiveNode\(projectsNodeId\)/);
  assert.match(block,/setFileMetadata\(groupRootId,\{active:activeGroup\}\)/);
  assert.match(block,/setFileMetadata\(activeGroup,\{active:activePad\}\)/);
});

test('EP guarded firmware debug mode escalates debug SysEx only during strict transactions',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/device.js',import.meta.url),'utf8');
  assert.match(source,/let strictFirmwareDebugDepth=0/);
  assert.match(source,/if\(strictFirmwareDebugDepth>0\)enterUnsafeState\('Firmware debug SysEx during '/);
  assert.match(source,/export async function withStrictFirmwareDebugGuard/);
});



test('EP low-level FILE_PUT filename field keeps raw text but caps it at 54 characters',()=>{
  const longName='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz123456789';
  const payload=buildFilePutInitPayload(7,42,12,longName,null);
  const end=payload.indexOf(0,11);
  assert.equal(end-11,54);
  assert.equal(new TextDecoder().decode(payload.slice(11,end)),longName.slice(0,54));
});


test('EP-1320 project transport stays opaque while semantic validation and reload remain blocked',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/projectFilesystem.js',import.meta.url),'utf8');
  const candidateStart=source.indexOf('const readProjectWriteCandidate=async');
  const preflightStart=source.indexOf('const resolveProjectWritePreflight=async');
  const uploadStart=source.indexOf('const uploadProjectArchive=async');
  const uploadEnd=source.indexOf('const downloadProjectArchive=async',uploadStart);
  const candidate=source.slice(candidateStart,preflightStart);
  const preflight=source.slice(preflightStart,source.indexOf('const captureProjectActivation=async',preflightStart));
  const upload=source.slice(uploadStart,uploadEnd);
  assert.match(candidate,/const profile=connectedProjectProfile\('transport'\)/);
  assert.match(candidate,/if\(profile\.projectAuthoring\)validateProjectArchive\(data,\{profile\}\);\s*else parseProjectArchive\(data\)/);
  assert.match(preflight,/sampleDependencies=profile\.projectAuthoring/);
  assert.match(upload,/const activation=profile\.projectReloadVerified/);
  assert.match(upload,/let reload=null/);
  assert.match(upload,/if\(profile\.projectReloadVerified&&performReload\)/);
  assert.match(upload,/reason:performReload\?'reload-not-hardware-verified':'reload-disabled'/);
});

test('EP project archive upload uses the TE 15s timeout through injected unlocked transport',async()=>{
  const fs=await import('node:fs/promises');
  const [project,filesystem,transport]=await Promise.all([
    fs.readFile(new URL('../js/ep133/projectFilesystem.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/filesystem.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8')
  ]);
  const start=project.indexOf('const uploadProjectArchive=async');
  const end=project.indexOf('const downloadProjectArchive=async',start);
  const block=project.slice(start,end);
  assert.match(block,/timeout=15000/);
  assert.match(block,/requireInactive=false,expectedActiveProjectFid=null/);
  assert.match(block,/const\{project,data,deviceInfo,profile\}=prepared/);
  assert.match(project,/validateProjectArchive\(data,\{profile\}\)/);
  assert.match(project,/preflightProjectSampleDependencies\(data,occupiedSampleSlots,\{profile,strict:true\}\)/);
  assert.ok(block.indexOf('resolveProjectWritePreflight')<block.indexOf('createProjectRecoveryCheckpoint'));
  assert.match(block,/await putFile\(\{/);
  assert.match(filesystem,/putFile:fileTransportInternals\.putFile/);
  assert.match(transport,/putFile:putFileUnlocked/);
  assert.doesNotMatch(project,/putFileUnlocked/);
});
test('EP small metadata framing matches TE charCode byte semantics',()=>{
  const metadata={name:'привет',description:'café'};
  const json=JSON.stringify(metadata);
  const expected=Uint8Array.from([...json].map(char=>char.charCodeAt(0)&0xff));
  const put=buildFilePutInitPayload(7,42,12,'kick',metadata);
  const putNameEnd=11+'kick'.length+1;
  assert.deepEqual([...put.slice(putNameEnd)],[...expected]);
  assert.notEqual(put.at(-1),0);
  const set=buildMetadataSetPayload(7,metadata);
  assert.deepEqual([...set.slice(4,-1)],[...expected]);
  assert.equal(set.at(-1),0);
});

test('EP FILE_GET rejects missing, empty, wrong, and oversized pages',()=>{
  assert.throws(()=>validateFileGetChunk(new Uint8Array(),0,10),/Invalid FILE_GET response/);
  assert.throws(()=>validateFileGetChunk(Uint8Array.from([0,0]),0,10),/Empty FILE_GET response/);
  assert.throws(()=>validateFileGetChunk(Uint8Array.from([0,1,9]),0,10),/Unexpected page/);
  assert.throws(()=>validateFileGetChunk(Uint8Array.from([0,0,1,2,3]),0,2),/exceeds the declared file size/);
  assert.deepEqual([...validateFileGetChunk(Uint8Array.from([0,0,1,2]),0,3)],[1,2]);
  assert.deepEqual([...validateFileGetChunk(Uint8Array.from([0,0,1,2,3]),0,3)],[1,2,3]);
});

test('EP FILE_PUT init timeout fails closed before streaming pages',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8');
  const start=source.indexOf('async function putFileUnlocked');
  const end=source.indexOf('export async function putFile',start);
  const block=source.slice(start,end);
  assert.match(block,/const payload=buildFilePutInitPayload/);
  assert.match(block,/await requestFile\(TE_SYSEX_FILE,payload,timeout\)/);
  assert.match(block,/await requestObservedSamplePutInit\(payload,timeout,canDispatchObservedSamplePutInit,canDispatchObservedSamplePutData\)/);
  assert.match(block,/init\.sendObservedSamplePutData\(payload,timeout\)/);
  assert.match(block,/await sendData\(buildFilePutDataPayload\(eofPage,new Uint8Array\(0\)\)\)/);
  assert.match(block,/if\(isRequestTimeoutError\(error\)\)markDeviceUnsafe\('FILE_PUT init timed out after request dispatch; device write state is unknown:/);
  assert.ok(block.indexOf('markDeviceUnsafe')<block.indexOf('streamOpened=true'));
});

test('EP FILE_PUT page counter rejects 16-bit overflow',()=>{
  assert.equal(validateFilePutPage(0),0);
  assert.equal(validateFilePutPage(0xffff),0xffff);
  assert.throws(()=>validateFilePutPage(0x10000),/FILE_PUT page limit exceeded/);
});
test('EP FILE_PUT zero-size terminator carries no data bytes',()=>{
  const payload=buildFilePutDataPayload(0,new Uint8Array(0));
  const view=new DataView(payload.buffer);
  assert.equal(payload.length,4);
  assert.equal(payload[0],2);
  assert.equal(payload[1],1);
  assert.equal(view.getUint16(2),0);
});

test('EP FILE_PUT data packet carries page and raw PCM payload',()=>{
  const payload=buildFilePutDataPayload(3,Uint8Array.from([0,127,128,255]));
  const view=new DataView(payload.buffer);
  assert.equal(payload[0],2);
  assert.equal(payload[1],1);
  assert.equal(view.getUint16(2),3);
  assert.deepEqual([...payload.slice(4)],[0,127,128,255]);
});


test('My EP queues separately protected sample transfers without overlapping FILE sessions',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/sampleUploadController.js',import.meta.url),'utf8');
  const block=source.slice(source.indexOf('const uploadFilesToSlot=async'));
  assert.match(source,/withFileTransaction\('sample upload batch',operation,\{strict:true\}\)/);
  assert.match(block,/for\(let index=0;index<targets\.length;index\+\+\)\{/);
  assert.match(block,/await runUploadTransaction\(async fileOps=>\{/);
  assert.match(block,/await assertSlotsEmpty\(\[target\.id\],fileOps\)/);
  assert.match(block,/await fileOps\.uploadSampleToSlot\(\{/);
  assert.match(block,/await fileOps\.getFileInfo\(fileId\)/);
  assert.match(block,/await fileOps\.getFileMetadata\(fileId\)/);
  assert.match(block,/if\(stopBatch\|\|isDeviceUnsafe\(\)\|\|!sessionIsCurrent\(\)\)break/);
  assert.doesNotMatch(block,/verifyPcmReadback\(fileId,prepared\.data/);
});

test('sample mutation controllers reserve strict FILE transaction leases',async()=>{
  const fs=await import('node:fs/promises');
  const [uploads,deletes,moves,copies,ui]=await Promise.all([
    fs.readFile(new URL('../js/ep133/ui/sampleUploadController.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/sampleDeleteController.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/sampleMoveController.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/sampleCopyController.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/createEpWorkspace.js',import.meta.url),'utf8')
  ]);
  assert.match(uploads,/withFileTransaction\('sample upload batch',operation,\{strict:true\}\)/);
  assert.match(deletes,/withFileTransaction\('sample delete transaction',operation,\{strict:true\}\)/);
  assert.match(moves,/withFileTransaction\('sample move transaction',operation,\{strict:true\}\)/);
  assert.match(copies,/withFileTransaction\('sample copy transaction',operation,\{strict:true\}\)/);
  assert.match(uploads,/fileOps\.uploadSampleToSlot\(/);
  assert.doesNotMatch(uploads,/fileOps\.deleteFile\(/,'direct upload must retain unverified slots, never blindly DELETE');
  assert.match(uploads,/canDispatchObservedSamplePutInit/);
  assert.match(deletes,/fileOps\.deleteFile\(/);
  assert.match(moves,/fileOps\.moveFile\(/);
  assert.match(copies,/fileOps\.getFile\(/);
  assert.match(copies,/fileOps\.getFileMetadata\(/);
  assert.match(copies,/fileOps\.uploadSampleToSlot\(/);
  assert.match(copies,/fileOps\.getFileInfo\(/);
  assert.match(copies,/fileOps\.deleteFile\(/);
  assert.match(ui,/withFileTransaction/);
});

test('own upload FILE_ADDED events do not insert readback traffic into the active batch',async()=>{
  const fs=await import('node:fs/promises');
  const events=await fs.readFile(new URL('../js/ep133/ui/fileEvents.js',import.meta.url),'utf8');
  const uploads=await fs.readFile(new URL('../js/ep133/ui/sampleUploadController.js',import.meta.url),'utf8');
  assert.match(events,/const pendingUploadEvents=new Map\(\)/);
  assert.match(events,/pendingUploadEvents\.set\(Number\(nodeId\),\{session:getDeviceSessionToken\(\)\}\)/);
  assert.match(events,/observation=observeNodes\(\[nodeId\]\)[\s\S]*if\(suppressionFor\(pendingUploadEvents,nodeId\)\)return/);
  assert.match(uploads,/markUploadPending\(target\.id\)/);
  assert.match(uploads,/clearUploadPending\(item\.slot\.id\)/);
});

test('My EP pastes and drops audio into the shared forward-only uploader',async()=>{
  const fs=await import('node:fs/promises');
  const ui=await fs.readFile(new URL('../js/ep133/ui/createEpWorkspace.js',import.meta.url),'utf8');
  const entry=await fs.readFile(new URL('../js/ep133/ui.js',import.meta.url),'utf8');
  const uploads=await fs.readFile(new URL('../js/ep133/ui/sampleUploadController.js',import.meta.url),'utf8');
  assert.match(ui,/clipboardData\?\.items/);
  assert.match(entry,/window\.addEventListener\('paste',workspace\.handlePaste\)/);
  assert.match(ui,/const slot=memory\.getSelected\(\)/);
  assert.match(ui,/uploadFilesToSlot\(slot,files\)/);
  assert.match(ui,/onDrop:uploadDroppedFiles/);
  assert.match(ui,/const mixedPreparedDrop=prepared&&\(transfer\?\.files\?\.length\|\|\s*Array\.from\(transfer\?\.items\|\|\[\]\)\.some\(item=>item\?\.kind==='file'\)\|\|\s*Array\.from\(transfer\?\.types\|\|\[\]\)\.includes\('Files'\)\)/);
  assert.match(ui,/if\(mixedPreparedDrop\)throw new Error\([^\n]+\);\s*if\(prepared\)return uploadFilesToSlot\(slot,getDroppedFiles\(event\)\)/);
  assert.match(ui,/if\(!folder\)return uploadFilesToSlot\(slot,getDroppedFiles\(event\)\)/);
  assert.match(ui,/return sampleUploadController\.uploadFilesToSlot\(slot,files,\{folderIngress:token,/);
  assert.match(uploads,/folderIngress\?\.consume\(\);\s*setMutating\(true\)/);
  const plan=await fs.readFile(new URL('../js/ep133/ui/sampleUploadPlan.js',import.meta.url),'utf8');
  assert.match(uploads,/planSampleUploadTargets\(audioFiles,\{startSlot:slot\.id,sampleStore,mode\}\)/);
  assert.match(uploads,/await assertSlotsEmpty\(\[target\.id\],fileOps\)/);
  assert.match(plan,/for\(let id=cursor;id<=999;id\+\+\)/);
  assert.match(plan,/if\(slot&&!slot\.file\)/);
});

test('My EP waits for the previous preview STOP before starting the newly selected sample',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/sampleReadController.js',import.meta.url),'utf8');
  assert.doesNotMatch(source,/playbackThrottleTimer/);
  const {createSampleReadController}=await import('../js/ep133/ui/sampleReadController.js');
  const commands=[],highlights=[];
  let acknowledgeStop;
  const controller=createSampleReadController({
    getDeviceSessionToken:()=>1,isConnected:()=>true,
    getMemory:()=>({setPreviewing:id=>highlights.push(id)}),
    startPlayback:async(node,preview)=>{commands.push(['start',node,preview]);},
    stopPlayback:node=>{commands.push(['stop',node]);return new Promise(resolve=>{acknowledgeStop=resolve;});},
    setTimeoutFn:()=>1,clearTimeoutFn:()=>{}
  });
  await controller.audition({id:7,file:{}});
  const second=controller.audition({id:8,file:{}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(commands,[['start',7,true],['stop',7]]);
  assert.deepEqual(highlights,[7]);
  acknowledgeStop();
  await second;
  assert.deepEqual(commands,[['start',7,true],['stop',7],['start',8,true]]);
  assert.deepEqual(highlights,[7,null,8]);
});

test('My EP renders delete as disabled if hardware has not authorized the selected slot',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/sampleMemory.js',import.meta.url),'utf8');
  assert.match(source,/slot\.node\?\.isDeletable===true\?'Delete selected sample/);
  assert.match(source,/disabled aria-disabled="true"/);
  assert.match(source,/selectedFiles\(\)\.filter\(item=>item\.node\?\.isDeletable===true\)/);
});

test('My EP confirms one multi-delete and deletes selected samples sequentially inside one FILE transaction',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/sampleDeleteController.js',import.meta.url),'utf8');
  assert.match(source,/const canonicalTargets=targets[\s\S]*sampleStore\.getSlot\(target\.id\)/);
  assert.match(source,/DELETE '\+canonicalTargets\.length\+' SELECTED SAMPLES\?/);
  assert.match(source,/if\(!await confirmAction\(message\)\)return false/);
  assert.match(source,/await runDeleteTransaction\(async fileOps=>\{/);
  assert.match(source,/for\(let index=0;index<canonicalTargets\.length;index\+\+\)[\s\S]*await fileOps\.deleteFile\(slot\.nodeId\|\|slot\.id,\{canDispatchObservedCopyRollback:\(\)=>\{/);
  assert.match(source,/await assertSlotsDeleted\(canonicalTargets\.map\(slot=>slot\.id\),fileOps\)/);
});

test('My EP uses Explorer-style Shift range and Ctrl/Cmd additive selection',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/sampleMemory.js',import.meta.url),'utf8');
  assert.match(source,/const additive=!!\(event\?\.ctrlKey\|\|event\?\.metaKey\)/);
  assert.match(source,/const extend=!!event\?\.shiftKey/);
  assert.match(source,/Array\.from\(\{length:end-start\+1\}/);
  assert.match(source,/if\(additive\)\{/);
});

test('EP library mouse wheel is native scrolling and never changes selection',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/sampleMemory.js',import.meta.url),'utf8');
  assert.doesNotMatch(source,/addEventListener\('wheel'/);
  assert.doesNotMatch(source,/wheelDelta/);
});

test('EP library Page Up/Down switches folder tabs while Home/End remain unused',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/sampleMemory.js',import.meta.url),'utf8');
  assert.match(source,/event\.key==='PageUp'\|\|event\.key==='PageDown'/);
  assert.match(source,/changeTab\(event\.key==='PageUp'\?-1:1\)/);
  const pageNavigation=source.split("if(event.key==='PageUp'||event.key==='PageDown'){")[1]?.split('    }')[0]||'';
  assert.ok(pageNavigation,'Page Up/Down navigation handler must exist');
  assert.ok(!pageNavigation.includes('event.altKey')&&!pageNavigation.includes("event.key==='Alt'"),'Tab navigation must not require Option');
  assert.doesNotMatch(source,/event\.key==='Home'/);
  assert.doesNotMatch(source,/event\.key==='End'/);
});

test('readonly EP sample name input permits list navigation while editable inputs capture keys',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/sampleMemory.js',import.meta.url),'utf8');
  assert.match(source,/active\?\.tagName==='INPUT'&&!active\.matches\?\.\('\.ep133-sample-name-input\[readonly\]'\)/);
  assert.match(source,/maxlength="16"/);
});

test('My EP single-sample reorder targets only the exact dropped slot',()=>{
  const slots=createSampleSlots([
    {nodeId:20,fileName:'/sounds/020.pcm',fileSize:10},
    {nodeId:21,fileName:'/sounds/021.pcm',fileSize:10},
    {nodeId:22,fileName:'/sounds/022.pcm',fileSize:10}
  ]);
  assert.deepEqual(planSampleTransferTargets(slots,[10],10,20),[]);
  assert.deepEqual(planSampleTransferTargets(slots,[10],10,19),[{sourceId:10,targetId:19}]);
  assert.deepEqual(
    planSampleTransferTargets(slots,[10,12,13],10,20),
    [{sourceId:10,targetId:23},{sourceId:12,targetId:25},{sourceId:13,targetId:26}]
  );
});

test('sample bar metadata is preserved exactly but remains read-only until HIL authoring evidence exists',async()=>{
  const {renderSampleProperties,getSamplePropertyChange}=await import('../js/ep133/sampleProperties.js');
  const slot={id:1,file:{name:'loop'},meta:{'time.mode':'bar','sound.bars':4}};
  const policy={authoring:false,writeValues:[],evidence:'hardware-observed-power-of-2-clamp'};
  const html=renderSampleProperties(slot,{barPolicy:policy});
  assert.match(html,/>4 BARS</);
  assert.match(html,/data-readonly="true"/);
  assert.equal(getSamplePropertyChange(slot,'sound.bars',1,{barPolicy:policy}),null);
  assert.deepEqual(
    getSamplePropertyChange(slot,'time.mode',-1,{barPolicy:policy}),
    {value:'bpm',extra:{'sound.bpm':120}}
  );
  const noBars={id:2,file:{name:'new'},meta:{'time.mode':'bpm'}};
  assert.equal(getSamplePropertyChange(noBars,'time.mode',1,{barPolicy:policy}),null);
});

test('My EP Properties uses source-backed enums, debounced writes, playmode release pairing, and readback',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/samplePropertiesController.js',import.meta.url),'utf8');
  const helpers=await fs.readFile(new URL('../js/ep133/sampleProperties.js',import.meta.url),'utf8');
  assert.match(source,/getSamplePropertyChange\(\{\.\.\.canonical,meta:desiredMeta\},key,direction,\{[\s\S]*playModes:profile\.playModes,[\s\S]*barPolicy:profile\.sampleBars/);
  assert.match(helpers,/export const TIME_MODES=Object\.freeze\(\['off','bpm','bar'\]\)/);
  assert.doesNotMatch(helpers,/BAR_VALUES/);
  assert.match(helpers,/data-readonly="true"/);
  assert.match(helpers,/export const PROPERTY_DEBOUNCE_MS=120/);
  assert.match(source,/payload\['envelope\.release'\]=Number\.isFinite\(release\)\?release:255/);
  assert.match(source,/withFileTransaction\('sample property write',operation,\{strict:true\}\)/);
  assert.match(source,/await fileOps\.setFileMetadata\(slot\.nodeId\|\|slot\.id,payload,\{\s*canDispatchObservedProperty:\(\)=>propertyStates\.get\(id\)===state&&!state\.replaced\s*\}\)/);
  assert.match(source,/const readback=await fileOps\.getFileMetadata\(slot\.nodeId\|\|slot\.id\)/);
  assert.match(source,/if\(!matches\)throw new Error\('EP did not confirm sample property '\+key\+'\.'\)/);
  assert.match(source,/key==='sound\.bars'&&profile\.sampleBars\?\.authoring!==true/);
  const uploads=await fs.readFile(new URL('../js/ep133/ui/sampleUploadController.js',import.meta.url),'utf8');
  const copies=await fs.readFile(new URL('../js/ep133/ui/sampleCopyController.js',import.meta.url),'utf8');
  assert.match(uploads,/barWriteMode:'omit'/);
  assert.match(copies,/barWriteMode:'preserve'/);
});

test('My EP blocks unverified Medieval Properties and MOVE/COPY at the UI boundary',async()=>{
  const fs=await import('node:fs/promises');
  const transfer=await fs.readFile(new URL('../js/ep133/ui/sampleTransferCoordinator.js',import.meta.url),'utf8');
  const properties=await fs.readFile(new URL('../js/ep133/ui/samplePropertiesController.js',import.meta.url),'utf8');
  const copies=await fs.readFile(new URL('../js/ep133/ui/sampleCopyController.js',import.meta.url),'utf8');
  assert.match(properties,/!profile\.advancedSampleMetadataWrites/);
  assert.match(properties,/SAMPLE PROPERTIES ARE NOT VERIFIED FOR/);
  assert.match(transfer,/!profile\.sampleTransfers/);
  assert.match(transfer,/MOVE\/COPY SAMPLE METADATA IS NOT VERIFIED FOR/);
  assert.match(copies,/allowAdvancedMetadata:profile\.advancedSampleMetadataWrites/);
});


test('My EP header shows model once in the title and only the human product name below',async()=>{
  const fs=await import('node:fs/promises');
  const html=await fs.readFile(new URL('../index.html',import.meta.url),'utf8');
  assert.deepEqual([getEpDeviceProfile('TE032AS001').title,getEpDeviceProfile('TE032AS001').name],['MY EP-133','K.O. II']);
  assert.deepEqual([getEpDeviceProfile('TE032AS005').title,getEpDeviceProfile('TE032AS005').name],['MY EP-1320','MEDIEVAL']);
  assert.deepEqual([getEpDeviceProfile('TE032AS006').title,getEpDeviceProfile('TE032AS006').name],['MY EP-40','RIDDIM']);
  assert.doesNotMatch(html,/id="ep133-device">MY EP-133/);
});

test('My EP is sample-only and uses SLOT NAME SIZE CH RATE columns',async()=>{
  const fs=await import('node:fs/promises');
  const html=await fs.readFile(new URL('../index.html',import.meta.url),'utf8');
  assert.doesNotMatch(html,/ep133-files-tab/);
  assert.doesNotMatch(html,/DEVICE FILE SYSTEM/);
  assert.match(html,/SLOT<\/span><span>NAME<\/span><span>SIZE<\/span><span>CH<\/span><span>RATE/);
  assert.doesNotMatch(html,/SLOT<\/span><span>NAME<\/span><span>SIZE<\/span><span>FORMAT/);
});

test('My EP multi-download emits individual WAV downloads instead of ZIP',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/sampleReadController.js',import.meta.url),'utf8');
  assert.match(source,/for\(let index=0;index<selectedSlots\.length;index\+\+\)[\s\S]*performDownload\(selectedSlots\[index\]/);
  assert.match(source,/saveAs:false/);
  assert.doesNotMatch(source,/createZip/);
  assert.doesNotMatch(source,/samples\.zip/);
});

test('EP sample rename uses one strict METADATA SET/readback transaction',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/sampleRenameController.js',import.meta.url),'utf8');
  assert.match(source,/const canonical=sampleStore\?\.getSlot\?\.\(slotId\)/);
  assert.match(source,/getActiveDeviceProfile\(\)\?\.advancedSampleMetadataWrites!==true/);
  assert.match(source,/assertBatchSession\(sessionToken\)/);
  assert.match(source,/withFileTransaction\('sample rename transaction',async fileOps=>\{/);
  assert.match(source,/await fileOps\.setFileMetadata\(live\.nodeId\|\|live\.id,\{name\},\{\s*canDispatchObservedProperty:canDispatch\s*\}\)/);
  assert.match(source,/const metadata=await fileOps\.getFileMetadata\(live\.nodeId\|\|live\.id\)/);
  assert.match(source,/\},\{strict:true\}\)/);
  assert.match(source,/sampleStore\.setMetadata\(canonical\.id,readback,\{verification:'verified'\}\)/);
  assert.doesNotMatch(source,/await setFileMetadata\(/);
  assert.doesNotMatch(source,/await getFileMetadata\(/);
});

test('EP sample filename normalization matches the device naming rules',async()=>{
  const {normalizeFileName}=await import('../js/ep133/filesystem.js');
  assert.equal(normalizeFileName('001 Kick 808.wav'),'001 kick 808');
  assert.equal(normalizeFileName('001 Kick 808.wav',true),'kick 808');
  assert.equal(normalizeFileName('Snärë/Bad\\Name.wav'),'snarebadname');
  assert.equal(normalizeFileName('Long sample filename here.wav'),'long sa.ame here');
});

import{getTargetSampleRate,parseWavAudioMeta,parseKo2Metadata,prepareTeenageMetadata,buildEp133DownloadAudioMeta,inspectEpReadyWav,prepareEp133Sample}from '../js/ep133/audio.js';
import{writeWav}from '../js/audio/independent/wav.js';

test('EP audio pipeline uses the local s16 WAV fast path without fetching the resampler',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',()=>assert.fail('Fast-path WAV requested WASM'));
  const stages=[];
  const pcm=new Uint8Array([1,0,2,0]);
  const file=new File([writeWav({channels:1,sample_rate:46875,format:'s16'},pcm)],'native.wav');
  const result=await prepareEp133Sample(file,{onProgress:(percent,stage)=>stages.push([percent,stage])});
  assert.deepEqual(result.data,pcm);
  assert.deepEqual(stages,[[100,{status:'ready',fastPath:true}]]);
  assert.equal(fetch.mock.callCount(),0);
});
test('EP WAV metadata parser ignores null terminator and padding inside TNGE payload',()=>{
  const json=JSON.stringify({'sound.playmode':'loop','sound.pitch':-12});
  const payload=new TextEncoder().encode(json);
  const listPayloadSize=12+payload.length+4;
  const bytes=new Uint8Array(12+8+listPayloadSize+(listPayloadSize&1));
  const view=new DataView(bytes.buffer);
  const put=(offset,text)=>new TextEncoder().encodeInto(text,bytes.subarray(offset,offset+text.length));
  put(0,'RIFF');view.setUint32(4,bytes.length-8,true);put(8,'WAVE');
  put(12,'LIST');view.setUint32(16,listPayloadSize,true);put(20,'INFO');put(24,'TNGE');
  view.setUint32(28,payload.length+4,true);
  bytes.set(payload,32);
  bytes[32+payload.length]=0;
  bytes[33+payload.length]=0x7f;
  bytes[34+payload.length]=0x01;
  bytes[35+payload.length]=0x02;
  assert.deepEqual(parseKo2Metadata(bytes),{'sound.playmode':'loop','sound.pitch':-12});
});

test('EP target sample rate follows pbarilla format metadata',()=>{
  const formats=[{type:'pcm',formats:[{format:'s16',channels:[1,2],'samplerate.range':[3000,46875]}]}];
  assert.equal(getTargetSampleRate({sample_rate:44000,channels:1},formats),44000);
  assert.equal(getTargetSampleRate({sample_rate:44100,channels:2},formats),44100);
  assert.equal(getTargetSampleRate({sample_rate:46875,channels:1},formats),46875);
  assert.equal(getTargetSampleRate({sample_rate:32000,channels:1},formats),32000);
  assert.equal(getTargetSampleRate({sample_rate:26250,channels:2},formats),26250);
  assert.equal(getTargetSampleRate({sample_rate:48000,channels:1},formats),46875);
  assert.equal(getTargetSampleRate({sample_rate:96000,channels:2},formats),46875);
});

test('EP target sample rate uses native rate when no range exists',()=>{
  const formats=[{type:'pcm',formats:[{format:'s16',channels:[2],'samplerate.native':44100}]}];
  assert.equal(getTargetSampleRate({sample_rate:48000,channels:2},formats),44100);
});

test('EP target sample rate falls back to 46875 when no supported format exists',()=>{
  assert.equal(getTargetSampleRate({sample_rate:44100,channels:2},[]),46875);
  assert.equal(getTargetSampleRate({sample_rate:44100,channels:3},[{type:'pcm',formats:[{format:'s16',channels:[1]}]}]),46875);
});

test('EP WAV metadata parser reads source rate and PCM layout',()=>{
  const bytes=new Uint8Array(48);const view=new DataView(bytes.buffer);
  new TextEncoder().encodeInto('RIFF',bytes.subarray(0,4));view.setUint32(4,40,true);new TextEncoder().encodeInto('WAVE',bytes.subarray(8,12));new TextEncoder().encodeInto('fmt ',bytes.subarray(12,16));view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,2,true);view.setUint32(24,44100,true);view.setUint32(28,176400,true);view.setUint16(32,4,true);view.setUint16(34,16,true);new TextEncoder().encodeInto('data',bytes.subarray(36,40));view.setUint32(40,4,true);
  const meta=parseWavAudioMeta(bytes);assert.equal(meta.rate,44100);assert.equal(meta.channels,2);assert.equal(meta.format,1);assert.equal(meta.bits,16);assert.equal(meta.dataOffset,44);assert.equal(meta.dataSize,4);
});


test('EP upload metadata emits loop start/end only as a complete pair',()=>{
  const missingEnd=prepareTeenageMetadata({
    sample_rate:44100,
    extra:{loop_start:4410}
  },46875);
  assert.equal('sound.loopstart' in missingEnd,false);
  assert.equal('sound.loopend' in missingEnd,false);

  const missingStart=prepareTeenageMetadata({
    sample_rate:44100,
    extra:{loop_end:22050}
  },46875);
  assert.equal('sound.loopstart' in missingStart,false);
  assert.equal('sound.loopend' in missingStart,false);
});

test('EP upload metadata follows the reference Teenage Engineering metadata rules',()=>{
  const meta=prepareTeenageMetadata({
    sample_rate:44100,
    extra:{
      loop_start:4410,
      loop_end:22050,
      midi_root_note:60,
      bpm:120,
      json:JSON.stringify({'sound.playmode':'loop','envelope.release':20,'sound.pitch':2,'sound.amplitude':100,'sound.rootnote':61})
    }
  },46875);
  assert.equal(meta['sound.loopstart'],4687);
  assert.equal(meta['sound.loopend'],23437);
  assert.equal(meta['sound.rootnote'],60);
  assert.equal(meta['sound.bpm'],120);
  assert.equal(meta['sound.playmode'],'loop');
  assert.equal(meta['envelope.release'],20);
  assert.equal(meta['sound.pitch'],2);
  assert.equal(meta['sound.amplitude'],100);
});

test('EP sample metadata follows the reference Teenage Engineering value bounds',()=>{
  const meta=prepareTeenageMetadata({
    sample_rate:46875,
    extra:{
      midi_root_note:0,
      bpm:200,
      json:JSON.stringify({'sound.amplitude':200,'sound.rootnote':1,'sound.bpm':180})
    }
  },46875);
  assert.equal(meta['sound.rootnote'],1);
  assert.equal(meta['sound.bpm'],180);
  assert.equal(meta['sound.amplitude'],200);
  const rejected=prepareTeenageMetadata({
    sample_rate:46875,
    extra:{json:JSON.stringify({'sound.amplitude':201,'sound.rootnote':0,'sound.bpm':181})}
  },46875);
  assert.equal('sound.rootnote' in rejected,false);
  assert.equal('sound.bpm' in rejected,false);
  assert.equal('sound.amplitude' in rejected,false);
});

test('EP embedded Teenage Engineering metadata corruption fails explicitly',()=>{
  assert.throws(
    ()=>prepareTeenageMetadata({sample_rate:46875,extra:{json:'{"sound.playmode":'}},46875),
    /Invalid embedded Teenage Engineering metadata JSON/
  );
  const broken='{"sound.playmode":';
  const paddedLength=broken.length+(broken.length&1);
  const bytes=new Uint8Array(32+paddedLength);
  const view=new DataView(bytes.buffer);
  const ascii=(offset,text)=>{for(let i=0;i<text.length;i++)bytes[offset+i]=text.charCodeAt(i);};
  ascii(0,'RIFF');view.setUint32(4,bytes.length-8,true);ascii(8,'WAVE');
  ascii(12,'LIST');view.setUint32(16,12+paddedLength,true);ascii(20,'INFO');ascii(24,'TNGE');view.setUint32(28,broken.length,true);
  new TextEncoder().encodeInto(broken,bytes.subarray(32));
  assert.throws(()=>parseKo2Metadata(bytes),/Invalid embedded Teenage Engineering metadata JSON/);
});

test('EP parser preserves SpeedUpperCut KO2 LIST/TNGE playmode metadata',()=>{
  const json=JSON.stringify({"sound.playmode":"loop","sound.amplitude":100});
  const paddedJsonLength=json.length+(json.length&1);
  const bytes=new Uint8Array(32+paddedJsonLength);
  const view=new DataView(bytes.buffer);
  const ascii=(offset,text)=>{for(let i=0;i<text.length;i++)bytes[offset+i]=text.charCodeAt(i);};
  ascii(0,'RIFF');view.setUint32(4,bytes.length-8,true);ascii(8,'WAVE');
  ascii(12,'LIST');view.setUint32(16,12+paddedJsonLength,true);ascii(20,'INFO');ascii(24,'TNGE');view.setUint32(28,json.length,true);
  new TextEncoder().encodeInto(json,bytes.subarray(32));
  assert.equal(parseKo2Metadata(bytes)['sound.playmode'],'loop');
});

test('EP download WAV embedded JSON follows the reference metadata cleaner',()=>{
  const meta=buildEp133DownloadAudioMeta({
    channels:1,samplerate:46875,format:'s16',
    'sound.rootnote':0,
    'sound.bpm':200,
    'sound.pitch':99,
    'sample.mode':'multi'
  });
  const json=JSON.parse(meta.extra.json);
  assert.equal('sound.rootnote' in json,false);
  assert.equal('sound.bpm' in json,false);
  assert.equal('sound.pitch' in json,false);
  assert.equal(json['sample.mode'],'multi');
  assert.equal(meta.extra.bpm,200);
});

test('EP download WAV metadata matches the reference createWav contract',()=>{
  const source={
    channels:1,samplerate:46875,format:'s16',
    'sound.rootnote':60,'sound.loopstart':10,'sound.loopend':100,'sound.bpm':120,
    'sound.playmode':'loop','sound.pitch':2,'sound.pan':-1,'sound.amplitude':100,
    'envelope.attack':3,'envelope.release':4,'time.mode':'free',
    'sample.start':-1,'sample.end':120,'sample.mode':'multi',
    regions:[{'sample.start':0,'sample.end':100}],ignored:'nope'
  };
  const meta=buildEp133DownloadAudioMeta(source);
  assert.equal(meta.channels,1);
  assert.equal(meta.sample_rate,46875);
  assert.equal(meta.format,'s16');
  assert.equal(meta.extra.midi_root_note,60);
  assert.equal(meta.extra.loop_start,10);
  assert.equal(meta.extra.loop_end,100);
  assert.equal(meta.extra.bpm,120);
  const json=JSON.parse(meta.extra.json);
  assert.equal(json['sample.start'],-1);
  assert.equal(json['sample.end'],120);
  assert.equal(json['sample.mode'],'multi');
  assert.deepEqual(json.regions,[{'sample.start':0,'sample.end':100}]);
  assert.equal('ignored' in json,false);
});

test('EP download WAV uses the reference WASM createWav encoder',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/audio.js',import.meta.url),'utf8');
  assert.match(source,/createReferenceWav\(String\(name\|\|'sample'\),audioMeta,pcm,\{module:resampler\}\)/);
  assert.doesNotMatch(source,/44\+pcm\.byteLength/);
});


test('EP-ready WAV fast path preserves supported source rate and rejects a mismatched explicit target',()=>{
  const bytes=new Uint8Array(48);
  const view=new DataView(bytes.buffer);
  const put=(offset,text)=>new TextEncoder().encodeInto(text,bytes.subarray(offset,offset+text.length));
  put(0,'RIFF');view.setUint32(4,40,true);put(8,'WAVE');
  put(12,'fmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);
  view.setUint32(24,32000,true);view.setUint32(28,64000,true);view.setUint16(32,2,true);view.setUint16(34,16,true);
  put(36,'data');view.setUint32(40,4,true);bytes.set([1,2,3,4],44);
  const formats=[{type:'pcm',formats:[{format:'s16',channels:[1,2],'samplerate.range':[3000,46875]}]}];

  const ready=inspectEpReadyWav(bytes,{formats});
  assert.ok(ready);
  assert.equal(ready.samplerate,32000);
  assert.deepEqual([...ready.data],[1,2,3,4]);
  assert.equal(inspectEpReadyWav(bytes,{formats,targetSampleRate:46875}),null);
});

test('My EP exposes the sample library before prioritized metadata hydration completes',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/sampleLibrarySync.js',import.meta.url),'utf8');
  const ui=await fs.readFile(new URL('../js/ep133/ui/createEpWorkspace.js',import.meta.url),'utf8');
  const properties=await fs.readFile(new URL('../js/ep133/ui/samplePropertiesController.js',import.meta.url),'utf8');
  assert.match(source,/setMetadataHydrating\(pending\.length>0\)/);
  assert.ok(source.indexOf('setSynchronized(true)')<source.indexOf('for(const slot of pending)'));
  assert.match(source,/prioritizeSampleSlots\(occupied,\{selectedId:preferredSelectedId,activeRange\}\)/);
  assert.match(source,/sampleStore\.getCachedMetadata\(slot\)/);
  assert.match(source,/sampleStore\.setMetadata\(slot\.id,metadata,\{verification:'cached'\}\)/);
  assert.match(source,/sampleStore\.setMetadata\(slot\.id,metadata\)/);
  assert.match(source,/LOADING '\+pending\.length\+' METADATA · '\+cached\+' CACHED/);
  assert.match(source,/const showSyncProgress=\(label,value\)=>\{\s*setGlobalProgress\(label,value\);\s*lastProgressRevision=getGlobalProgressRevision\(\);\s*\};/);
  assert.match(source,/setMetadataHydrating\(false\);\s*updateMutationAvailability\(\);\s*showSyncProgress\('SYNC',100\);/);
  assert.match(ui,/synchronized&&!metadataHydrating&&!mutating/);
  assert.match(properties,/!isSynchronized\(\)\|\|isMetadataHydrating\(\)\|\|isMutating\(\)/);
});

test('My EP initial sample sync lists only root and the direct \/sounds directory',async()=>{
  const fs=await import('node:fs/promises');
  const [source,ui]=await Promise.all([
    fs.readFile(new URL('../js/ep133/ui/sampleLibrarySync.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/createEpWorkspace.js',import.meta.url),'utf8')
  ]);
  assert.match(source,/runBootstrap\(async fileOps=>\{/);
  assert.match(source,/fileOps\.listDirectory\(0,'\/'\)/);
  assert.match(source,/fileOps\.listDirectory\(soundsParentId,'\/sounds',onSoundsPage,onSoundEntry\)/);
  assert.doesNotMatch(source,/listDeviceFiles/);
  assert.doesNotMatch(source,/listDirectory\([^)]*\/projects/);
  assert.match(ui,/withFileTransaction,listDirectory,getFileMetadata/);
});

test('My EP drag reorder does not require sample READ capability',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/sampleMemory.js',import.meta.url),'utf8');
  const start=source.indexOf("row.addEventListener('dragstart'");
  const block=source.slice(start,source.indexOf("row.addEventListener('dragend'",start));
  assert.doesNotMatch(block,/isReadable/);
});

test('project runtime gate blocks project operations for the live-verified reload settle window',()=>{
  let now=1000;
  const gate=createProjectRuntimeGate({now:()=>now});
  assert.equal(PROJECT_RUNTIME_SETTLE_MS,6000);
  assert.deepEqual(gate.getState(),{settling:false,settlingUntil:0,remainingMs:0});
  assert.deepEqual(gate.markReload(),{settling:true,settlingUntil:7000,remainingMs:6000});
  assert.throws(
    ()=>gate.assertSettled('sequencer transport'),
    error=>error?.code==='EP_PROJECT_RUNTIME_SETTLING'&&error?.remainingMs===6000
  );
  now=6999;
  assert.equal(gate.getState().remainingMs,1);
  now=7000;
  assert.equal(gate.assertSettled('sequencer transport').settling,false);
  gate.markReload();
  assert.equal(gate.reset().settling,false);
});

test('project reload marks runtime settling and later project mutations honor the gate',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/projectFilesystem.js',import.meta.url),'utf8');
  const reloadStart=source.indexOf('const reloadProject=async');
  const reloadEnd=source.indexOf('const reloadProjectArchive=async',reloadStart);
  const reload=source.slice(reloadStart,reloadEnd);
  assert.match(reload,/const runtimeSettle=projectRuntimeGate\.markReload\(\)/);
  assert.match(reload,/runtimeSettle/);
  const publicReload=source.slice(reloadEnd,source.indexOf('const uploadProjectArchive=async',reloadEnd));
  assert.match(publicReload,/assertProjectRuntimeSettled\('project reload'\)/);
  const uploadStart=source.indexOf('const uploadProjectArchive=async');
  const uploadEnd=source.indexOf('const downloadProjectArchive=async',uploadStart);
  assert.match(source.slice(uploadStart,uploadEnd),/assertProjectRuntimeSettled\('project write'\)/);
});

test('SampleStore metadata is invalidated or refreshed by device file events',async()=>{
  const fs=await import('node:fs/promises');
  const events=await fs.readFile(new URL('../js/ep133/ui/fileEvents.js',import.meta.url),'utf8');
  const ui=await fs.readFile(new URL('../js/ep133/ui/createEpWorkspace.js',import.meta.url),'utf8');
  assert.match(events,/sampleStore\.mergeMetadata\(nodeId,payload\.metadata\|\|\{\}\)/);
  assert.match(events,/FILE_ADDED\|\|event\.type===TE_SYSEX_FILE_EVENT_FILE_UPDATED\)[\s\S]*sampleStore\.invalidateMetadata\(nodeId\)/);
  assert.match(events,/TE_SYSEX_FILE_EVENT_FILE_DELETED\)[\s\S]*sampleStore\.removeFile\(nodeId\)/);
  assert.match(events,/sampleStore\.moveLocal\(oldId,item,/);
  assert.match(ui,/sampleStore\.clear\(\)/);
  assert.doesNotMatch(ui,/createSampleMetadataCache/);
});

test('SampleStore is the only sample-state mutation owner outside the sampleMemory projection',async()=>{
  const fs=await import('node:fs/promises');
  const paths=[
    '../js/ep133/ui/createEpWorkspace.js',
    '../js/ep133/ui/sampleLibrarySync.js',
    '../js/ep133/ui/fileEvents.js',
    '../js/ep133/ui/samplePropertiesController.js',
    '../js/ep133/ui/sampleDeleteController.js',
    '../js/ep133/ui/sampleUploadController.js',
    '../js/ep133/ui/sampleMoveController.js',
    '../js/ep133/ui/sampleCopyController.js',
    '../js/ep133/ui/sampleRenameController.js',
    '../js/ep133/ui/sampleTransferCoordinator.js',
    '../js/ep133/ui/sampleVerification.js'
  ];
  const sources=await Promise.all(paths.map(path=>fs.readFile(new URL(path,import.meta.url),'utf8')));
  for(const source of sources){
    assert.doesNotMatch(source,/sampleMetadataCache/);
    assert.doesNotMatch(source,/\blet\s+deviceFiles\b/);
    assert.doesNotMatch(source,/\bgetDeviceFiles\b/);
    assert.doesNotMatch(source,/\bsetDeviceFiles\b/);
    assert.doesNotMatch(source,/memory\.setMetadata\(/);
    assert.doesNotMatch(source,/memory\.mergeMetadata\(/);
    assert.doesNotMatch(source,/memory\.setSlot\(/);
    assert.doesNotMatch(source,/memory\.clearSlot\(/);
  }
  const ui=sources[0];
  const transfer=sources.at(-2);
  assert.match(ui,/const sampleStore=createSampleStore\(\)/);
  assert.match(ui,/sampleStore\.bindMemory\(memory\)/);
  assert.match(transfer,/planTransfers\(sampleStore\?\.getSlots\?\.\(\)\|\|\[],sourceIds,draggedId,dropSlot\?\.id\)/);
});

test('EP filesystem keeps chunk size scoped to the active device key',async()=>{
  const fs=await import('../js/ep133/filesystem.js');
  assert.equal(typeof fs.resetFileSystemState,'function');
  fs.resetFileSystemState();
});

test('EP FILE_DELETE payload encodes the file id',()=>{
  assert.deepEqual([...buildFileDeletePayload(0x1234)],[6,0x12,0x34]);
});

test('EP header keeps dedicated columns for memory, samples, and MIDI activity',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../css/my-ep.css',import.meta.url),'utf8');
  const rules=[...source.matchAll(/\.ep133-device-stats\{[^}]*grid-template-columns:([^;}]+)[^}]*\}/g)];
  assert.ok(rules.length>=1);
  const finalRule=rules.at(-1)?.[1]||'';
  assert.match(finalRule,/58px/);
});

test('EP MIDI activity hooks are tied to real SysEx send and receive paths',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/device.js',import.meta.url),'utf8');
  assert.match(source,/notifyMidiActivity\('tx'/);
  assert.match(source,/notifyMidiActivity\('rx'/);
  assert.match(source,/export function onMidiActivity/);
});

test('EP FILE event parser matches reference event payloads',()=>{
  const enc=new TextEncoder();
  const added=new Uint8Array(8+enc.encode('kick').length+1);
  const av=new DataView(added.buffer);
  av.setUint16(0,7);av.setUint16(2,42);av.setUint32(4,1234);added.set(enc.encode('kick'),8);
  assert.deepEqual(parseFileEvent(8,added),{nodeId:7,parentId:42,fileSize:1234,name:'kick'});
  assert.deepEqual(parseFileEvent(10,Uint8Array.from([0,7])),{nodeId:7});
  const metadataText=enc.encode('{"free_space_in_bytes":99}');
  const metadata=new Uint8Array(2+metadataText.length+1);
  new DataView(metadata.buffer).setUint16(0,42);metadata.set(metadataText,2);
  assert.deepEqual(parseFileEvent(3,metadata),{nodeId:42,metadata:{free_space_in_bytes:99}});
  assert.deepEqual(parseFileEvent(13,Uint8Array.from([0,7,0,42,0,8])),{oldNodeId:7,parentId:42,nodeId:8});
});


test('sampleMemory exposes sample-state mutation only through the SampleStore projection boundary',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/sampleMemory.js',import.meta.url),'utf8');
  assert.match(source,/const projection=\{[\s\S]*setSlots\(next\)[\s\S]*setMetadata\(nodeId,meta\)[\s\S]*setSlot\(entry\)[\s\S]*clearSlot\(id\)[\s\S]*setOperation\(id,/);
  assert.match(source,/return\{\s*projection,\s*setTabs\(/);
  assert.doesNotMatch(source,/return\{\s*setSlots\(/);
  assert.doesNotMatch(source,/const deleted=await onDelete/);
  assert.doesNotMatch(source,/if\(renamed\)slot\.meta=/);
});

test('My EP read and rename paths re-resolve canonical SampleStore state before device I/O',async()=>{
  const fs=await import('node:fs/promises');
  const read=await fs.readFile(new URL('../js/ep133/ui/sampleReadController.js',import.meta.url),'utf8');
  const rename=await fs.readFile(new URL('../js/ep133/ui/sampleRenameController.js',import.meta.url),'utf8');
  assert.match(read,/const canonicalSlot=slot=>/);
  assert.match(read,/sampleStore\?\.getSlot\?\.\(id\)/);
  assert.match(read,/const audition=(?:async )?inputSlot=>\{\s*const slot=canonicalSlot\(inputSlot\)/);
  // The download must use the original canonical intent, not resolve a new
  // occupant after an asynchronous wait. Revalidate live canonical identity.
  const intent=read.slice(read.indexOf('const captureReadIntent='),read.indexOf('const fallbackDownload='));
  assert.match(intent,/const slot=canonicalSlot\(inputSlot\)/);
  assert.match(intent,/assertIdentityReady\(id\);\s*const observedCurrent=captureObservedIdentity\(id\)/);
  assert.match(intent,/if\(getDeviceSessionToken\(\)!==session\|\|hasPendingIdentity\(id\)\|\|!observedCurrent\(\)\)return false;\s*const live=canonicalSlot\(slot\)/);
  assert.match(intent,/return Object\.freeze\(\{slot,id,session,current\}\)/);
  assert.match(read,/await startPlayback\(nodeId,true,\{canDispatchObservedPlayback:\(\)=>isCurrent\(\)&&intent\.current\(\)\}\)/);
  const download=read.slice(read.indexOf('const performDownload='),read.indexOf('const downloadOne='));
  assert.match(download,/const performDownload=async\(inputSlot,\{saveAs=false,index=0,total=1,intent=captureReadIntent\(inputSlot\)\}=\{\}\)=>\{\s*const\{slot,id\}=intent;\s*if\(!intent\.current\(\)\)throw/);
  assert.match(download,/if\(changed\|\|stale\|\|!intent\.current\(\)\)\s*throw/);
  assert.match(download,/await runReadTransaction\(async fileOps=>\{\s*check\(\);\s*const result=await fileOps\.getFile\(id,/);
  assert.match(download,/await fileOps\.getFile\(id,[\s\S]*?\}\);\s*check\(\);\s*const meta=slot\.meta\|\|await fileOps\.getFileMetadata\(id\);[\s\S]*?\}\)\);\s*check\(\);/);
  assert.ok(download.lastIndexOf('check();')<download.indexOf('const wav=await createWav')&&
    download.indexOf('const wav=await createWav')<download.indexOf('if(saveAs)await saveBlobAs'));
  const batch=read.slice(read.indexOf('const downloadMany='));
  assert.match(batch,/const intents=selectedSlots\.map\(captureReadIntent\);\s*for\(let index=0;index<selectedSlots\.length;index\+\+\)/);
  assert.match(batch,/assertBatchSession\(sessionToken\);\s*await performDownload\(selectedSlots\[index\],\{[\s\S]*?intent:intents\[index\]/);
  assert.match(rename,/const canonical=sampleStore\?\.getSlot\?\.\(slotId\)/);
  assert.match(rename,/withFileTransaction\('sample rename transaction'/);
  assert.match(rename,/await fileOps\.setFileMetadata\(live\.nodeId\|\|live\.id,\{name\},\{\s*canDispatchObservedProperty:canDispatch\s*\}\)/);
  assert.match(rename,/const metadata=await fileOps\.getFileMetadata\(live\.nodeId\|\|live\.id\)/);
  assert.match(rename,/assertBatchSession\(sessionToken\)/);
});

test('My EP runtime cannot mutate sample projection state outside SampleStore',async()=>{
  const fs=await import('node:fs/promises');
  const runtimePaths=[
    '../js/ep133/ui/createEpWorkspace.js',
    '../js/ep133/ui/fileEvents.js',
    '../js/ep133/ui/sampleLibrarySync.js',
    '../js/ep133/ui/samplePropertiesController.js',
    '../js/ep133/ui/sampleReadController.js',
    '../js/ep133/ui/sampleDeleteController.js',
    '../js/ep133/ui/sampleUploadController.js',
    '../js/ep133/ui/sampleMoveController.js',
    '../js/ep133/ui/sampleCopyController.js',
    '../js/ep133/ui/sampleRenameController.js',
    '../js/ep133/ui/sampleTransferCoordinator.js',
    '../js/ep133/ui/sampleVerification.js'
  ];
  const forbidden=/\bmemory\??\.(?:setSlots|setSlot|setEntries|setMetadata|mergeMetadata|clearSlot|setOperation|clearOperation|clearOperations)\s*\(/;
  for(const path of runtimePaths){
    const source=await fs.readFile(new URL(path,import.meta.url),'utf8');
    assert.doesNotMatch(source,forbidden,path+' bypasses SampleStore');
  }
  const ui=await fs.readFile(new URL('../js/ep133/ui/createEpWorkspace.js',import.meta.url),'utf8');
  const store=await fs.readFile(new URL('../js/ep133/sampleStore.js',import.meta.url),'utf8');
  const memory=await fs.readFile(new URL('../js/ep133/sampleMemory.js',import.meta.url),'utf8');
  assert.match(ui,/sampleStore\.bindMemory\(memory\)/);
  assert.match(store,/const projection=\(\)=>memory\?\.projection\|\|null/);
  assert.match(memory,/const projection=\{/);
  assert.doesNotMatch(store,/asMetadataCache/);
});

test('legacy standalone sample metadata cache is removed after SampleStore migration',async()=>{
  const fs=await import('node:fs/promises');
  await assert.rejects(
    ()=>fs.access(new URL('../js/ep133/sampleMetadataCache.js',import.meta.url)),
    error=>error?.code==='ENOENT'
  );
});


test('EP FILE scheduler exposes an explicit non-reentrant transport lease extended by the facade',async()=>{
  const fs=await import('node:fs/promises');
  const [transport,filesystem,scheduler]=await Promise.all([
    fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/filesystem.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/fileScheduler.js',import.meta.url),'utf8')
  ]);
  assert.match(transport,/const fileScheduler=createFileScheduler\(\{withLock:withBrowserFileLock\}\)/);
  assert.match(transport,/export function withFileTransportTransaction\(label,operation,\{strict=false\}=\{\}\)/);
  assert.match(transport,/FILE transaction lease is no longer active/);
  assert.match(transport,/getFileMetadata:track\(/);
  assert.match(transport,/getFileInfo:track\(/);
  assert.match(transport,/getFile:track\(getFileUnlocked\)/);
  assert.match(transport,/deleteFile:track\(deleteFileUnlocked\)/);
  assert.match(transport,/moveFile:track\(moveFileUnlocked\)/);
  assert.doesNotMatch(transport,/uploadSampleToSlot/);
  assert.match(filesystem,/export function withFileTransaction\(label,operation,\{strict=false\}=\{\}\)/);
  assert.match(filesystem,/uploadSampleToSlot:args=>sampleUploadForTransport\(args,fileOps\)/);
  assert.doesNotMatch(transport,/fileOperationQueue/);
  assert.match(scheduler,/const task=queue\.then\(async\(\)=>/);
  assert.match(scheduler,/queue=task\.catch\(\(\)=>\{\}\)/);
});

test('sample COPY transaction uses only lease-bound FILE operations until it exits',async()=>{
  const fs=await import('node:fs/promises');
  const source=await fs.readFile(new URL('../js/ep133/ui/sampleCopyController.js',import.meta.url),'utf8');
  const start=source.indexOf('const copyTransfer=async');
  const block=source.slice(start);
  assert.match(block,/const result=await runCopyTransaction\(async fileOps=>\{/);
  assert.match(block,/await fileOps\.getFile\(/);
  assert.match(block,/await fileOps\.getFileMetadata\(/);
  assert.match(block,/await fileOps\.uploadSampleToSlot\(/);
  assert.match(block,/await fileOps\.getFileInfo\(/);
  assert.match(block,/await fileOps\.deleteFile\(/);
  assert.doesNotMatch(block,/await getFile\(/);
  assert.doesNotMatch(block,/await getFileMetadata\(/);
  assert.doesNotMatch(block,/await uploadSampleToSlot\(/);
  assert.doesNotMatch(block,/await getFileInfo\(/);
  assert.doesNotMatch(block,/await deleteFile\(/);
});

test('native MOVE locks on ambiguity without implicit retry/resync; COPY resyncs only after its FILE lease',async()=>{
  const fs=await import('node:fs/promises');
  const [move,copy]=await Promise.all([
    fs.readFile(new URL('../js/ep133/ui/sampleMoveController.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/sampleCopyController.js',import.meta.url),'utf8')
  ]);
  assert.match(move,/markDeviceUnsafe\(reason\)/);
  assert.doesNotMatch(move,/await readDevice\(\)/);
  assert.doesNotMatch(move,/restored=await fileOps\.moveFile\(/);
  const transactionStart=copy.indexOf('const result=await runCopyTransaction(async fileOps=>{');
  const transactionEnd=copy.indexOf('\n      });\n      // FILE operation and journal have succeeded',transactionStart);
  const originCheck=copy.indexOf('originGuard.assertOrigin(origin);',transactionEnd);
  const revisionCheck=copy.indexOf('if(plan.some(({targetId})=>occupancyRevision(targetId)!==revisions.get(targetId)))',transactionEnd);
  const copiedBadge=copy.indexOf("sampleStore.setOperation(id,{status:'complete',label:'COPIED'",revisionCheck);
  const returnToSelection=copy.indexOf('return result;',copiedBadge);
  const resync=copy.indexOf('await readDevice()');
  assert.ok(transactionStart>=0&&transactionEnd>transactionStart&&originCheck>transactionEnd&&
    revisionCheck>originCheck&&copiedBadge>revisionCheck&&returnToSelection>copiedBadge&&resync>returnToSelection);
  const memory=await fs.readFile(new URL('../js/ep133/sampleMemory.js',import.meta.url),'utf8');
  assert.match(memory,/const result=await onTransfer[\s\S]*?if\(ids.length&&intent.generation===dragGeneration&&intent.session===getDeviceSession\(\)\)setSelection/);
});


test('remaining compound sample reads and verification windows use FILE transaction leases',async()=>{
  const fs=await import('node:fs/promises');
  const [library,properties,reads,uploads,events,rename]=await Promise.all([
    fs.readFile(new URL('../js/ep133/ui/sampleLibrarySync.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/samplePropertiesController.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/sampleReadController.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/sampleUploadController.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/fileEvents.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/sampleRenameController.js',import.meta.url),'utf8')
  ]);
  assert.match(library,/withFileTransaction\('sample library bootstrap',operation\)/);
  assert.match(properties,/withFileTransaction\('sample property write',operation,\{strict:true\}\)/);
  assert.match(reads,/withFileTransaction\('sample download read',operation\)/);
  assert.match(uploads,/withFileTransaction\('sample upload hydration',operation\)/);
  assert.match(events,/withFileTransaction\('FILE event reconciliation',operation\)/);
  assert.match(rename,/withFileTransaction\('sample rename transaction',async fileOps=>\{/);
  assert.match(rename,/\},\{strict:true\}\)/);
  assert.match(rename,/assertBatchSession\(sessionToken\)/);
});


test('project layer occupies one scheduler task while filesystem injects transport internals',async()=>{
  const fs=await import('node:fs/promises');
  const [project,filesystem,transport]=await Promise.all([
    fs.readFile(new URL('../js/ep133/projectFilesystem.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/filesystem.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8')
  ]);

  const uploadStart=project.indexOf('const uploadProjectArchive=async');
  const uploadEnd=project.indexOf('const downloadProjectArchive=async',uploadStart);
  const upload=project.slice(uploadStart,uploadEnd);
  const preflightStart=project.indexOf('const resolveProjectWritePreflight=async');
  const preflightEnd=project.indexOf('const captureProjectActivation=async',preflightStart);
  const preflight=project.slice(preflightStart,preflightEnd);
  assert.match(upload,/runFileOperation\(\(\)=>withStrictFirmwareDebugGuard\(async\(\)=>\{/);
  assert.match(upload,/resolveProjectWritePreflight\(\{/);
  assert.match(preflight,/await listDirectory\(/);
  assert.match(preflight,/await getFile\(/);
  assert.match(upload,/await putFile\(/);

  assert.match(filesystem,/runFileOperation:fileTransportInternals\.runFileOperation/);
  assert.match(filesystem,/listDirectory:fileTransportInternals\.listDirectory/);
  assert.match(filesystem,/listDeviceFiles:fileTransportInternals\.listDeviceFiles/);
  assert.match(filesystem,/getFile:fileTransportInternals\.getFile/);
  assert.match(filesystem,/putFile:fileTransportInternals\.putFile/);
  assert.doesNotMatch(project,/runFileOperation:\s*operation=>fileScheduler/);
  assert.doesNotMatch(project,/putFileUnlocked|listDirectoryUnlocked|getFileUnlocked/);
  assert.match(transport,/export const fileTransportInternals=Object\.freeze/);
});
test('FILE protocol builders and parsers live in a device-independent pure module',async()=>{
  const fs=await import('node:fs/promises');
  const protocolSource=await fs.readFile(new URL('../js/ep133/fileProtocol.js',import.meta.url),'utf8');
  const filesystemSource=await fs.readFile(new URL('../js/ep133/filesystem.js',import.meta.url),'utf8');
  assert.doesNotMatch(protocolSource,/\.\/device\.js/);
  assert.doesNotMatch(protocolSource,/requestFile|requestRead|fileScheduler|navigator\.locks/);
  assert.match(filesystemSource,/from '\.\/fileProtocol\.js\?v=20261001-1'/);
  assert.match(filesystemSource,/export\{\s*calculateMaxPayloadLength,buildFileInitPayload/);
  assert.doesNotMatch(filesystemSource,/export function buildFileInitPayload/);
  assert.doesNotMatch(filesystemSource,/export function buildFileMovePayload/);
  assert.doesNotMatch(filesystemSource,/export function buildFileGetInitPayload/);
});

test('filesystem facade protocol exports remain byte-for-byte equivalent to direct protocol exports',async()=>{
  const facade=await import('../js/ep133/filesystem.js');
  const protocol=await import('../js/ep133/fileProtocol.js');
  const cases=[
    ['buildFileInitPayload',[4096]],
    ['buildFileListPayload',[2,1000]],
    ['buildMetadataGetPayload',[7,3,'name']],
    ['buildFileInfoPayload',[7]],
    ['buildFileDeletePayload',[7]],
    ['buildFileMovePayload',[7,1000,8]],
    ['buildFileGetInitPayload',[7,0]],
    ['buildFileGetDataPayload',[3]]
  ];
  for(const[name,args]of cases)
    assert.deepEqual([...facade[name](...args)],[...protocol[name](...args)],name);
  const move=Uint8Array.from([0,7,3,232,0,8]);
  assert.deepEqual(facade.parseFileMoveResponse(move),protocol.parseFileMoveResponse(move));
});


test('sample filesystem layer owns sample policy without importing device transport',async()=>{
  const fs=await import('node:fs/promises');
  const sample=await fs.readFile(new URL('../js/ep133/sampleFilesystem.js',import.meta.url),'utf8');
  const filesystem=await fs.readFile(new URL('../js/ep133/filesystem.js',import.meta.url),'utf8');
  assert.doesNotMatch(sample,/from ['"]\.\/device\.js/);
  assert.doesNotMatch(sample,/requestFile|requestRead|fileScheduler|navigator\.locks/);
  assert.match(sample,/export function prepareSampleWritableMetadata/);
  assert.match(sample,/export function prepareSampleTransferMetadata/);
  assert.match(sample,/export async function uploadSampleToSlotWithTransport/);
  assert.match(filesystem,/from '\.\/sampleFilesystem\.js\?v=20261001-1'/);
  assert.doesNotMatch(filesystem,/const SAMPLE_WRITABLE_METADATA_KEYS/);
  assert.doesNotMatch(filesystem,/export function prepareSampleWritableMetadata/);
});

test('sample upload orchestration preserves PUT SET INIT order through injected transport',async()=>{
  const {uploadSampleToSlotWithTransport}=await import('../js/ep133/sampleFilesystem.js');
  const actions=[];
  const fileId=await uploadSampleToSlotWithTransport({
    data:Uint8Array.from([1,2,3,4]),
    filename:'Kick.wav',
    parentId:1000,
    destinationId:7,
    metadata:{
      name:'Kick',
      channels:1,
      samplerate:46875,
      format:'s16',
      'sound.pitch':-12
    }
  },{
    putFile:async options=>{
      actions.push(['put',options.filename,options.destinationId,options.metadata.name]);
      return 7;
    },
    setFileMetadata:async(id,metadata)=>actions.push(['metadata',id,metadata['sound.pitch']]),
    initFileSystem:async()=>actions.push(['init'])
  });
  assert.equal(fileId,7);
  assert.deepEqual(actions,[
    ['put','kick',7,'kick'],
    ['metadata',7,-12],
    ['init']
  ]);
});


test('project filesystem layer owns project orchestration without importing device transport directly',async()=>{
  const fs=await import('node:fs/promises');
  const [project,filesystem]=await Promise.all([
    fs.readFile(new URL('../js/ep133/projectFilesystem.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/filesystem.js',import.meta.url),'utf8')
  ]);
  assert.doesNotMatch(project,/from ['"]\.\/device\.js/);
  assert.doesNotMatch(project,/requestFile|requestRead|fileScheduler|navigator\.locks/);
  assert.match(project,/export function createProjectFilesystem/);
  assert.match(project,/export function assertProjectWriteActiveGuard/);
  assert.match(filesystem,/from '\.\/projectFilesystem\.js\?v=20261001-1'/);
  assert.doesNotMatch(filesystem,/function connectedProjectProfile/);
  assert.doesNotMatch(filesystem,/async function reloadProjectUnlocked/);
  assert.doesNotMatch(filesystem,/parseProjectArchive\(/);
});

test('filesystem facade preserves the project write guard export',async()=>{
  const facade=await import('../js/ep133/filesystem.js');
  const project=await import('../js/ep133/projectFilesystem.js');
  const args={destinationFid:9000,activeProjectFid:3000,requireInactive:true,expectedActiveProjectFid:3000};
  assert.equal(facade.assertProjectWriteActiveGuard(args),project.assertProjectWriteActiveGuard(args));
});


test('filesystem is a thin composition facade over protocol transport sample and project layers',async()=>{
  const fs=await import('node:fs/promises');
  const [facade,transport]=await Promise.all([
    fs.readFile(new URL('../js/ep133/filesystem.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8')
  ]);
  assert.ok(facade.split('\n').length<=120);
  assert.match(facade,/from '\.\/fileTransport\.js\?v=20261001-1'/);
  assert.match(facade,/from '\.\/sampleFilesystem\.js\?v=20261001-1'/);
  assert.match(facade,/from '\.\/projectFilesystem\.js\?v=20261001-1'/);
  assert.match(facade,/from '\.\/fileProtocol\.js\?v=20261001-1'/);
  assert.doesNotMatch(facade,/requestFile\(|requestRead\(|buildFilePutDataPayload\(/);
  assert.doesNotMatch(transport,/sampleFilesystem|projectFilesystem|uploadSampleToSlotWithTransport/);
  assert.doesNotMatch(transport,/parseProjectArchive|validateProjectArchive/);
});


test('FILE transport coordinates device operations and external FILE interference centrally',async()=>{
  const fs=await import('node:fs/promises');
  const [transport,filesystem,project,device]=await Promise.all([
    fs.readFile(new URL('../js/ep133/fileTransport.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/filesystem.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/projectFilesystem.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/device.js',import.meta.url),'utf8')
  ]);
  assert.match(transport,/createDeviceOperationCoordinator/);
  assert.match(transport,/onUnexpectedFileTraffic\(detail=>deviceOperationCoordinator\.observeUnexpectedFileTraffic\(detail\)\)/);
  assert.match(transport,/runFileOperation\(operation,label='FILE operation',options=\{\}\)/);
  assert.match(transport,/mode:'mutation'/);
  assert.match(filesystem,/getFileOperationCoordinatorState/);
  assert.match(project,/'project reload'\),'project reload',\{mode:'mutation'\}/);
  assert.match(project,/'project write transaction'\),'project write transaction',\{mode:'mutation'\}/);
  assert.match(device,/export function onUnexpectedFileTraffic/);
  assert.match(device,/rememberExpiredRequest\(frame\.id\)/);
});


test('device upload strips 001–999 numeric prefixes but preserves 000, longer numbers, and names without spaces',()=>{
  const cases=[
    ['001 Kick.wav','kick'],
    ['056 Big Snare.wav','big snare'],
    ['999 Hat.wav','hat'],
    ['000 Kick.wav','000 kick'],
    ['1000 Kick.wav','1000 kick'],
    ['056Kick.wav','056kick'],
    ['056.wav','056'],
    ['Kick.wav','kick']
  ];
  for(const [input,expected] of cases){
    assert.equal(normalizeFileName(input,true),expected,input);
  }
  assert.equal(normalizeFileName('056 Big Snare.wav'), '056 big snare');
});

test('device upload keeps the original extension until transport normalization, including long names',()=>{
  assert.equal(stripSampleUploadPrefix('056 Super Long Drum Loop.wav'),'Super Long Drum Loop.wav');
  assert.equal(stripSampleUploadPrefix('000 Drum Loop.wav'),'000 Drum Loop.wav');
  assert.equal(stripSampleUploadPrefix('056.wav'),'056.wav');
  assert.equal(normalizeFileName(stripSampleUploadPrefix('056 Super Long Drum Loop.wav')),
    normalizeFileName('Super Long Drum Loop.wav'));
});

test('pad evidence is capture-observed, exact-firmware scoped and never writable on any SKU',()=>{
  const records=listCapabilityEvidence({capability:CAPABILITY_KEYS.PAD_METADATA});
  assert.equal(records.length,3);
  for(const record of records){
    assert.equal(record.rights.write,false);
    assert.equal(record.rights.read,record.sku==='TE032AS001');
    if(record.sku==='TE032AS001'){
      assert.equal(record.level,CAPABILITY_EVIDENCE.CAPTURE_OBSERVED);
      assert.equal(record.sourceType,'capture');
      assert.match(record.source,/e962c91cf1ac5fe274c89bad257dcc536f97702b98c2357082b0ba53001d9126/);
      assert.match(record.source,/f25620432bdf565002bf453a7adda6a31fc53ea624d8ad4ed6ac81de40a85688/);
      assert.match(record.reason,/3202/);assert.match(record.reason,/incomplete/i);
      assert.equal(resolveRegisteredCapabilityEvidence(record.sku,CAPABILITY_KEYS.PAD_METADATA,'2.5.1').firmwareMatch,true);
      assert.equal(resolveRegisteredCapabilityEvidence(record.sku,CAPABILITY_KEYS.PAD_METADATA,'2.5.2').firmwareMatch,false);
    }else assert.equal(record.level,CAPABILITY_EVIDENCE.UNVERIFIED);
  }
});
