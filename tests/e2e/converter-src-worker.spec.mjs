import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';

const workerPath='/js/audio/converter-src-worker.js';
const wasmPath='/js/audio/independent/src.wasm';

function inputWav(frames=48000){
  const b=Buffer.alloc(44+frames*2);
  b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
  b.writeUInt32LE(48000,24);b.writeUInt32LE(96000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);
  b.write('data',36);b.writeUInt32LE(frames*2,40);
  for(let i=0;i<frames;i++)b.writeInt16LE(i%203<101?10000:-10000,44+i*2);
  return b;
}

test('default conversion lazily uses one same-origin SRC worker for the batch and exports valid WAVs',async({page,context})=>{
  const workers=[],wasm=[];
  page.on('worker',worker=>workers.push(new URL(worker.url())));
  context.on('request',request=>{if(new URL(request.url()).pathname===wasmPath)wasm.push(request.url());});
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.goto('/');
  await expect(page.locator('#main-window')).toBeVisible();
  expect(workers).toEqual([]);
  expect(wasm).toEqual([]);

  const filenames=['first.wav','second.wav'];
  const input=inputWav();
  await page.locator('#audio-upload').setInputFiles(filenames.map(name=>({name,mimeType:'audio/wav',buffer:input})));
  const rows=page.locator('#results-list .result-item');
  await expect(rows).toHaveCount(2);
  await expect(page.locator('#overlay')).toBeHidden();
  await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
  const hashes=[];
  for(const stem of ['first','second']){
    const row=rows.filter({hasText:stem+'_x2.wav'});
    const [download]=await Promise.all([
      page.waitForEvent('download'),row.getByRole('button',{name:'Download',exact:true}).click()
    ]);
    expect(download.suggestedFilename()).toBe(stem+'_x2.wav');
    const wav=await readFile(await download.path());
    expect(wav.toString('ascii',0,4)).toBe('RIFF');
    expect(wav.toString('ascii',8,12)).toBe('WAVE');
    expect(wav.readUInt32LE(4)).toBe(wav.length-8);
    expect(wav.length).toBeGreaterThan(44);
    hashes.push(createHash('sha256').update(wav).digest('hex'));
  }
  // Baseline Chromium output on the unmodified exact main for this synthetic PCM.
  const reference='b8c19af8f11ad3dda21196c5922da417764be85626249b1adde32142bb3da2a9';
  expect(hashes).toEqual([reference,reference]);
  expect(workers.filter(url=>url.pathname===workerPath).map(url=>url.origin)).toEqual([new URL(page.url()).origin]);
});

test('Cancel responds while the SRC worker loads and the next batch converts',async({page,context})=>{
  let release,arrived,held=false;
  const gate=new Promise(resolve=>release=resolve);
  const requested=new Promise(resolve=>arrived=resolve);
  await context.route(url=>url.pathname===wasmPath,async route=>{
    if(!held){
      held=true;
      arrived();
      await gate;
    }
    await route.continue();
  });
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  const workers=[];
  const downloads=[];
  page.on('worker',worker=>workers.push(new URL(worker.url()).pathname));
  page.on('download',download=>downloads.push(download.suggestedFilename()));
  await page.goto('/');
  const upload=page.locator('#audio-upload');
  await upload.setInputFiles({name:'cancelled.wav',mimeType:'audio/wav',buffer:inputWav()});
  try{
    await Promise.race([
      requested,
      expect.poll(()=>held,{timeout:8000,message:'dedicated-worker WASM request reached the route'}).toBe(true)
    ]);
    await expect(page.locator('#overlay')).toBeVisible();
    await page.locator('#cancel-button').click();
    // Cancellation must finish even while the response is still withheld.
    await expect(page.locator('#overlay')).toBeHidden();
    await expect(page.locator('#status-bar')).toContainText('Processing cancelled');
  }finally{release();}
  await expect(page.locator('#overlay')).toBeHidden();
  await expect(page.locator('#status-bar')).toContainText('Processing cancelled');
  await expect(page.locator('#results-list .result-item')).toHaveCount(0);
  await expect(page.locator('#preview-window')).toHaveCount(0);
  expect(downloads).toEqual([]);

  await upload.setInputFiles({name:'retry.wav',mimeType:'audio/wav',buffer:inputWav()});
  await expect(page.locator('#overlay')).toBeHidden();
  await expect(page.locator('#results-list .result-name')).toHaveText('retry_x2.wav');
  await expect(page.locator('.preview-file')).toHaveText('retry_x2.wav');
  expect(workers.filter(pathname=>pathname===workerPath)).toHaveLength(2);
});

