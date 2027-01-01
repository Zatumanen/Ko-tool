import {test,expect} from '@playwright/test';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdir,writeFile} from 'node:fs/promises';
const fakeEpScript=path.join(path.dirname(fileURLToPath(import.meta.url)),'fake-ep-browser.js');
const choice='.ep133-upload-choice-dialog';
const wave=()=>{
 const b=Buffer.alloc(44+80*2);
 b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);
 b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
 b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
 b.writeUInt32LE(46875,24);b.writeUInt32LE(46875*2,28);
 b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);
 b.write('data',36);b.writeUInt32LE(80*2,40);
 return b;
};
const open=async page=>{
 await page.addInitScript({path:fakeEpScript});
 await page.goto('/');
 await page.locator('#my-ep-icon').click();
 await expect(page.locator('#ep133-status')).toHaveText(/^SYNCED · [0-9]+ SAMPLES$/,{timeout:15000});
 await expect(page.locator('#ep133-global-progress')).toBeHidden();
 return page.evaluate(async()=>{
  const output=[...(await navigator.requestMIDIAccess({sysex:true})).outputs.values()][0];
  window.__folderTestSends=0;
  output.send=()=>{window.__folderTestSends++;throw Error('Folder ingress test forbids every outgoing MIDI command after hydration.');};
  return {count:window.__fakeEp.requestCount,samples:window.__fakeEp.snapshot(),sends:0};
 });
};
const assertNoSends=async(page,before)=>expect(await page.evaluate(()=>({
 count:window.__fakeEp.requestCount,samples:window.__fakeEp.snapshot(),sends:window.__folderTestSends
}))).toEqual(before);
const sendFolder=async(page,{hold=false,names=['nested.wav'],holdPreflight=false,placeholder=false,slot=9}={})=>{
 await page.locator('#ep133-sample-list [data-slot="'+slot+'"]').evaluate((row,{hold,names,holdPreflight,placeholder,bytes})=>{
  const roots=names.map(name=>({name,isDirectory:false,isFile:true,file(resolve){
   const f=new File([new Uint8Array(bytes)],name,{type:'audio/wav'});
   if(holdPreflight){Object.defineProperty(f,'arrayBuffer',{value:()=>new Promise(done=>{
    window.__releaseFolderPreflight=()=>done(Uint8Array.from(bytes).buffer);
   })});}
   queueMicrotask(()=>resolve(f));
  }}));
  const folder={name:'kit',isFile:false,isDirectory:true,createReader(){let batch=0;return{readEntries(resolve){
   const result=batch++?[]:roots;
   if(hold&&!window.__releaseFolderRead)window.__releaseFolderRead=()=>resolve(result);
   else queueMicrotask(()=>resolve(result));
  }}}};
  window.__releaseFolderRead=null;
  const dt=new DataTransfer();
  if(placeholder)dt.items.add(new File([],'kit'));
  Object.defineProperty(dt,'items',{value:[{kind:'file',webkitGetAsEntry:()=>folder}]});
  Object.defineProperty(dt,'types',{value:['Files']});
  row.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt}));
  row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));
 },{hold,names,holdPreflight,placeholder,bytes:Array.from(wave())});
};
const cancel=async page=>{
 await page.locator('[data-upload-mode="cancel"]').click();
 await expect(page.locator(choice)).toHaveCount(0);
};
test('trusted directory drag opens exact nested paths; ordinary file batch remains unchanged',async({page},testInfo)=>{
 const before=await open(page);
 const dir=testInfo.outputPath('kit'),sub=path.join(dir,'Sub'),loose=testInfo.outputPath('loose.wav');
 await mkdir(sub,{recursive:true});
 await writeFile(path.join(dir,'tone.wav'),wave());
 await writeFile(path.join(sub,'tone.wav'),wave());
 await writeFile(path.join(sub,'notes.txt'),'ignored');
 await writeFile(loose,wave());
 const client=await page.context().newCDPSession(page);
 const row=page.locator('#ep133-sample-list [data-slot="9"]');await row.scrollIntoViewIfNeeded();
 const {x,y,width,height}=await row.boundingBox();
 const drag=async files=>{const data={items:[],files,dragOperationsMask:1};
  for(const type of ['dragEnter','dragOver','drop'])await client.send('Input.dispatchDragEvent',{type,x:x+width/2,y:y+height/2,data});
 };
 await drag([dir]);
 await expect(page.locator(choice)).toBeVisible();
 await expect(page.locator('.ep133-upload-choice-preview')).toContainText('kit/Sub/tone.wav');
 await expect(page.locator('.ep133-upload-choice-preview')).toContainText('kit/tone.wav');
 await expect(page.locator(choice)).toContainText('1 non-audio file(s) ignored');
 await cancel(page);
 await drag([path.join(dir,'tone.wav'),loose]);
 await expect(page.locator('.ep133-upload-choice-preview')).toHaveText(/009 ← tone\.wav\s+010 ← loose\.wav/);
 await cancel(page);
 await assertNoSends(page,before);
});
test('single unnumbered folder file from an empty FileList requires confirmation',async({page})=>{
 const before=await open(page);
 await sendFolder(page);
 await expect(page.locator('.ep133-upload-choice-preview')).toContainText('009 ← kit/nested.wav');
 await cancel(page);
 await assertNoSends(page,before);
});
const cases=[
 ['close then reopen',async page=>page.evaluate(()=>{
  document.querySelector('#ep133-close').click();document.querySelector('#my-ep-icon').click();
 })],
 ['bank ABA',async page=>page.evaluate(()=>{
  document.querySelector('#ep133-sample-tabs [data-tab="1"]').click();
  document.querySelector('#ep133-sample-tabs [data-tab="0"]').click();
 })],
 ['search ABA',async page=>page.evaluate(()=>{
  const search=document.querySelector('#ep133-sample-search');
  search.value='kick';search.dispatchEvent(new Event('input',{bubbles:true}));
  search.value='';search.dispatchEvent(new Event('input',{bubbles:true}));
 })],
 ['ownership ABA',async page=>page.evaluate(async()=>{
  const runtime=await import('/js/ep133/deviceRuntime.js');
  runtime.dispatchDeviceRuntimeEvent({type:'OWNERSHIP_LOST'});
  runtime.dispatchDeviceRuntimeEvent({type:'OWNERSHIP_ACQUIRED'});
 })],
 ['raw FILE and bank mapping change',async page=>{
  await page.evaluate(()=>window.__fakeEp.setSampleTabs([{name:'TEST BANK',range:[1,999]}],{announce:true}));
  await expect(page.locator('#ep133-sample-tabs')).toContainText('TEST BANK');
 }],
 ['REPITCH ABA',async page=>page.evaluate(()=>{
  const checkbox=document.querySelector('#ep133-repitch-enabled');checkbox.click();checkbox.click();
 })],
 ['read-busy ABA',async page=>page.evaluate(async()=>{
  const runtime=await import('/js/ep133/deviceRuntime.js');
  const epoch=runtime.getDeviceRuntimeSnapshot().connection.epoch;
  runtime.dispatchDeviceRuntimeEvent({type:'FILE_OPERATION_STARTED',connectionEpoch:epoch,operationId:'folder-ingress-test-read',mode:'read'});
  runtime.dispatchDeviceRuntimeEvent({type:'FILE_OPERATION_FINISHED',connectionEpoch:epoch,operationId:'folder-ingress-test-read'});
 })],
 ['competing drop',async page=>page.evaluate(()=>{
  const row=document.querySelector('#ep133-sample-list [data-slot="9"]');
  const dt=new DataTransfer();dt.items.add(new File([new Uint8Array(4)],'other.wav',{type:'audio/wav'}));
  row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));
 })],
 ['competing paste',async page=>page.evaluate(()=>{
  const dt=new DataTransfer();dt.items.add(new File([new Uint8Array(4)],'other.wav',{type:'audio/wav'}));
  window.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));
 })],
 ['internal drag',async page=>page.evaluate(()=>{
  const dt=new DataTransfer();
  document.querySelector('#ep133-sample-list [data-slot="7"]').dispatchEvent(new DragEvent('dragstart',{dataTransfer:dt,bubbles:true,cancelable:true}));
 })]
];
for(const [label,cancelGesture] of cases){
 test('held folder callback stays cancelled after '+label,async({page})=>{
  const before=await open(page);
  await sendFolder(page,{hold:true,placeholder:true});
  await expect.poll(()=>page.evaluate(()=>typeof window.__releaseFolderRead)).toBe('function');
  await cancelGesture(page);
  await page.evaluate(()=>window.__releaseFolderRead());
  // Release callback and allow old async continuations to unwind before
  // deliberately re-dropping. The obsolete gesture must not open a preview.
  await page.evaluate(()=>new Promise(r=>setTimeout(r,0)));
  await expect(page.locator(choice)).toHaveCount(0);
  await sendFolder(page);
  await expect(page.locator('.ep133-upload-choice-preview')).toContainText('009 ← kit/nested.wav');
  await cancel(page);
  await assertNoSends(page,before);
 });
}
test('visible folder modal closes on invalidation, old approval is inert',async({page})=>{
 const before=await open(page);
 await sendFolder(page);
 await expect(page.locator(choice)).toBeVisible();
 await page.evaluate(()=>{
  window.__oldFolderConfirm=document.querySelector('[data-upload-mode="sequential"]');
  const box=document.querySelector('#ep133-repitch-enabled');box.click();box.click();
  window.__oldFolderConfirm.click();
 });
 await expect(page.locator(choice)).toHaveCount(0);
 await assertNoSends(page,before);
});
test('ordinary admission modal cannot be overtaken by a folder',async({page})=>{
 const before=await open(page);
 await page.locator('#ep133-sample-list [data-slot="9"]').evaluate((row,bytes)=>{
  const dt=new DataTransfer();for(const n of ['one.wav','two.wav'])dt.items.add(new File([new Uint8Array(bytes)],n,{type:'audio/wav'}));
  row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));
 },Array.from(wave()));
 await expect(page.locator(choice)).toBeVisible();
 await sendFolder(page,{hold:true});
 expect(await page.evaluate(()=>window.__releaseFolderRead)).toBeNull();
 await expect(page.locator(choice)).toHaveCount(1);
 await expect(page.locator('.ep133-upload-choice-preview')).toContainText('009 ← one.wav');
 // A refusal uses the ordinary error surface; never accept the older modal.
 await page.evaluate(()=>document.querySelector('[data-upload-mode="cancel"]').click());
 await expect(page.locator(choice)).toHaveCount(0);
 await assertNoSends(page,before);
});
test('folder approved mapping remains fenced while preflight reads local bytes',async({page})=>{
 const before=await open(page);
 await sendFolder(page,{holdPreflight:true});
 await expect(page.locator(choice)).toBeVisible();
 await page.locator('[data-upload-mode="sequential"]').click();
 await expect.poll(()=>page.evaluate(()=>typeof window.__releaseFolderPreflight)).toBe('function');
 await page.evaluate(()=>{
  const box=document.querySelector('#ep133-repitch-enabled');box.click();box.click();
  window.__releaseFolderPreflight();
 });
 await expect(page.locator(choice)).toHaveCount(0);
 await page.evaluate(()=>new Promise(r=>setTimeout(r,0)));
 await sendFolder(page);
 await expect(page.locator(choice)).toBeVisible();
 await cancel(page);
 await assertNoSends(page,before);
});

