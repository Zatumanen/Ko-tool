import{test,expect}from '@playwright/test';
import path from 'node:path';
import{fileURLToPath}from 'node:url';
import{inflateRawSync}from 'node:zlib';
import{readFile}from 'node:fs/promises';
import{createEpBackupBundle}from '../../js/ep133/backupBundle.js';
import{TE_SYSEX_FILE,TE_SYSEX_FILE_GET,TE_SYSEX_FILE_GET_TYPE_INIT}from '../../js/ep133/constants.js';

const fakeEpScript=path.join(path.dirname(fileURLToPath(import.meta.url)),'fake-ep-browser.js');
const openBackup=async(page,{projects=2,samples=null,selectProject02=false,osVersion=null}={})=>{
  if(osVersion){
    const fixture=await readFile(fakeEpScript,'utf8'),identity="sku='TE032AS001',osVersion='2.5.1'";
    expect(fixture).toContain(identity);
    await page.addInitScript({content:fixture.replace(identity,"sku='TE032AS001',osVersion='"+osVersion+"'")});
  }else await page.addInitScript({path:fakeEpScript});
  await page.goto('/');
  await page.evaluate(({projects,samples})=>{
    window.__fakeEp.seedProjects(projects);
    if(samples!==null)window.__fakeEp.seedSamples(samples,64);
  },{projects,samples});
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:30000});
  await page.locator('#ep133-view-projects').click();
  await expect(page.locator('.ep-project-row')).toHaveCount(projects,{timeout:30000});
  if(selectProject02){
    await page.locator('[data-project="02"]').click();
    await expect(page.locator('#ep133-project-inspector')).toContainText('2/2 AVAILABLE');
  }
  await page.locator('#ep133-project-backup').click();
  await expect(page.locator('#ep133-backup-dialog')).toBeVisible();
};

// The real app may require a fresh click if the initial backup gesture expired.
const expectSaveOutcome=async(page,expected,{timeout=7000}={})=>{
  const phase=page.locator('#ep133-backup-phase');
  await expect(phase).toHaveText(new RegExp('^(?:'+expected+'|READY TO SAVE)$'),{timeout});
  if(await phase.textContent()==='READY TO SAVE')
    await page.getByRole('button',{name:'Save prepared backup',exact:true}).click();
  await expect(phase).toHaveText(expected,{timeout});
};

test('9 projects / 331 samples: in-dialog counters reach exact completed file totals without writes',async({page})=>{
  test.setTimeout(150000);
  await openBackup(page,{projects:9,samples:331});
  await page.evaluate(()=>{
    window.__savedBackupFiles=[];
    window.showSaveFilePicker=async options=>{
      const record={name:options.suggestedName,bytes:0,closed:false};
      window.__savedBackupFiles.push(record);
      return{async createWritable(){return{
        async write(blob){record.bytes=(await blob.arrayBuffer()).byteLength;},
        async close(){record.closed=true;}
      };}};
    };
  });
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-backup-device').click();
  await expect(page.locator('#ep133-backup-operation')).toBeVisible();
  await expect(page.locator('#ep133-backup-close')).toBeDisabled();
  await expectSaveOutcome(page,'RESULT',{timeout:120000});
  await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 9/9 · SAMPLES 331/331');
  await expect(page.locator('#ep133-backup-detail')).toContainText('FILE WRITTEN');
  const outcome=await page.evaluate(start=>({
    saved:window.__savedBackupFiles,
    mutating:window.__fakeEp.requestLog.slice(start).filter(r=>r.command===5&&
      ([2,6,12].includes(r.sub)||(r.sub===7&&r.type===1)))
  }),before);
  expect(outcome.saved).toHaveLength(1);
  expect(outcome.saved[0].closed).toBe(true);
  expect(outcome.saved[0].bytes).toBeGreaterThan(10000);
  expect(outcome.mutating).toEqual([]);
  await expect(page.locator('#ep133-backup-close')).toBeEnabled();
});

test('paused FILE_GET leaves visible activity, identifies current project and forbids cancelling',async({page})=>{
  // Finish inspector's own read before opening the modal and holding P01.
  await openBackup(page,{selectProject02:true});
  await page.evaluate(()=>{
    window.__fakeEp.holdNextGet(3001);
    window.showSaveFilePicker=async()=>({
      async createWritable(){return{async write(){},async close(){}};}
    });
  });
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-backup-device').click();
  await expect.poll(()=>page.evaluate(()=>window.__fakeEp.hasHeldGet),{timeout:1500}).toBe(true);
  await expect(page.locator('#ep133-backup-phase')).toHaveText('READING PROJECTS');
  await expect(page.locator('#ep133-backup-counts')).toContainText('PROJECTS 0/2');
  await expect(page.locator('#ep133-backup-current')).toHaveText('P01.tar');
  await expect(page.locator('#ep133-backup-operation')).toHaveAttribute('data-state','running');
  await expect(page.locator('#ep133-backup-close')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.locator('#ep133-backup-dialog')).toBeVisible();
  await page.evaluate(()=>window.__fakeEp.releaseHeldGet());
  await expectSaveOutcome(page,'RESULT',{timeout:25000});
  expect(await page.evaluate(start=>window.__fakeEp.requestLog.slice(start).filter(r=>
    r.command===5&&([2,6,12].includes(r.sub)||(r.sub===7&&r.type===1))
  ),before)).toEqual([]);
});

