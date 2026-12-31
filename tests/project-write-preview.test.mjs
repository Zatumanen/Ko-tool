import{proofDevice,runtimeIdentity}from './helpers/recovery-proof.mjs';
import test from'node:test';
import assert from'node:assert/strict';
import{createMemoryProjectRecoveryStore}from'../js/ep133/projectRecovery.js';
import{createProjectFilesystem}from'../js/ep133/projectFilesystem.js';
import{patchProjectArchiveMembers}from'../js/ep133/projectArchive.js';

const writeText=(bytes,offset,length,text)=>{
  bytes.fill(0,offset,offset+length);
  for(let index=0;index<text.length&&index<length;index++)bytes[offset+index]=text.charCodeAt(index);
};
const member=(path,payload)=>{
  const data=Uint8Array.from(payload);
  const header=new Uint8Array(512);
  writeText(header,0,100,path);
  writeText(header,100,8,'0000644\0');
  writeText(header,124,12,data.length.toString(8)+'\0');
  header[156]='0'.charCodeAt(0);header.fill(0x20,148,156);
  let sum=0;for(const byte of header)sum+=byte;
  const checksum=sum.toString(8)+'\0';writeText(header,148,8,checksum);
  for(let index=148+checksum.length;index<156;index++)header[index]=0x20;
  const padded=new Uint8Array(Math.ceil(data.length/512)*512);padded.set(data);
  return[header,padded];
};
const tar=bars=>{
  const chunks=[
    ...member('vendor_blob',[1,2,3]),
    ...member('patterns/a01',[0,bars,0,0])
  ];
  const out=new Uint8Array(chunks.reduce((sum,chunk)=>sum+chunk.length,1024));
  let offset=0;
  for(const chunk of chunks){out.set(chunk,offset);offset+=chunk.length;}
  return out;
};
const projectFile=data=>({
  name:'P02.tar',size:data.byteLength,type:'application/x-tar',
  async arrayBuffer(){return data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength);}
});

const fixtureDevice=await proofDevice({sku:'TE032AS001',metadata:{serial:'PREVIEW-DEVICE',os_version:'2.5.1'}});
const harness=({onProjectRead=()=>{},atCheckpoint=null}={})=>{
  let current=tar(1);
  let putCalls=0,checkpointSaves=0;
  let sourceFid=3002,activeFid=3001,lastCheckpointId;
  const memory=createMemoryProjectRecoveryStore();
  const recoveryStore={...memory,async saveCheckpoint(checkpoint){
    checkpointSaves++;lastCheckpointId=checkpoint.id;
    await memory.saveCheckpoint(checkpoint);
    if(atCheckpoint==='archive')current=tar(3);
    if(atCheckpoint==='target')sourceFid=3003;
    if(atCheckpoint==='activate')activeFid=3002;
  }};
  const filesystem=createProjectFilesystem({
    runFileOperation:operation=>operation(),
    withStrictFirmwareDebugGuard:operation=>operation(),
    getConnectedDeviceInfo:()=>fixtureDevice,
    markDeviceUnsafe(){},isDeviceUnsafe:()=>false,
    async initRead(){},async initFileSystem(){},
    async listDirectory(nodeId){
      if(nodeId===0)return[
        {nodeId:1000,fileName:'/sounds',fileType:'folder'},
        {nodeId:2000,fileName:'/projects',fileType:'folder'}
      ];
      if(nodeId===1000)return[];
      if(nodeId===2000)return[
        {nodeId:3001,fileName:'/projects/01',fileType:'folder',fileSize:current.byteLength},
        {nodeId:sourceFid,fileName:'/projects/02',fileType:'folder',fileSize:current.byteLength}
      ];
      return[];
    },
    async listDeviceFiles(){return[];},
    async getFile(nodeId){
      if(nodeId!==sourceFid)throw new Error('unexpected getFile '+nodeId);
      onProjectRead();
      return{name:'02',size:current.byteLength,data:current.slice()};
    },
    async putFile({data}){putCalls++;current=data.slice();},
    async getFileMetadata(nodeId){return nodeId===2000?{active:activeFid}:{active:null};},
    async setFileMetadata(){},
    recoveryStore
  });
  return{
    filesystem,
    setCurrent:data=>{current=data.slice();},
    current:()=>current.slice(),lastCheckpoint:()=>memory.getCheckpoint(lastCheckpointId),
    stats:()=>({putCalls,checkpointSaves})
  };
};

test('project write preview reads the live destination and creates no checkpoint or FILE mutation',async()=>{
  const h=harness();
  const candidate=tar(2);
  const preview=await h.filesystem.previewProjectArchiveWrite(projectFile(candidate),{requireInactive:true});
  assert.equal(preview.project,'02');
  assert.equal(preview.activeProjectBeforeWrite,3001);
  assert.equal(preview.diff.members.changed,1);
  assert.equal(preview.diff.changedMembers[0].path,'patterns/a01');
  assert.equal(preview.diff.changedMembers[0].kind,'pattern');
  assert.equal(preview.diff.unknown.touched,0);
  assert.equal(preview.diff.unknown.preserved,1);
  assert.match(preview.original.crc32,/^[0-9a-f]{8}$/i);
  assert.match(preview.candidate.crc32,/^[0-9a-f]{8}$/i);
  assert.deepEqual(h.stats(),{putCalls:0,checkpointSaves:0});
});

