import {test,expect} from '@playwright/test';
import {readFile} from "node:fs/promises";
import {readZip} from "../../js/archive/zipReader.js";

function sineWav(frames=4000,sampleRate=48000){
 const bytes=Buffer.alloc(44+frames*2);
 bytes.write('RIFF',0);bytes.writeUInt32LE(bytes.length-8,4);
 bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);
 bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);
 bytes.writeUInt32LE(sampleRate,24);bytes.writeUInt32LE(sampleRate*2,28);
 bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);
 bytes.write('data',36);bytes.writeUInt32LE(frames*2,40);
 for(let i=0;i<frames;i++)bytes.writeInt16LE(Math.round(Math.sin(i*.12)*12000),44+i*2);
 return bytes;
}

test('dropping a folder with macOS sidecars and one corrupt WAV still produces a partial ZIP',async({page})=>{
 await page.goto('/');
 const valid=Array.from(sineWav());
 const invalid=Array.from(Buffer.from('this is not a valid audio recording'));
 await page.locator('#drop-zone').evaluate((drop,{valid,invalid})=>{
  const children=[
   new File([new Uint8Array(valid)],'kick.wav',{type:'audio/wav'}),
   new File([new Uint8Array(invalid)],'broken.wav',{type:'audio/wav'}),
   new File([new Uint8Array([0,1,2,3,4])],'._kick.wav',{type:'application/octet-stream'})
  ];
  const entries=children.map(file=>({isFile:true,isDirectory:false,name:file.name,file:resolve=>resolve(file)}));
  let pending=true;
  const directory={name:'BEAT PACK',isFile:false,isDirectory:true,createReader:()=>({
   readEntries:resolve=>{resolve(pending?entries:[]);pending=false;}
  })};
  const event=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>directory}],files:[]}});
  drop.dispatchEvent(event);
 },{valid,invalid});
 await expect(page.locator('#status-bar')).toContainText('Processed 1/2 audio file(s)',{timeout:90000});
 await expect(page.locator('#status-bar')).toContainText('1 could not be decoded/processed');
 await expect(page.locator('#status-bar')).toContainText('1 non-audio/metadata ignored');
 await expect(page.locator('#errors-tab')).toContainText('BEAT PACK/broken.wav');
 await expect(page.locator('#errors-tab')).toContainText('PCM WAV');
 await expect(page.locator('#errors-tab')).not.toContainText('._kick.wav');
 await expect(page.locator('#error-message')).toContainText('See Errors tab');
 await page.locator('#error-ok').click();
 const button=page.locator('#folder-download-area button');
 await expect(button).toBeVisible();
 await expect(button).toContainText('BEAT PACK (1 files)');
 // Exercise the standard browser-download fallback, not the Chromium native Save As picker.
 await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
 const [download]=await Promise.all([page.waitForEvent('download'),button.click()]);
 expect(download.suggestedFilename()).toBe('BEAT PACK_x2.zip');
 await expect(page.locator('#overlay')).not.toBeVisible();
});

test('plain dropped files work if the browser exposes files but no FileSystem entries',async({page})=>{
 await page.goto('/');
 const data=Array.from(sineWav(2000));
 await page.locator('#drop-zone').evaluate((drop,data)=>{
  const file=new File([new Uint8Array(data)],'plain.wav',{type:'audio/wav'});
  const event=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>null}],files:[file]}});
  drop.dispatchEvent(event);
 },data);
 await expect(page.locator('#status-bar')).toContainText('Processed 1/1 audio file(s)',{timeout:90000});
 await expect(page.locator('#results-list .result-item')).toHaveCount(1);
});

async function dropEditableFolder(page){
 await page.locator('#drop-zone').evaluate((drop,data)=>{
  const file=new File([new Uint8Array(data)],'kick.wav',{type:'audio/wav'});
  let pending=true;
  const directory={name:'BEAT PACK',isFile:false,isDirectory:true,createReader:()=>({
   readEntries:resolve=>{
    resolve(pending?[{isFile:true,isDirectory:false,name:file.name,file:resolveFile=>resolveFile(file)}]:[]);
    pending=false;
   }
  })};
  const event=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>directory}],files:[]}});
  drop.dispatchEvent(event);
 },Array.from(sineWav(48000)));
}

