import {test,expect} from '@playwright/test';

function wav(){
 const frames=48000;
 const b=Buffer.alloc(44+frames*2);
 b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);
 b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
 b.writeUInt32LE(48000,24);b.writeUInt32LE(96000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);
 b.write('data',36);b.writeUInt32LE(frames*2,40);
 for(let i=0;i<frames;i++)b.writeInt16LE(Math.round(8000*Math.sin(i*.14)),44+i*2);
 return b;
}

async function holdImport(page,file){
 let release,arrived;
 const gate=new Promise(resolve=>release=resolve);
 const requested=new Promise(resolve=>arrived=resolve);
 const matches=url=>url.pathname===`/js/${file}`;
 await page.route(matches,async route=>{arrived();if(await gate)await route.abort();else await route.continue();});
 return {requested,async complete(fail=false){
  release(fail);
  const loaded=await page.evaluate(file=>import(`/js/${file}?v=20261001-1`).then(()=>true,()=>false),file);
  expect(loaded).toBe(!fail);
 }};
}

async function importBatch(page){
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles(['first.wav','second.wav'].map(name=>({name,mimeType:'audio/wav',buffer:wav()})));
 await expect(page.locator('#results-list .result-item')).toHaveCount(2);
 await expect(page.locator('#overlay')).not.toBeVisible();
}

test('Clear invalidates an outstanding lazy Preview',async({page})=>{
 await importBatch(page);
 const pending=await holdImport(page,'player.js');
 await page.locator('.result-item').first().getByRole('button',{name:'Preview'}).click();
 await pending.requested;
 await page.locator('#clear-button').click();
 await pending.complete();
 await expect(page.locator('#preview-window')).toHaveCount(0);
 await expect(page.locator('.result-item')).toHaveCount(0);
});

test('a newer Preview supersedes an earlier outstanding lazy Edit',async({page})=>{
 await importBatch(page);
 const pending=await holdImport(page,'waveform-editor.js');
 await page.locator('.result-item').first().getByRole('button',{name:'Edit'}).click();
 await pending.requested;
 await page.locator('.result-item').last().getByRole('button',{name:'Preview'}).click();
 await expect(page.locator('.preview-file')).toHaveText('second_x2.wav');
 await pending.complete();
 await expect(page.locator('#waveform-editor')).toHaveCount(0);
 await expect(page.locator('.preview-file')).toHaveText('second_x2.wav');
});

test('Cancel during lazy auto-preview leaves the converted WAV without opening a player',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 const pending=await holdImport(page,'player.js');
 await page.locator('#audio-upload').setInputFiles({name:'first.wav',mimeType:'audio/wav',buffer:wav()});
 await pending.requested;
 await page.locator('#cancel-button').click();
 await pending.complete();
 await expect(page.locator('#overlay')).not.toBeVisible();
 await expect(page.locator('#preview-window')).toHaveCount(0);
 await expect(page.locator('.result-item')).toHaveCount(1);
});

for(const cancel of [true,false]){
 test(`failed auto-preview import after ${cancel?'Cancel':'normal conversion'} reports ${cancel?'cancellation':'the current error'}`,async({page})=>{
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.goto('/');
  const pending=await holdImport(page,'player.js');
  await page.locator('#audio-upload').setInputFiles({name:'first.wav',mimeType:'audio/wav',buffer:wav()});
  await pending.requested;
  if(cancel)await page.locator('#cancel-button').click();
  await pending.complete(true);
  await expect(page.locator('#overlay')).not.toBeVisible();
  await expect(page.locator('#preview-window')).toHaveCount(0);
  await expect(page.locator('.result-item')).toHaveCount(1);
  if(cancel){
   await expect(page.locator('#status-bar')).toContainText('Processing cancelled');
   await expect(page.locator('#error-dialog')).not.toBeVisible();
  }else{
   await expect(page.locator('#error-dialog')).toBeVisible();
   await expect(page.locator('#status-bar')).toContainText('Error:');
  }
 });
}

test('keyboard Clear cannot reset a running conversion behind the progress overlay',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 let release,arrived;
 const gate=new Promise(resolve=>release=resolve);
 const requested=new Promise(resolve=>arrived=resolve);
 await page.route(url=>url.pathname.endsWith('/src.wasm'),async route=>{arrived();await gate;await route.continue();});
 await page.locator('#clear-button').focus();
 await page.locator('#drop-zone').evaluate((target,bytes)=>{
  const dataTransfer=new DataTransfer();
  for(const name of ['first.wav','second.wav'])dataTransfer.items.add(new File([Uint8Array.from(bytes)],name,{type:'audio/wav'}));
  target.dispatchEvent(new DragEvent('drop',{dataTransfer,bubbles:true,cancelable:true}));
 },Array.from(wav()));
 await requested;
 await expect(page.locator('#overlay')).toBeVisible();
 let statusAfterKey;
 try{
  await page.keyboard.press('Space');
  statusAfterKey=await page.locator('#status-bar').textContent();
 }finally{release();}
 await expect(page.locator('#overlay')).not.toBeVisible();
 await expect(page.locator('.result-item')).toHaveCount(2);
 expect(statusAfterKey).not.toBe('File list cleared');
});

test('finishing a conversion respects the editor opened during processing',async({page})=>{
 await importBatch(page);
 let release;
 const gate=new Promise(resolve=>release=resolve);
 await page.route(url=>url.pathname.endsWith('/src.wasm'),async route=>{await gate;await route.continue();});
 await page.locator('#audio-upload').setInputFiles({name:'new.wav',mimeType:'audio/wav',buffer:wav()});
 try{
  await expect(page.locator('#progress-text')).toHaveText('Resampling ×2');
  await page.locator('.edit-waveform').first().click();
  await expect(page.locator('#waveform-editor')).toBeVisible();
 }finally{release();}
 await expect(page.locator('#overlay')).toBeHidden();
 await expect(page.locator('.result-item')).toHaveCount(3);
 await expect(page.locator('#waveform-editor')).toBeVisible();
 await expect(page.locator('#preview-window')).toHaveCount(0);
});