test('planned sample slots satisfy only the read-only preview and never the actual writer',async()=>{
  const h=harness();
  const pad=new Uint8Array(26);pad[16]=100;pad[20]=255;pad[24]=60;
  const original=patchProjectArchiveMembers(tar(1),{'pads/a/p01':pad});
  h.setCurrent(original);
  pad[1]=8;
  const file=projectFile(patchProjectArchiveMembers(original,{'pads/a/p01':pad}));
  const options={requireInactive:true,plannedSampleSlots:[8]};
  const preview=await h.filesystem.previewProjectArchiveWrite(file,options);
  assert.deepEqual(preview.sampleDependencies.referencedSampleSlots,[8]);
  await assert.rejects(h.filesystem.uploadProjectArchive(file,options),/missing sample slots: 008/i);
  assert.deepEqual(h.stats(),{putCalls:0,checkpointSaves:0});
});

test('project write refuses stale diff previews before checkpoint creation or FILE PUT',async()=>{
  const h=harness();
  const candidate=tar(2);
  const preview=await h.filesystem.previewProjectArchiveWrite(projectFile(candidate),{requireInactive:true});
  h.setCurrent(tar(3));
  await assert.rejects(()=>h.filesystem.uploadProjectArchive(projectFile(candidate),{
    requireInactive:true,performReload:false,
    expectedOriginalCrc32:preview.original.crc32,
    expectedCandidateCrc32:preview.candidate.crc32
  }),/project changed on device after diff preview/i);
  assert.deepEqual(h.stats(),{putCalls:0,checkpointSaves:0});
});

test('project Restore writer refuses changed approved session after its queued preflight before journaling or FILE PUT',async()=>{
  let session='device-a:epoch-1',checks=0;
  const h=harness({onProjectRead:()=>{session='device-b:epoch-2';}});
  await assert.rejects(()=>h.filesystem.uploadProjectArchive(projectFile(tar(2)),{
    requireInactive:true,performReload:false,
    assertSession:()=>{
      checks++;
      if(session!=='device-a:epoch-1')throw new Error('Approved EP session changed before project write.');
    }
  }),/Approved EP session changed/);
  assert.ok(checks>=2,'the queued project writer must re-check after reading device state');
  assert.deepEqual(h.stats(),{putCalls:0,checkpointSaves:0},
    'stale Restore must create no checkpoint or send FILE PUT');
});

test('editor source must still identify the same project and archive both before and after preview',async()=>{
  const h=harness(),file=projectFile(tar(2));
  const baseline=await h.filesystem.previewProjectArchiveWrite(file,{requireInactive:true});
  const editSource={project:baseline.project,fileId:baseline.fileId,
    size:baseline.original.size,crc32:baseline.original.crc32};
  for(const stale of [{...editSource,fileId:baseline.fileId+1},{...editSource,project:'03'},
      {...editSource,size:baseline.original.size-1},{...editSource,crc32:'different'}]){
    await assert.rejects(h.filesystem.previewProjectArchiveWrite(file,{requireInactive:true,editSource:stale}),
      /project changed on device since editing began/i);
    await assert.rejects(h.filesystem.uploadProjectArchive(file,{requireInactive:true,editSource:stale,
      expectedOriginalCrc32:baseline.original.crc32,expectedCandidateCrc32:baseline.candidate.crc32}),
      /project changed on device since editing began/i);
    assert.deepEqual(h.stats(),{putCalls:0,checkpointSaves:0});
  }
  const matching=await h.filesystem.previewProjectArchiveWrite(file,{requireInactive:true,editSource});
  assert.equal(matching.original.crc32,baseline.original.crc32);
});

for(const atCheckpoint of ['archive','target','activate']){
  test('editor refuses a changed '+atCheckpoint+' after checkpoint without writing or rolling back',async()=>{
    const h=harness({atCheckpoint}),file=projectFile(tar(2));
    const baseline=await h.filesystem.previewProjectArchiveWrite(file,{requireInactive:true});
    const editSource={project:baseline.project,fileId:baseline.fileId,
      size:baseline.original.size,crc32:baseline.original.crc32};
    await assert.rejects(h.filesystem.uploadProjectArchive(file,{
      requireInactive:true,performReload:false,editSource,
      expectedOriginalCrc32:baseline.original.crc32,expectedCandidateCrc32:baseline.candidate.crc32
    }),/project changed on device since editing began|currently active/i);
    assert.deepEqual(h.stats(),{putCalls:0,checkpointSaves:1});
    assert.deepEqual(h.current(),tar(atCheckpoint==='archive'?3:1));
    assert.equal((await h.lastCheckpoint()).status,'aborted');
  });
}