test('folder ZIP downloads the latest applied waveform edit',async({page})=>{
 await page.goto('/');
 await dropEditableFolder(page);
 const zipButton=page.locator('#folder-download-area button');
 await expect(zipButton).toBeVisible({timeout:15000});
 await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
 const getBytes=async button=>{
  const [download]=await Promise.all([page.waitForEvent('download'),button.click()]);
  return readFile(await download.path());
 };
 const wavButton=page.getByRole('button',{name:'Download',exact:true});
 const original=await getBytes(wavButton);
 await page.locator('.edit-waveform').click();
 await page.locator('[data-waveform-start]').fill('0.100');
 await page.locator('[data-waveform-start]').press('Tab');
 await page.locator('[data-waveform-end]').fill('0.300');
 await page.locator('[data-waveform-end]').press('Tab');
 await page.locator('[data-waveform-apply]').click();
 await expect(page.locator('.result-item')).toHaveAttribute('data-edited','true');
 const edited=await getBytes(wavButton);
 expect(edited.length).toBeLessThan(original.length);
 const archive=await getBytes(zipButton);
 const offset=30+archive.readUInt16LE(26)+archive.readUInt16LE(28);
 const member=archive.subarray(offset,offset+archive.readUInt32LE(18));
 expect(archive.readUInt16LE(8)).toBe(0); // Folder WAVs are stored without compression.
 expect(member.equals(edited)).toBe(true);
});

test('clearing results during a held ZIP rebuild does not resurrect the download',async({page})=>{
 await page.goto('/');
 await dropEditableFolder(page);
 const zipButton=page.locator('#folder-download-area button');
 await expect(zipButton).toBeVisible({timeout:15000});
 await page.locator('.edit-waveform').click();
 await page.locator('[data-waveform-start]').fill('0.100');
 await page.locator('[data-waveform-start]').press('Tab');
 await page.locator('[data-waveform-end]').fill('0.300');
 await page.locator('[data-waveform-end]').press('Tab');
 await page.evaluate(()=>{
  const payloads=window.__speedUpperCutFiles;
  const set=payloads.set;
  payloads.set=function(id,item){
   if(item.result.edit){
    const blob=item.result.blob, arrayBuffer=blob.arrayBuffer.bind(blob);
    blob.arrayBuffer=async()=>{
     const bytes=await arrayBuffer();
     await new Promise(resolve=>{window.releaseHeldZip=resolve;});
     return bytes;
    };
   }
   return set.call(this,id,item);
  };
 });
 await page.locator('[data-waveform-apply]').click();
 await page.waitForFunction(()=>typeof window.releaseHeldZip==='function');
 await expect(zipButton).toHaveCount(0);
 await page.locator('#clear-button').click();
 await page.evaluate(async()=>{
  window.releaseHeldZip();
  // Drain the resumed Blob read, ZIP packing, and download publication microtasks.
  for(let i=0;i<20;i++)await Promise.resolve();
 });
 await expect(zipButton).toHaveCount(0);
 await expect(page.locator('#results-list .result-item')).toHaveCount(0);
});

test('cancelling during folder ZIP packing reports cancellation and keeps converted WAVs',async({page})=>{
 await page.goto('/');
 await page.evaluate(()=>{
  const payloads=window.__speedUpperCutFiles;
  const set=payloads.set;
  payloads.set=function(id,item){
   const blob=item.result.blob,arrayBuffer=blob.arrayBuffer.bind(blob);
   blob.arrayBuffer=async()=>{
    await new Promise(resolve=>{window.releaseHeldZip=resolve;});
    return arrayBuffer();
   };
   return set.call(this,id,item);
  };
 });
 await dropEditableFolder(page);
 await page.waitForFunction(()=>typeof window.releaseHeldZip==='function');
 await page.locator('#cancel-button').click();
 await page.evaluate(()=>window.releaseHeldZip());
 await expect(page.locator('#overlay')).not.toBeVisible();
 await expect(page.locator('#status-bar')).toContainText('Processing cancelled');
 await expect(page.locator('#folder-download-area button')).toHaveCount(0);
 await expect(page.locator('#results-list .result-item')).toHaveCount(1);
 await expect(page.getByRole('button',{name:'Download',exact:true})).toBeEnabled();
});