test('whole-device backup refuses a root reply missing sounds rather than claiming zero samples',async({page})=>{
  test.setTimeout(70000);
  await openBackup(page,{selectProject02:true});
  const start=await page.evaluate(()=>{
    window.__omittedSoundsSaveCount=0;
    window.showSaveFilePicker=async()=>({
      async createWritable(){return{
        async write(){window.__omittedSoundsSaveCount++;},async close(){}
      };}
    });
    window.__fakeEp.omitSoundsFromNextRootList();
    return window.__fakeEp.requestLog.length;
  });
  await page.locator('#ep133-backup-device').click();
  const phase=page.locator('#ep133-backup-phase');
  await expect(phase).toHaveText(/^(FAILED|RESULT|READY TO SAVE)$/,{timeout:30000});
  if(await phase.textContent()==='READY TO SAVE'){
    await page.getByRole('button',{name:'Save prepared backup',exact:true}).click();
    await expect(phase).toHaveText(/^(FAILED|RESULT)$/);
  }
  const outcome=await page.evaluate(start=>({
    writes:window.__omittedSoundsSaveCount,
    phase:document.querySelector('#ep133-backup-phase').textContent,
    detail:document.querySelector('#ep133-backup-detail').textContent,
    counts:document.querySelector('#ep133-backup-counts').textContent,
    traffic:window.__fakeEp.requestLog.slice(start).filter(r=>r.command===5)
  }),start);
  console.log('WHOLE BACKUP MISSING SOUNDS ROOT',JSON.stringify({writes:outcome.writes,
    phase:outcome.phase,detail:outcome.detail,counts:outcome.counts}));
  expect(outcome.writes).toBe(0);
  expect(outcome.phase).toBe('FAILED');
  expect(outcome.detail).toMatch(/\/sounds library.*could not be verified/i);
  expect(outcome.traffic.filter(r=>[2,3,6,12].includes(r.sub)||r.sub===7&&r.type===1)).toEqual([]);
});

test('mid-backup FILE_GET error is visible as FAILED; next backup can retry',async({page})=>{
  await openBackup(page);
  await page.evaluate(()=>{
    window.__fakeEp.rejectNextGet(8);
    window.__saveCount=0;
    window.showSaveFilePicker=async()=>{window.__saveCount++;return{
      async createWritable(){return{async write(){},async close(){}};}
    };};
  });
  await page.locator('#ep133-backup-device').click();
  await expect(page.locator('#ep133-backup-phase')).toHaveText('FAILED',{timeout:20000});
  await expect(page.locator('#ep133-backup-detail')).toContainText('fake file read refused');
  await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 2/2 · SAMPLES 1/2');
  expect(await page.evaluate(()=>window.__saveCount)).toBe(0);
  await expect(page.locator('#ep133-backup-close')).toBeEnabled();
  await expect(page.locator('#error-dialog')).toBeHidden();
  await page.locator('#ep133-backup-device').click();
  await expectSaveOutcome(page,'RESULT',{timeout:20000});
  await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 2/2 · SAMPLES 2/2');
  expect(await page.evaluate(()=>window.__saveCount)).toBe(1);
});

test('picker permission rejection fails visibly without download fallback; close and rerun work',async({page})=>{
  await openBackup(page);
  await page.evaluate(()=>{
    window.__saveAttempts=0;
    window.showSaveFilePicker=async()=>{
      window.__saveAttempts++;
      throw Object.assign(new Error('Saving permission denied'),{name:'NotAllowedError'});
    };
  });
  await page.locator('#ep133-backup-project').click();
  await expectSaveOutcome(page,'FAILED',{timeout:20000});
  await expect(page.locator('#ep133-backup-detail')).toContainText('Saving permission denied');
  await expect(page.locator('#error-dialog')).toBeHidden();
  await page.locator('#ep133-backup-close').click();
  await expect(page.locator('#ep133-backup-dialog')).toBeHidden();
  await page.locator('#ep133-project-backup').click();
  await page.evaluate(()=>{
    window.showSaveFilePicker=async()=>({
      async createWritable(){return{async write(){},async close(){}};}
    });
  });
  await page.locator('#ep133-backup-project').click();
  await expectSaveOutcome(page,'RESULT',{timeout:20000});
  await expect(page.locator('#ep133-backup-detail')).toContainText('FILE WRITTEN');
  expect(await page.evaluate(()=>window.__saveAttempts)).toBe(1);
});


test('CANCEL BACKUP drains the current project FILE_GET, skips subsequent projects and never saves partial output',async({page})=>{
  await openBackup(page,{selectProject02:true});
  await page.evaluate(()=>{
    window.__fakeEp.holdNextGet(3001);
    window.__cancelTestSaved=0;
    window.showSaveFilePicker=async()=>{
      window.__cancelTestSaved++;
      return{async createWritable(){return{async write(){},async close(){}};}};
    };
  });
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await expect(page.locator('#ep133-backup-cancel')).toBeHidden();
  await page.locator('#ep133-backup-device').click();
  await expect.poll(()=>page.evaluate(()=>window.__fakeEp.hasHeldGet),{timeout:15000}).toBe(true);
  await expect(page.locator('#ep133-backup-phase')).toHaveText('READING PROJECTS');
  await expect(page.locator('#ep133-backup-current')).toHaveText('P01.tar');
  const cancel=page.locator('#ep133-backup-cancel');
  await expect(cancel).toBeEnabled();
  await cancel.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#ep133-backup-phase')).toHaveText('CANCELLING');
  await expect(cancel).toBeDisabled();
  await expect(page.locator('#ep133-backup-close')).toBeDisabled();
  await expect(page.locator('#ep133-backup-detail')).toContainText('FINISHING CURRENT DEVICE REQUEST');
  await page.keyboard.press('Escape');
  await expect(page.locator('#ep133-backup-dialog')).toBeVisible();
  await page.evaluate(()=>window.__fakeEp.releaseHeldGet());
  await expect(page.locator('#ep133-backup-phase')).toHaveText('CANCELLED',{timeout:15000});
  await expect(page.locator('#ep133-backup-operation')).toHaveAttribute('data-state','cancelled');
  await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 0/2 · SAMPLES 0/0');
  await expect(page.locator('#ep133-backup-detail')).toContainText('NO PARTIAL ARCHIVE');
  await expect(cancel).toBeHidden();
  await expect(page.locator('#ep133-backup-close')).toBeEnabled();
  const result=await page.evaluate(index=>({
    requests:window.__fakeEp.requestLog.slice(index),
    saved:window.__cancelTestSaved
  }),before);
  expect(result.saved).toBe(0);
  const projectGetInits=result.requests.filter(r=>r.command===5&&r.sub===3&&r.type===0)
    .map(r=>(r.raw[2]<<8)|r.raw[3]);
  expect(projectGetInits).toEqual([3001]);
  expect(result.requests.filter(r=>r.command===5&&
    ([2,6,12].includes(r.sub)||(r.sub===7&&r.type===1)))).toEqual([]);
  await page.locator('#ep133-backup-device').click();
  await expectSaveOutcome(page,'RESULT',{timeout:20000});
  await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 2/2 · SAMPLES 2/2');
  expect(await page.evaluate(()=>window.__cancelTestSaved)).toBe(1);
});