test('disconnect cancels held directory callback before any attempt to send',async({page})=>{
 const before=await open(page);
 await sendFolder(page,{hold:true});
 await expect.poll(()=>page.evaluate(()=>typeof window.__releaseFolderRead)).toBe('function');
 await page.evaluate(()=>window.__fakeEp.disconnect());
 await expect(page.locator('#ep133-status')).toContainText('DISCONNECTED');
 await page.evaluate(()=>window.__releaseFolderRead());
 await page.evaluate(()=>new Promise(r=>setTimeout(r,0)));
 await expect(page.locator(choice)).toHaveCount(0);
 await assertNoSends(page,before);
});

test('ambiguous prepared-result marker mixed with native folder/files is refused before either path reads',async({page})=>{
 const before=await open(page);
 await page.locator('#ep133-sample-list [data-slot="9"]').evaluate((row,bytes)=>{
  window.__mixedReads={folder:0,loose:0};
  const loose=new File([new Uint8Array(bytes)],'loose.wav',{type:'audio/wav'});
  // The old route reached ordinary single-file preflight with no folder
  // preview. Hold that local read forever so even RED cannot reach handoff.
  Object.defineProperty(loose,'arrayBuffer',{value:()=>{
   window.__mixedReads.loose++;
   return new Promise(()=>{});
  }});
  const folder={name:'kit',isFile:false,isDirectory:true,createReader(){
   window.__mixedReads.folder++;return {readEntries(resolve){resolve([]);}};
  }};
  const dt=new DataTransfer();
  dt.setData('application/x-speeduppercut-result','stale-or-foreign-id');
  Object.defineProperty(dt,'files',{value:[loose]});
  Object.defineProperty(dt,'items',{value:[
   {kind:'file',webkitGetAsEntry:()=>folder},
   {kind:'file',getAsFile:()=>loose},...dt.items
  ]});
  row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));
 },Array.from(wave()));
 await expect.poll(()=>page.evaluate(()=>({
  ...window.__mixedReads,
  refused:document.querySelector('#error-message').textContent.includes('Mixed prepared-result and native file drop')
 }))).toEqual({folder:0,loose:0,refused:true});
 await expect(page.locator(choice)).toHaveCount(0);
 await assertNoSends(page,before);
});

test('genuine string-only SpeedUpperCut result payload keeps its existing batch preview',async({page})=>{
 const before=await open(page);
 await page.locator('#ep133-sample-list [data-slot="9"]').evaluate((row,bytes)=>{
  const dt=new DataTransfer(),ids=['prepared-demo-a','prepared-demo-b'];
  const names=['one_x2.wav','two_x2.wav'];
  for(let i=0;i<ids.length;i++){
   window.__speedUpperCutFiles.set(ids[i],{file:new File([new Uint8Array(bytes)],names[i]),
    result:{blob:new Blob([new Uint8Array(bytes)],{type:'audio/wav'})},outputName:names[i]});
  }
  dt.setData('application/x-speeduppercut-result',ids[0]);
  dt.setData('application/x-speeduppercut-results',JSON.stringify(ids));
  row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));
 },Array.from(wave()));
 await expect(page.locator('.ep133-upload-choice-preview')).toHaveText(/009 ← one_x2\.wav\s+010 ← two_x2\.wav/);
 await cancel(page);
 await assertNoSends(page,before);
});