test('an unreadable dropped file does not discard readable siblings or their folder ZIP',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#drop-zone').evaluate((drop,data)=>{
  const file=new File([new Uint8Array(data)],'good.wav',{type:'audio/wav'});
  const good={isFile:true,isDirectory:false,name:'good.wav',file:resolve=>resolve(file)};
  const unreadable={isFile:true,isDirectory:false,name:'missing.wav',file:(_,reject)=>reject(new DOMException('File disappeared before read','NotFoundError'))};
  let pending=true;
  const directory={name:'Recordings',isFile:false,isDirectory:true,createReader:()=>({
   readEntries:resolve=>{resolve(pending?[unreadable,good]:[]);pending=false;}
  })};
  const event=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>directory}],files:[]}});
  drop.dispatchEvent(event);
 },Array.from(sineWav()));
 await expect(page.locator('#error-message')).toContainText('could not be read');
 await expect(page.locator('#status-bar')).toContainText('Processed 1/1 audio file(s)');
 await expect(page.locator('#errors-tab')).toContainText('Recordings/missing.wav');
 await expect(page.locator('#errors-tab')).toContainText('File disappeared before read');
 await page.locator('#error-ok').click();
 await expect(page.locator('#results-list .result-item')).toHaveCount(1);
 await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
 const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#folder-download-area button').click()]);
 expect(download.suggestedFilename()).toBe('Recordings_x2.zip');
 const archive=await readFile(await download.path());
 const nameLength=archive.readUInt16LE(26);
 expect(archive.toString('utf8',30,30+nameLength)).toBe('Recordings_x2/good.wav');
 expect(archive.includes(Buffer.from('missing.wav'))).toBe(false);
});

test('a failed directory read reports the folder without replacing existing results',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({name:'previous.wav',mimeType:'audio/wav',buffer:sineWav()});
 await expect(page.locator('#overlay')).not.toBeVisible({timeout:20000});
 await expect(page.locator('#results-list .result-item')).toHaveCount(1);
 await page.locator('#drop-zone').evaluate(drop=>{
  const directory={name:'Missing Folder',isFile:false,isDirectory:true,createReader:()=>({
   readEntries:(_,reject)=>reject(new DOMException('Directory no longer available','NotFoundError'))
  })};
  const event=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>directory}],files:[]}});
  drop.dispatchEvent(event);
 });
 await expect(page.locator('#error-message')).toContainText('No usable audio files found');
 await expect(page.locator('#status-bar')).toContainText('1 dropped entry could not be read');
 await expect(page.locator('#errors-tab')).toContainText('Missing Folder: Directory no longer available');
 await expect(page.locator('#results-list .result-item')).toHaveCount(1);
 await expect(page.locator('#folder-download-area button')).toHaveCount(0);
});

test('UX-10 Errors replaces its empty message and Clear restores it',async({page})=>{
  await page.goto('/');
  const log=page.locator('#errors-tab');
  await expect(log).toContainText('No errors yet');
  await page.locator('#audio-upload').setInputFiles(['first.wav','last.wav'].map(name=>({name,mimeType:'audio/wav',buffer:Buffer.from('RIFFbad')})));
  await page.locator('#error-ok').click();
  await page.locator('.start-button').click();
  await page.locator('[data-menu="errors"]').click();
  await expect(log).toBeVisible();
  await expect(log).toContainText('first.wav');
  await expect(log).toContainText('last.wav');
  await expect(log).not.toContainText('No errors yet');
  await page.keyboard.press('Escape');
  await page.locator('#clear-button').click();
  await expect(log).toHaveText('No errors yet.');
});