test('cancelling during sample FILE_GET on a 9-project / 331-sample backup stops the rest without output',async({page})=>{
  test.setTimeout(120000);
  await openBackup(page,{projects:9,samples:331});
  await page.evaluate(()=>{
    window.__fakeEp.holdNextGet(1);
    window.__cancelSampleSaved=0;
    window.showSaveFilePicker=async()=>{window.__cancelSampleSaved++;return{
      async createWritable(){return{async write(){},async close(){}};}
    };};
  });
  const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-backup-device').click();
  await expect.poll(()=>page.evaluate(()=>window.__fakeEp.hasHeldGet),{timeout:90000}).toBe(true);
  await expect(page.locator('#ep133-backup-phase')).toHaveText('READING SAMPLES');
  await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 9/9 · SAMPLES 0/331');
  await expect(page.locator('#ep133-backup-current')).toContainText('001');
  await page.locator('#ep133-backup-cancel').click();
  await expect(page.locator('#ep133-backup-phase')).toHaveText('CANCELLING');
  await page.evaluate(()=>window.__fakeEp.releaseHeldGet());
  await expect(page.locator('#ep133-backup-phase')).toHaveText('CANCELLED',{timeout:15000});
  await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 9/9 · SAMPLES 0/331');
  const result=await page.evaluate(index=>({
    requests:window.__fakeEp.requestLog.slice(index),
    saved:window.__cancelSampleSaved
  }),start);
  expect(result.saved).toBe(0);
  const soundGets=result.requests.filter(r=>r.command===5&&r.sub===3&&r.type===0)
    .map(r=>(r.raw[2]<<8)|r.raw[3]).filter(id=>id>=1&&id<=999);
  expect(soundGets).toEqual([1]);
});

test('picker cancellation is not reported as a completed backup',async({page})=>{
  await openBackup(page);
  await page.evaluate(()=>{
    window.showSaveFilePicker=async()=>{throw Object.assign(new Error('User cancelled'),{name:'AbortError'});};
  });
  await page.locator('#ep133-backup-project').click();
  await expectSaveOutcome(page,'RESULT',{timeout:20000});
  await expect(page.locator('#ep133-backup-operation')).toHaveAttribute('data-state','cancelled');
  await expect(page.locator('#ep133-backup-detail')).toContainText('CANCELLED BY USER');
});

const zipMembers=buffer=>{
  const files=new Map(),v=new DataView(buffer.buffer,buffer.byteOffset,buffer.byteLength);
  let p=0;
  while(p+30<=buffer.length&&v.getUint32(p,true)===0x04034b50){
    const method=v.getUint16(p+8,true),compressed=v.getUint32(p+18,true),
      length=v.getUint16(p+26,true),extra=v.getUint16(p+28,true);
    const name=new TextDecoder().decode(buffer.slice(p+30,p+30+length));
    const start=p+30+length+extra,data=buffer.slice(start,start+compressed);
    files.set(name,{method,data:method===8?inflateRawSync(data):data});
    p=start+compressed;
  }
  return files;
};

test('oversized legacy TAR is rejected before reading file contents or contacting FILE',async({page})=>{
  await page.addInitScript(()=>{
    const size=Object.getOwnPropertyDescriptor(Blob.prototype,'size').get;
    const read=Blob.prototype.arrayBuffer;
    window.oversizedTarReads=0;
    Object.defineProperty(File.prototype,'size',{configurable:true,get(){
      return this.name==='oversized-P02.tar'?129*1024*1024:size.call(this);
    }});
    Object.defineProperty(File.prototype,'arrayBuffer',{configurable:true,value(){
      if(this.name==='oversized-P02.tar')window.oversizedTarReads++;
      return read.call(this);
    }});
  });
  await openBackup(page,{selectProject02:true});
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-restore-file').setInputFiles({name:'oversized-P02.tar',mimeType:'application/x-tar',buffer:Buffer.alloc(2048)});
  await expect(page.locator('#ep133-backup-phase')).toHaveText('FAILED');
  await expect(page.locator('#ep133-backup-detail')).toContainText('Project TAR has an invalid size');
  await expect(page.locator('#ep133-restore-run')).toBeDisabled();
  expect(await page.evaluate(({start,fileCommand})=>({reads:window.oversizedTarReads,
    requests:window.__fakeEp.requestLog.slice(start).filter(item=>item.command===fileCommand)}),
    {start:before,fileCommand:TE_SYSEX_FILE})).toEqual({reads:0,requests:[]});
});

