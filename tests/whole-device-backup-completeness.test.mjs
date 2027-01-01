import test from 'node:test';
import assert from 'node:assert/strict';
import{createBackupRestoreController}from '../js/ep133/ui/backupRestoreController.js';
import{readEpBackupBundleFile}from '../js/ep133/backupBundle.js';

function element(){return{hidden:true,disabled:false,dataset:{},addEventListener(type,handler){this[type]=handler;}};}

function fixture({soundsNode=undefined}={}){
 const events=[],archives=[],statuses=[],detail=element(),phase=element(),progress=element();
 const controls=Object.fromEntries([
  ['#ep133-backup-official-device',element()],['#ep133-backup-detail',detail],
  ['#ep133-backup-phase',phase],['#ep133-backup-operation',progress]
 ]);
 const dialog={...element(),hidden:false,querySelector:id=>controls[id]||null};
 const zip=element(),tar=element();
 const device={sku:'TE032AS001',identitySku:'TE032AS002',baseSku:'TE032AS001',metadata:{os_version:'2.5.1'}};
 createBackupRestoreController({
  dialog,backupDeviceButton:zip,backupProjectButton:tar,
  captureBatchSession:()=>'original',assertBatchSession:token=>assert.equal(token,'original'),
  getSelectedProject:()=>'02',getConnectedDeviceInfo:()=>device,
  uploadProjectArchive:()=>assert.fail('read-only backup must not write to the device'),
  withFileTransaction:async(label,operation)=>{
   assert.equal(label,'backup snapshot');
   return operation({
    listDirectory:async(id,path)=>{
     events.push(['LIST',id,path]);
     if(id===0)return[
      {nodeId:2000,fileName:'/projects',fileType:'folder'},
      ...(soundsNode===undefined?[]:[{nodeId:soundsNode,fileName:'/sounds',fileType:'folder'}])
     ];
     if(id===2000)return[{nodeId:3002,fileName:'/projects/02',fileType:'folder'}];
     assert.equal(id,1000,'actual verified sounds directory is empty in this fixture');
     return[];
    },
    getFileMetadata:async id=>{events.push(['META',id]);return{active:3001};},
    getFile:async id=>{events.push(['GET',id]);return{data:new Uint8Array(1024)};}
   });
  },
  saveBlob:async(blob,name)=>{archives.push({blob,name});return'saved';},
  setStatus:message=>statuses.push(message)
 });
 return{zip,tar,pak:controls['#ep133-backup-official-device'],events,archives,statuses,phase,detail};
}

for(const [format,button] of [['ZIP','zip'],['PAK','pak']]){
 test('whole-device '+format+' must not treat an absent /sounds root as an empty library',async()=>{
  const f=fixture();
  await f[button].click();
  assert.equal(f.archives.length,0,'no incomplete archive can be offered or saved');
  assert.equal(f.phase.textContent,'FAILED');
  assert.match(f.detail.textContent,/\/sounds library.*could not be verified/i);
  assert.deepEqual(f.events,[['LIST',0,'/']],'stop immediately after the incomplete root listing');
  assert.equal(f.statuses.some(text=>text.includes('FILE WRITTEN')),false);
 });
}

test('whole-device ZIP accepts a valid /sounds folder with an authoritatively empty inventory',async()=>{
 const f=fixture({soundsNode:1000});
 await f.zip.click();
 assert.equal(f.phase.textContent,'RESULT');
 assert.equal(f.archives.length,1);
 const{name,blob}=f.archives[0];
 const bundle=await readEpBackupBundleFile(new File([blob],name));
 assert.equal(bundle.manifest.scope,'device');
 assert.deepEqual(bundle.projects.map(p=>p.number),['02']);
 assert.deepEqual(bundle.samples,[]);
 assert.ok(f.events.some(event=>event.join(' ')==='LIST 1000 /sounds'));
});

test('project-only TAR remains available when /sounds is absent, without claiming a full backup',async()=>{
 const f=fixture();
 await f.tar.click();
 assert.equal(f.phase.textContent,'RESULT');
 assert.deepEqual(f.archives.map(item=>item.name),['P02.tar']);
 assert.deepEqual(f.statuses,['BACKUP P02 FILE WRITTEN']);
});

test('plain project TAR reads its selected project, not active metadata or sample inventory',async()=>{
 const f=fixture({soundsNode:1000});
 await f.tar.click();
 assert.deepEqual(f.archives.map(item=>item.name),['P02.tar']);
 assert.deepEqual(new Uint8Array(await f.archives[0].blob.arrayBuffer()),new Uint8Array(1024));
 assert.deepEqual(f.events,[['LIST',0,'/'],['LIST',2000,'/projects'],['GET',3002]]);
});