test('a backslash in a source filename cannot silently become a folder inside the exported ZIP',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#drop-zone').evaluate((drop,data)=>{
  const file=new File([new Uint8Array(data)],'Kick\\Take.wav',{type:'audio/wav'});
  let pending=true;
  const directory={name:'KIT',isFile:false,isDirectory:true,createReader:()=>({
    readEntries:resolve=>{resolve(pending?[{isFile:true,isDirectory:false,name:file.name,file:done=>done(file)}]:[]);pending=false;}
  })};
  const event=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>directory}],files:[]}});
  drop.dispatchEvent(event);
 },Array.from(sineWav()));
 await expect(page.locator('#results-list .result-item')).toHaveCount(1,{timeout:20000});
 await expect(page.locator('#results-list .result-name')).toHaveText('Kick\\Take.wav');
 await expect(page.locator('#overlay')).not.toBeVisible();
 await expect(page.locator('#folder-download-area button')).toHaveCount(0);
 await expect(page.locator('#error-message')).toContainText('unsafe ZIP path');
 await page.locator('#error-ok').click();
 await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
 const [download]=await Promise.all([
  page.waitForEvent('download'),
  page.locator('#results-list .result-item').getByRole('button',{name:'Download',exact:true}).click()
 ]);
 const bytes=await readFile(await download.path());
 expect(bytes.subarray(0,4).toString()).toBe('RIFF');
 expect(bytes.subarray(8,12).toString()).toBe('WAVE');
});


test('safe folder ZIP export preserves nested folders and reserves duplicate output names',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#drop-zone').evaluate((drop,data)=>{
  const files=['001 Kick.wav','001 Kick.wave'].map(name=>new File([new Uint8Array(data)],name,{type:'audio/wav'}));
  const children=files.map(file=>({isFile:true,isDirectory:false,name:file.name,file:done=>done(file)}));
  const directory=(name,entries)=>({name,isDirectory:true,isFile:false,createReader:()=>{
   let pending=true;return {readEntries:resolve=>{resolve(pending?entries:[]);pending=false;}};
  }});
  const event=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>directory('KIT',[directory('Room Takes',children)])}],files:[]}});
  drop.dispatchEvent(event);
 },Array.from(sineWav()));
 await expect(page.locator('#results-list .result-item')).toHaveCount(2,{timeout:20000});
 await expect(page.locator('#overlay')).not.toBeVisible();
 await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
 const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#folder-download-area button').click()]);
 const entries=await readZip(await readFile(await download.path()),{checkPath:name=>name});
 expect([...entries.keys()]).toEqual(['KIT_x2/Room Takes/001 Kick.wav','KIT_x2/Room Takes/001 Kick (2).wav']);
 for(const bytes of entries.values())expect(Buffer.from(bytes.subarray(8,12)).toString()).toBe('WAVE');
});

test('a converted file colliding with a source directory prevents ZIP creation but keeps both WAV downloads',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#drop-zone').evaluate((drop,data)=>{
  const file=name=>{
   const value=new File([new Uint8Array(data)],name,{type:'audio/wav'});
   return {name,isFile:true,isDirectory:false,file:done=>done(value)};
  };
  const directory=(name,entries)=>({name,isDirectory:true,isFile:false,createReader:()=>{
   let pending=true;return {readEntries:resolve=>{resolve(pending?entries:[]);pending=false;}};
  }});
  const room=directory('Room',[file('Kick.wave'),directory('Kick.wav',[file('Snare.wav')])]);
  const event=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>directory('KIT',[room])}],files:[]}});
  drop.dispatchEvent(event);
 },Array.from(sineWav()));
 const rows=page.locator('#results-list .result-item');
 await expect(rows).toHaveCount(2,{timeout:20000});
 await expect(page.locator('#overlay')).not.toBeVisible();
 await expect(page.locator('#folder-download-area button')).toHaveCount(0);
 await expect(page.locator('#error-message')).toContainText('unsafe ZIP path');
 await expect(page.locator('#error-message')).toContainText('collision');
 await page.locator('#error-ok').click();
 await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
 for(const name of ['Kick.wav','Snare.wav']){
  const [download]=await Promise.all([
   page.waitForEvent('download'),
   rows.filter({hasText:name}).getByRole('button',{name:'Download',exact:true}).click()
  ]);
  expect(download.suggestedFilename()).toBe(name);
  const bytes=await readFile(await download.path());
  expect(bytes.subarray(0,4).toString()).toBe('RIFF');
  expect(bytes.subarray(8,12).toString()).toBe('WAVE');
 }
});