test('plain project TAR remains downloadable when the unrelated sounds listing fails',async({page})=>{
  await openBackup(page,{selectProject02:true});
  const expected=await page.evaluate(()=>{
    const ep=window.__fakeEp;
    ep.rejectListPage(0);
    window.showSaveFilePicker=async({suggestedName})=>({async createWritable(){return{
      async write(blob){window.__plainTar={name:suggestedName,bytes:blob.size};},async close(){}
    };}});
    return ep.projectSnapshot().find(project=>project.id===3002).size;
  });
  await page.locator('#ep133-backup-project').click();
  await expectSaveOutcome(page,'RESULT');
  await expect(page.locator('#ep133-backup-detail')).toContainText('FILE WRITTEN');
  expect(await page.evaluate(()=>window.__plainTar)).toEqual({name:'P02.tar',bytes:expected});
});

test('an ordinary project TAR backup remains eligible for restore without a write during selection',async({page})=>{
  await openBackup(page,{selectProject02:true});
  await page.evaluate(()=>{
    window.showSaveFilePicker=async()=>({async createWritable(){return{
      async write(blob){window.savedProjectTar=[...new Uint8Array(await blob.arrayBuffer())];},async close(){}
    };}});
  });
  await page.locator('#ep133-backup-project').click();
  await expect(page.locator('#ep133-backup-detail')).toContainText('FILE WRITTEN');
  const buffer=Buffer.from(await page.evaluate(()=>window.savedProjectTar));
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-restore-file').setInputFiles({name:'P02.tar',mimeType:'application/x-tar',buffer});
  await expect(page.locator('#ep133-backup-detail')).toContainText('RESTORE PLAN READY');
  await expect(page.locator('#ep133-restore-summary')).toContainText('ALL AVAILABLE');
  await expect(page.locator('#ep133-restore-run')).toBeEnabled();
  const requests=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start),before);
  expect(requests.filter(item=>item.command===TE_SYSEX_FILE&&
    ([2,6,12].includes(item.sub)||(item.sub===7&&item.type===1)))).toEqual([]);
});

test('truncated legacy ZIP fails before remote Restore preflight or authorization',async({page})=>{
  await openBackup(page,{selectProject02:true});
  const {blob}=await createEpBackupBundle({scope:'project',projects:[{project:'02',data:Uint8Array.of(1)}]});
  const truncated=Buffer.from(await blob.arrayBuffer()).subarray(0,-1);
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-restore-file').setInputFiles({name:'truncated.zip',mimeType:'application/zip',buffer:truncated});
  await expect(page.locator('#ep133-backup-phase')).toHaveText('FAILED');
  await expect(page.locator('#ep133-backup-detail')).toContainText(/ZIP: .*end-of-central-directory/);
  await expect(page.locator('#ep133-restore-run')).toBeDisabled();
  const requests=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start),before);
  expect(requests.filter(item=>item.command===TE_SYSEX_FILE)).toEqual([]);
  await page.locator('#ep133-backup-close').click();
  await page.locator('#ep133-project-recovery').click();
  await expect(page.locator('#ep133-recovery-list')).toBeVisible();
  await expect(page.locator('#ep133-backup-operation'),'UX-07 Restore error must not appear in Recovery').toBeHidden();
  await expect(page.locator('#ep133-recovery-restore')).toBeDisabled();
});

test('selecting a project with inconsistent ZIP dependencies disables the previous Restore plan',async({page})=>{
  await openBackup(page,{selectProject02:true});
  const {blob}=await createEpBackupBundle({scope:'project+samples',projects:[
    {project:'02',data:new Uint8Array(1024),dependencies:{referencedSampleSlots:[]}},
    {project:'03',data:new Uint8Array(1024),dependencies:{referencedSampleSlots:[8]}}
  ],samples:[{slot:8,data:Uint8Array.of(1,2)}]});
  await page.locator('#ep133-restore-file').setInputFiles({
    name:'backup.zip',mimeType:'application/zip',buffer:Buffer.from(await blob.arrayBuffer())
  });
  await expect(page.locator('#ep133-restore-run')).toBeEnabled();
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-restore-project-select').selectOption('03');
  await expect(page.locator('#ep133-backup-phase')).toHaveText('FAILED');
  await expect(page.locator('#ep133-backup-detail')).toContainText('manifest does not match the project TAR');
  await expect(page.locator('#ep133-restore-run')).toBeDisabled();
  const requests=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start),before);
  expect(requests.filter(item=>item.command===TE_SYSEX_FILE)).toEqual([]);
  await page.locator('#ep133-restore-project-select').selectOption('02');
  await expect(page.locator('#ep133-restore-run')).toBeEnabled();
});

test('official project PPAK exports deflated WAV/TAR without changing legacy backup or FILE state',async({page})=>{
  await openBackup(page,{selectProject02:true});
  await page.evaluate(()=>{
    window.__officialSaves=[];
    window.showSaveFilePicker=async ({suggestedName})=>({
      async createWritable(){return{
        async write(blob){
          window.__officialSaves.push({name:suggestedName,bytes:[...new Uint8Array(await blob.arrayBuffer())]});
        },async close(){}
      };}
    });
  });
  const begin=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-backup-official-project').click();
  await expectSaveOutcome(page,'RESULT',{timeout:25000});
  await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 1/1 · SAMPLES 2/2');
  const info=await page.evaluate(start=>({
    save:window.__officialSaves[0],
    mutations:window.__fakeEp.requestLog.slice(start).filter(r=>
      r.command===5&&([2,6,12].includes(r.sub)||(r.sub===7&&r.type===1)))
  }),begin);
  expect(info.save.name).toMatch(/\.ppak$/);
  expect(info.mutations).toEqual([]);
  const files=zipMembers(Buffer.from(info.save.bytes));
  expect([...files.keys()]).toEqual([
    '/projects/P02.tar','/sounds/007 kick808.wav','/sounds/008 snare.wav','/meta.json'
  ]);
  for(const item of files.values())expect(item.method).toBe(8);
  const meta=JSON.parse(new TextDecoder().decode(files.get('/meta.json').data));
  expect(meta.pak_type).toBe('project');
  expect(meta.device_version).toBe('2.5.1');
  expect(Object.hasOwn(meta,'serial')).toBe(false);
  const wav=files.get('/sounds/007 kick808.wav').data;
  expect(new TextDecoder().decode(wav.subarray(0,4))).toBe('RIFF');
  expect(Buffer.from(wav).includes(Buffer.from('TNGE'))).toBe(true);
  const dataPos=wav.findIndex((_,i)=>i>=12&&
    wav[i]===100&&wav[i+1]===97&&wav[i+2]===116&&wav[i+3]===97);
  expect(dataPos).toBeGreaterThan(0);
  const pcmSize=new DataView(wav.buffer,wav.byteOffset,wav.byteLength).getUint32(dataPos+4,true);
  expect(pcmSize).toBe(128);
});