test('folder conversion releases the SRC worker before packing the ZIP',async({page})=>{
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.goto('/');
  await page.evaluate(wav=>{
    const order=window.__batchResources=[];
    const terminate=Worker.prototype.terminate;
    Worker.prototype.terminate=function(...args){
      order.push('SRC worker terminated');
      return terminate.apply(this,args);
    };
    const status=document.getElementById('status-bar');
    new MutationObserver(()=>{
      if(status.textContent==='Creating processed folder ZIP...')order.push('ZIP packing started');
    }).observe(status,{childList:true,characterData:true,subtree:true});
    const file=new File([new Uint8Array(wav)],'001 Kick.wav',{type:'audio/wav'});
    const children=[{isFile:true,isDirectory:false,name:file.name,file:resolve=>resolve(file)}];
    const folder={name:'Kit',isDirectory:true,isFile:false,createReader:()=>({
      readEntries:resolve=>resolve(children.splice(0))
    })};
    const event=new Event('drop',{bubbles:true,cancelable:true});
    Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>folder}],files:[]}});
    document.getElementById('drop-zone').dispatchEvent(event);
  },Array.from(inputWav(2400)));
  await expect(page.locator('#folder-download-area button')).toContainText('Download Kit');
  await expect(page.locator('#overlay')).toBeHidden();
  expect(await page.evaluate(()=>window.__batchResources)).toEqual([
    'SRC worker terminated','ZIP packing started'
  ]);
});

test('UX-02 batch tail remains reachable after resize and downloads the last WAV',async({page})=>{
  await page.setViewportSize({width:1061,height:626});
  await page.addInitScript(()=>{window.showSaveFilePicker=undefined;});
  await page.goto('/');
  const buffer=inputWav(2400);
  await page.locator('#audio-upload').setInputFiles(Array.from({length:8},(_,i)=>({name:'batch'+i+'.wav',mimeType:'audio/wav',buffer})));
  const rows=page.locator('#results-list .result-item');
  await expect(rows).toHaveCount(8,{timeout:20000});
  await expect(page.locator('#overlay')).toBeHidden();
  await page.setViewportSize({width:1060,height:626});
  await expect(page.locator('#main-window .title-bar')).toBeInViewport({ratio:.99});
  const last=rows.last().getByRole('button',{name:'Download',exact:true});
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ratio:.99});
  const [download]=await Promise.all([page.waitForEvent('download'),last.click()]);
  expect(download.suggestedFilename()).toBe('batch7_x2.wav');
  await rows.first().locator('.edit-waveform').click({trial:true});
  await expect(rows).toHaveCount(8);
});

test('UX-11 result actions identify files with matching long prefixes',async({page})=>{
  await page.goto('/');
  const stems=['A','B'].map(s=>'My_project_Latin_Percussion_Parallel_Mix_Long_Sample_'+s);
  await page.locator('#audio-upload').setInputFiles(stems.map(s=>({name:s+'.wav',mimeType:'audio/wav',buffer:inputWav()})));
  await expect(page.locator('.result-item')).toHaveCount(2,{timeout:20000});
  for(const [i,stem] of stems.entries()){
    const row=page.locator('.result-item').nth(i);
    const name=stem+'_x2.wav';
    await expect(row.locator('.result-name')).toHaveAttribute('title',name);
    for(const action of ['Edit','Preview','Download']){
      await expect(row.getByRole('button',{name:action,exact:true})).toHaveAccessibleDescription(name);
    }
  }
});

test('busy SRC reports its stage, leaves results usable and cancels without a worker reply',async({page})=>{
  await page.setViewportSize({width:1061,height:626});
  await page.addInitScript(()=>{window.showSaveFilePicker=undefined;});
  // Exercise the real first conversion, then hold the next request indefinitely.
  await page.route(url=>url.pathname===workerPath,async route=>{
    const response=await route.fetch();
    await route.fulfill({response,body:`let count=0;
      self.addEventListener('message',e=>{if(++count===2)e.stopImmediatePropagation()});
      `+await response.text()});
  });
  await page.goto('/');
  const closed=page.waitForEvent('worker').then(worker=>worker.waitForEvent('close'));
  const buffer=inputWav(2400);
  await page.locator('#audio-upload').setInputFiles(['ready','busy'].map(name=>({name:name+'.wav',mimeType:'audio/wav',buffer})));
  await expect(page.locator('#file-count')).toHaveText('File: 2/2');
  await expect(page.locator('#progress-text')).toHaveText('Resampling ×2');
  await page.locator('#main-window .title-bar').click({trial:true});
  const handle=page.locator('#processing-title');
  const box=await handle.boundingBox();
  await page.mouse.move(box.x+10,box.y+10);
  await page.mouse.down();
  await page.mouse.move(14,14,{steps:4});
  await page.mouse.up();
  expect((await handle.boundingBox()).x).toBeLessThan(box.x);
  const [file]=await Promise.all([page.waitForEvent('download'),page.locator('.result-item').getByRole('button',{name:'Download',exact:true}).click()]);
  expect(file.suggestedFilename()).toBe('ready_x2.wav');
  await page.locator('#cancel-button').click();
  await expect(page.locator('#overlay')).toBeHidden({timeout:3000});
  await closed;
  await expect(page.locator('.result-name')).toHaveText('ready_x2.wav');
  await expect(page.locator('#status-bar')).toContainText('Processing cancelled');
});