test('official whole-device PAK has project TARs and WAV with no samples rewritten',async({page})=>{
  await openBackup(page);
  await page.evaluate(()=>{
    window.__officialSaves=[];
    window.showSaveFilePicker=async ({suggestedName})=>({
      async createWritable(){return{
        async write(blob){window.__officialSaves.push({
          name:suggestedName,bytes:[...new Uint8Array(await blob.arrayBuffer())]
        });},async close(){}
      };}
    });
  });
  await page.locator('#ep133-backup-official-device').click();
  await expectSaveOutcome(page,'RESULT',{timeout:30000});
  const save=await page.evaluate(()=>window.__officialSaves[0]);
  expect(save.name).toMatch(/\.pak$/);
  const files=zipMembers(Buffer.from(save.bytes));
  expect(files.has('/projects/P01.tar')).toBe(true);
  expect(files.has('/projects/P02.tar')).toBe(true);
  expect(files.has('/sounds/007 kick808.wav')).toBe(true);
  expect(files.has('/meta.json')).toBe(true);
  expect(JSON.parse(new TextDecoder().decode(files.get('/meta.json').data)).pak_type).toBe('user');
});

test('read-only official PAK inspection lists sample slots and pad references with zero FILE writes',async({page})=>{
  await openBackup(page,{selectProject02:true});
  await page.evaluate(()=>{
    window.__pakPreviewSource=[];
    window.showSaveFilePicker=async()=>({
      async createWritable(){return{
        async write(blob){window.__pakPreviewSource=[...new Uint8Array(await blob.arrayBuffer())];},
        async close(){}
      }; }
    });
  });
  await page.locator('#ep133-backup-official-project').click();
  await expectSaveOutcome(page,'RESULT',{timeout:25000});
  const raw=await page.evaluate(()=>window.__pakPreviewSource);
  expect(raw.length).toBeGreaterThan(500);
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-pak-preview-file').setInputFiles({
    name:'inspection.ppak',mimeType:'application/zip',buffer:Buffer.from(raw)
  });
  const summary=page.locator('#ep133-pak-preview-summary');
  await expect(summary).toContainText('PROJECTS',{timeout:20000});
  await expect(summary).toContainText('P02');
  await expect(summary).toContainText('007 ·');
  await expect(summary).toContainText('008 ·');
  await expect(summary).toContainText('CANDIDATE EMPTY SLOTS (UI)');
  await expect(summary).toContainText('UNKNOWN SLOT STATES');
  await expect(summary).toContainText('PROJECT TARGET UNVERIFIED');
  await expect(summary).toContainText('protected status and write rights');
  await expect(summary).toContainText('UNVERIFIED');
  await expect(summary).toContainText('FREE SPACE, PROTECTED SLOTS AND FILE WRITE RIGHTS ARE UNVERIFIED');
  await expect(summary).toContainText('OFFLINE RESTORE STAGING · INTEGRITY VERIFIED, RESTORE BLOCKED');
  await expect(summary).toContainText('PCM/TAR RECHECK');
  await expect(summary).toContainText('2 SAMPLES · 1 PROJECTS');
  await expect(summary).toContainText('CAN RESTORE: NO · WRITE AUTHORIZED: NO · DEVICE READBACK REQUIRED');
  await expect(summary).toContainText('STAGING BLOCKER:');
  await expect(summary).toContainText('READ-ONLY PREVIEW');
  await expect(summary).toContainText('RESTORE FROM .PAK/.PPAK IS DISABLED');
  await expect(page.locator('#ep133-restore-run')).toBeDisabled();
  const writes=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start)
    .filter(r=>r.command===5&&([2,6,12].includes(r.sub)||
      (r.sub===7&&r.type===1))),before);
  expect(writes).toEqual([]);
});

test('invalid official PAK preview refuses content without enabling Restore or sending FILE writes',async({page})=>{
  await openBackup(page);
  const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-pak-preview-file').setInputFiles({
    name:'invalid.pak',mimeType:'application/zip',buffer:Buffer.from([80,75,3,4,0])
  });
  const summary=page.locator('#ep133-pak-preview-summary');
  await expect(summary).toContainText('PREVIEW REJECTED',{timeout:20000});
  await expect(summary).toContainText('NO DEVICE WRITE PERFORMED');
  await expect(page.locator('#ep133-restore-run')).toBeDisabled();
  const writes=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start)
    .filter(r=>r.command===5&&([2,6,12].includes(r.sub)||
      (r.sub===7&&r.type===1))),start);
  expect(writes).toEqual([]);
});


test('unverified project dependencies cannot create a misleading PROJECT + SAMPLES ZIP',async({page})=>{
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await openBackup(page,{osVersion:'2.6.1'});
  await page.evaluate(()=>{
    window.backupSaves=[];
    window.showSaveFilePicker=async({suggestedName})=>{
      const file={name:suggestedName,bytes:[]};window.backupSaves.push(file);
      return{async createWritable(){return{async write(blob){file.bytes=[...new Uint8Array(await blob.arrayBuffer())];},async close(){}};}};
    };
  });
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-backup-project-samples').click();
  const phase=page.locator('#ep133-backup-phase');
  await expect(phase).toHaveText(/^(FAILED|RESULT)$/);
  const saved=await page.evaluate(()=>window.backupSaves.map(file=>file.name));
  expect(saved).toEqual([]);
  await expect(phase).toHaveText('FAILED');
  await expect(page.locator('#ep133-backup-detail')).toContainText(/dependencies are not verified.*PROJECT.*WHOLE DEVICE/i);
  const fileReads=await page.evaluate(({before,command,get,init})=>window.__fakeEp.requestLog.slice(before).filter(r=>r.command===command&&r.sub===get&&r.type===init),{before,command:TE_SYSEX_FILE,get:TE_SYSEX_FILE_GET,init:TE_SYSEX_FILE_GET_TYPE_INIT});
  expect(fileReads).toEqual([]);
  await page.locator('#ep133-backup-device').click();
  await expectSaveOutcome(page,'RESULT');
  await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 2/2 · SAMPLES 2/2');
  const [whole]=await page.evaluate(()=>window.backupSaves.slice());
  expect(whole?.name).toMatch(/^SpeedUpperCut_device_.*\.zip$/);
  const files=zipMembers(Buffer.from(whole.bytes));
  expect(files.has('samples/007.bin')).toBe(true);
  expect(files.has('samples/008.bin')).toBe(true);
});


test('unsupported official PAK stops before reading the whole device',async({page})=>{
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await openBackup(page,{osVersion:'2.6.1'});
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-backup-official-device').click();
  await expect(page.locator('#ep133-backup-phase')).toHaveText('FAILED');
  await expect(page.locator('#ep133-backup-detail')).toContainText('Official PAK export is verified only');
  const fileReads=await page.evaluate(({before,command,get,init})=>window.__fakeEp.requestLog.slice(before).filter(r=>r.command===command&&r.sub===get&&r.type===init),{before,command:TE_SYSEX_FILE,get:TE_SYSEX_FILE_GET,init:TE_SYSEX_FILE_GET_TYPE_INIT});
  expect(fileReads).toEqual([]);
});

for(const [format,button] of [['ZIP','#ep133-backup-device'],['PAK','#ep133-backup-official-device']]){
  test(format+' backup cancellation skips later archive members after the current Blob read',async({page})=>{
    await openBackup(page);
    await page.evaluate(()=>{
      window.__packReads=0;
      window.__packSaveCalls=0;
      window.showSaveFilePicker=async()=>{
        window.__packSaveCalls++;
        return{async createWritable(){return{async write(){},async close(){}};}};
      };
      const read=Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer=function(){
        if(!new Error().stack.includes('at createZip '))return read.call(this);
        if(++window.__packReads!==1)return read.call(this);
        return new Promise(resolve=>{
          window.__releasePackRead=()=>resolve(read.call(this));
        });
      };
    });
    const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
    await page.locator(button).click();
    await page.waitForFunction(()=>typeof window.__releasePackRead==='function');
    await expect(page.locator('#ep133-backup-phase')).toHaveText('BUILDING ARCHIVE');
    await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 2/2 · SAMPLES 2/2');
    await page.locator('#ep133-backup-cancel').click();
    await expect(page.locator('#ep133-backup-phase')).toHaveText('CANCELLING');
    await page.evaluate(()=>window.__releasePackRead());
    await expect(page.locator('#ep133-backup-phase')).toHaveText('CANCELLED');
    await expect(page.locator('#ep133-backup-operation')).toHaveAttribute('data-state','cancelled');
    await expect(page.locator('#ep133-backup-detail')).toContainText('NO PARTIAL ARCHIVE');
    await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 2/2 · SAMPLES 2/2');
    await expect(page.locator('#ep133-backup-close')).toBeEnabled();
    const outcome=await page.evaluate(index=>({
      reads:window.__packReads,
      saves:window.__packSaveCalls,
      mutations:window.__fakeEp.requestLog.slice(index).filter(r=>r.command===5&&
        ([2,6,12].includes(r.sub)||(r.sub===7&&r.type===1)))
    }),start);
    expect(outcome).toEqual({reads:1,saves:0,mutations:[]});
  });
}
const prepareWithExpiredGesture=async page=>{
  await page.evaluate(()=>{
    const proof=window.__saveGestureProof={pickerCalls:0};
    window.__backupTerminalPhase=new Promise(resolve=>{
      const phase=document.querySelector('#ep133-backup-phase');
      const publish=()=>{
        const current=phase.textContent;
        if(!['FAILED','READY TO SAVE','RESULT'].includes(current))return;
        observer.disconnect();resolve(current);
      };
      const observer=new MutationObserver(publish);
      observer.observe(phase,{childList:true,characterData:true,subtree:true});
    });
    const read=Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer=function(){
      if(proof.held||!new Error().stack.includes('at createZip '))return read.call(this);
      proof.held=true;
      return new Promise(resolve=>{
        const wait=()=>{
          if(navigator.userActivation.isActive){setTimeout(wait,25);return;}
          proof.expired=true;
          resolve(read.call(this));
        };
        wait();
      });
    };
    window.showSaveFilePicker=async({suggestedName})=>{
      proof.pickerCalls++;
      if(!navigator.userActivation.isActive)
        throw new DOMException('File picker requires a user gesture','SecurityError');
      proof.suggestedName=suggestedName;
      return{async createWritable(){return{
        async write(blob){proof.bytes=[...new Uint8Array(await read.call(blob))];},
        async close(){proof.closed=true;}
      };}};
    };
  });
  await page.locator('#ep133-backup-device').click();
  // Wait in the page; repeated Playwright evaluation can refresh Chrome activation.
  const phase=await page.evaluate(()=>window.__backupTerminalPhase);
  expect(phase).toBe('READY TO SAVE');
};

test('an expired backup gesture leaves a prepared archive for an explicit Save click',async({page})=>{
  test.setTimeout(65000);
  await openBackup(page);
  let downloads=0;
  page.on('download',()=>downloads++);
  await prepareWithExpiredGesture(page);
  await expect(page.locator('#ep133-backup-counts')).toHaveText('PROJECTS 2/2 · SAMPLES 2/2');
  expect(await page.evaluate(()=>window.__saveGestureProof)).toEqual({pickerCalls:0,held:true,expired:true});
  const requestsAtPrepared=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.getByRole('button',{name:'Save prepared backup',exact:true}).click();
  await expect(page.locator('#ep133-backup-phase')).toHaveText('RESULT');
  const result=await page.evaluate(()=>({proof:window.__saveGestureProof,requests:window.__fakeEp.requestLog.length}));
  expect(result.proof).toMatchObject({pickerCalls:1,closed:true});
  expect(result.proof.suggestedName).toMatch(/\.zip$/);
  expect([...zipMembers(Buffer.from(result.proof.bytes)).keys()]).toEqual([
    'manifest.json','projects/P01.tar','projects/P02.tar',
    'samples/007.bin','samples/007.json','samples/008.bin','samples/008.json'
  ]);
  expect(result.requests).toBe(requestsAtPrepared);
  expect(downloads).toBe(0);
});


test('cancelled and failed writes keep the same prepared archive available without rereading the EP',async({page})=>{
  test.setTimeout(65000);
  await openBackup(page);
  let downloads=0;
  page.on('download',()=>downloads++);
  await prepareWithExpiredGesture(page);
  const before=await page.evaluate(()=>{
    const accepted=window.showSaveFilePicker;
    const attempt=window.__backupRetryEvidence={calls:0,names:[],failedBytes:[]};
    window.showSaveFilePicker=async options=>{
      attempt.calls++;
      attempt.names.push(options.suggestedName);
      if(attempt.calls===1)
        throw new DOMException('Cancelled the file chooser','AbortError');
      if(attempt.calls===2)return{async createWritable(){return{
        async write(blob){attempt.failedBytes=[...new Uint8Array(await blob.arrayBuffer())];},
        async close(){throw new DOMException('Disk is unavailable','NotAllowedError');}
      };}};
      return accepted(options);
    };
    return window.__fakeEp.requestLog.length;
  });
  const save=page.getByRole('button',{name:'Save prepared backup',exact:true});
  const discard=page.getByRole('button',{name:'Discard prepared backup',exact:true});
  const detail=page.locator('#ep133-backup-detail');
  await save.click();
  await expect(detail).toContainText('CANCELLED BY USER · NO FILE SAVED');
  await expect(save).toBeVisible();
  await expect(save).toBeEnabled();
  await expect(discard).toBeVisible();
  await save.click();
  await expect(detail).toContainText('Disk is unavailable');
  await expect(save).toBeVisible();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(detail).toContainText('FILE WRITTEN · FILE HANDLE CLOSED');
  await expect(save).toBeHidden();
  await expect(discard).toBeHidden();
  const result=await page.evaluate(()=>({
    retry:window.__backupRetryEvidence,proof:window.__saveGestureProof,
    requests:window.__fakeEp.requestLog.length
  }));
  expect(result.retry.calls).toBe(3);
  expect(result.retry.names).toEqual(Array(3).fill(result.proof.suggestedName));
  expect(result.retry.failedBytes).toEqual(result.proof.bytes);
  expect(zipMembers(Buffer.from(result.proof.bytes)).has('manifest.json')).toBe(true);
  expect(result.requests).toBe(before);
  expect(downloads).toBe(0);
});

test('a prepared archive retry cannot survive E.P. disconnect during the save picker',async({page})=>{
  test.setTimeout(65000);
  await openBackup(page);
  await prepareWithExpiredGesture(page);
  await page.evaluate(()=>{
    window.showSaveFilePicker=()=>new Promise((_,reject)=>{
      window.__rejectBackupPicker=()=>reject(new DOMException('Cancelled the file chooser','AbortError'));
    });
  });
  const save=page.getByRole('button',{name:'Save prepared backup',exact:true});
  const discard=page.getByRole('button',{name:'Discard prepared backup',exact:true});
  await save.click();
  await expect.poll(()=>page.evaluate(()=>typeof window.__rejectBackupPicker)).toBe('function');
  await expect(save).toBeDisabled();
  await expect(discard).toBeDisabled();
  await page.evaluate(()=>window.__fakeEp.disconnect());
  await expect(page.locator('#ep133-status')).toHaveText('DEVICE DISCONNECTED');
  await page.evaluate(()=>window.__rejectBackupPicker());
  await expect(page.locator('#ep133-backup-detail')).toContainText('CANCELLED BY USER · NO FILE SAVED');
  await expect(save).toBeHidden();
  await expect(discard).toBeHidden();
});

test('prepared backup discard, close, a new backup and disconnect never expose an old Save action',async({page})=>{
  test.setTimeout(120000);
  await openBackup(page);
  const save=page.getByRole('button',{name:'Save prepared backup',exact:true});
  const phase=page.locator('#ep133-backup-phase');
  await prepareWithExpiredGesture(page);
  await page.getByRole('button',{name:'Discard prepared backup',exact:true}).click();
  await expect(phase).toHaveText('DISCARDED');
  await expect(save).toBeHidden();
  expect(await page.evaluate(()=>window.__saveGestureProof.pickerCalls)).toBe(0);

  await prepareWithExpiredGesture(page);
  await page.locator('#ep133-backup-close').click();
  await page.locator('#ep133-project-backup').click();
  await expect(save).toBeHidden();

  await prepareWithExpiredGesture(page);
  await page.locator('#ep133-backup-project').click();
  await expectSaveOutcome(page,'RESULT');
  expect(await page.evaluate(()=>window.__saveGestureProof.suggestedName)).toMatch(/^P\d\d\.tar$/);
  await expect(save).toBeHidden();

  await prepareWithExpiredGesture(page);
  await page.evaluate(()=>window.__fakeEp.disconnect());
  await expect(page.locator('#ep133-backup-dialog')).toBeHidden();
  await page.evaluate(()=>window.__fakeEp.reconnect());
  await expect(page.locator('#ep133-status')).toContainText('SYNCED ·');
  await page.locator('#ep133-view-projects').click();
  await page.locator('#ep133-project-backup').click();
  await expect(save).toBeHidden();
  expect(await page.evaluate(()=>window.__saveGestureProof.pickerCalls)).toBe(0);
});

for(const failure of ['AbortError','NotAllowedError']){
  test('initial active project TAR picker '+failure+' can retry without rereading',async({page})=>{
    await page.route('https://cdnjs.cloudflare.com/ajax/libs/font-awesome/**',route=>route.abort());
    await openBackup(page,{selectProject02:true});
    const getReads=()=>page.evaluate(({cmd,sub,init})=>window.__fakeEp.requestLog.filter(
      r=>r.command===cmd&&r.sub===sub&&r.type===init
    ).length,{cmd:TE_SYSEX_FILE,sub:TE_SYSEX_FILE_GET,init:TE_SYSEX_FILE_GET_TYPE_INIT});
    await page.evaluate(failure=>{
      window.__initialPickerCalls=[];
      window.showSaveFilePicker=async({suggestedName})=>{
        const calls=window.__initialPickerCalls;
        const active=navigator.userActivation.isActive;
        calls.push({suggestedName,active});
        if(!active)throw new DOMException('A fresh gesture is required','SecurityError');
        if(calls.length===1)throw new DOMException('First picker refused',failure);
        return{async createWritable(){return{async write(){},async close(){}};}};
      };
    },failure);
    const project=page.locator('#ep133-backup-project');
    const retry=page.getByRole('button',{name:'Save prepared backup',exact:true});
    const detail=page.locator('#ep133-backup-detail');
    const before=await getReads();
    await project.click();
    await expect(detail).toContainText(failure==='AbortError'?'CANCELLED BY USER':'First picker refused');
    expect(await page.evaluate(()=>window.__initialPickerCalls)).toEqual([{suggestedName:'P02.tar',active:true}]);
    const initialReads=await getReads();
    expect(initialReads).toBeGreaterThan(before);
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(detail).toContainText('FILE WRITTEN');
    expect(await page.evaluate(()=>window.__initialPickerCalls)).toEqual(Array(2).fill({suggestedName:'P02.tar',active:true}));
    expect(await getReads(),'retrying the same local archive must not issue additional FILE_GET').toBe(initialReads);
  });
}

for(const [scenario,hold,change] of [
  ['new library slot after listing',3001,'add'],
  ['slot replaced between PCM and metadata reads',7,'replace']
])test('whole-device snapshot refuses '+scenario,async({page})=>{
  await openBackup(page,{selectProject02:true});
  await page.evaluate(id=>{
    window.__fakeEp.holdNextGet(id);
    window.__saved=0;
    window.showSaveFilePicker=async()=>({async createWritable(){return {async write(){window.__saved++},async close(){}}}});
  },hold);
  await page.locator('#ep133-backup-device').click();
  await expect.poll(()=>page.evaluate(()=>window.__fakeEp.hasHeldGet)).toBe(true);
  await page.evaluate(action=>{
    if(action==='replace'){
      window.__fakeEp.removeSample(7);
      window.__fakeEp.seedSample(7);
    }else window.__fakeEp.seedSample(701);
  },change);
  await page.evaluate(()=>window.__fakeEp.releaseHeldGet());
  const phase=page.locator('#ep133-backup-phase');
  await expect(phase).toHaveText(/^(FAILED|RESULT|READY TO SAVE)$/,{timeout:30000});
  expect(await phase.textContent()).toBe('FAILED');
  await expect(page.locator('#ep133-backup-detail')).toContainText('No archive was saved.');
  expect(await page.evaluate(()=>window.__saved)).toBe(0);
  await page.locator('#ep133-backup-device').click();
  await expectSaveOutcome(page,'RESULT');
  expect(await page.evaluate(()=>window.__saved)).toBe(1);
});

test('project TAR remains available when only the unrelated sounds library changes',async({page})=>{
  await openBackup(page,{selectProject02:true});
  await page.evaluate(()=>{
    window.__fakeEp.holdNextGet(3002);
    window.__savedTar=null;
    window.showSaveFilePicker=async({suggestedName})=>({async createWritable(){
      return {async write(blob){window.__savedTar={name:suggestedName,size:blob.size}},async close(){}};
    }});
  });
  await page.locator('#ep133-backup-project').click();
  await expect.poll(()=>page.evaluate(()=>window.__fakeEp.hasHeldGet)).toBe(true);
  await page.evaluate(()=>window.__fakeEp.seedSample(701));
  await page.evaluate(()=>window.__fakeEp.releaseHeldGet());
  await expectSaveOutcome(page,'RESULT');
  expect(await page.evaluate(()=>window.__savedTar.name)).toBe('P02.tar');
});
