import {test,expect} from '@playwright/test';
import fs from 'node:fs/promises';

function sineWav(frames=2400,sampleRate=48000){
 const out=Buffer.alloc(44+frames*2);
 out.write('RIFF',0);out.writeUInt32LE(out.length-8,4);
 out.write('WAVEfmt ',8);out.writeUInt32LE(16,16);
 out.writeUInt16LE(1,20);out.writeUInt16LE(1,22);
 out.writeUInt32LE(sampleRate,24);out.writeUInt32LE(sampleRate*2,28);
 out.writeUInt16LE(2,32);out.writeUInt16LE(16,34);
 out.write('data',36);out.writeUInt32LE(frames*2,40);
 for(let i=0;i<frames;i++)out.writeInt16LE(Math.round(Math.sin(i*.18)*9000),44+i*2);
 return out;
}

function zipPaths(buffer){
 const view=new DataView(buffer.buffer,buffer.byteOffset,buffer.byteLength),paths=[];
 let offset=0;
 while(offset+30<=buffer.length&&view.getUint32(offset,true)===0x04034b50){
  const length=view.getUint16(offset+26,true),extra=view.getUint16(offset+28,true);
  const size=view.getUint32(offset+18,true);
  paths.push(buffer.subarray(offset+30,offset+30+length).toString('utf8'));
  offset+=30+length+extra+size;
 }
 return paths;
}

test('a numbered input retains its complete basename during converter download',async({page})=>{
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({
  name:'056 Classic Kick.wav',mimeType:'audio/wav',buffer:sineWav()
 });
 await expect(page.locator('#results-list .result-item')).toHaveCount(1,{timeout:60000});
 await expect(page.locator('#results-list .result-name')).toHaveText('056 Classic Kick_x2.wav');
 await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
 const [download]=await Promise.all([
  page.waitForEvent('download'),page.locator('#results-list .result-item .download').last().click()
 ]);
 expect(download.suggestedFilename()).toBe('056 Classic Kick_x2.wav');
});

test('batch ZIP retains numeric labels, preserves other names, and never duplicates entry paths',async({page})=>{
 await page.goto('/');
 const wave=Array.from(sineWav());
 await page.locator('#drop-zone').evaluate((drop,wave)=>{
  const children=['001 Kick.wav','056 Snare.wav','002 Kick.wav','Loose.wav'].map(name=>
   new File([new Uint8Array(wave)],name,{type:'audio/wav'}));
  const entries=children.map(file=>({isFile:true,isDirectory:false,name:file.name,file:resolve=>resolve(file)}));
  let remaining=entries;
  const folder={name:'Drum Kit',isFile:false,isDirectory:true,createReader:()=>({
   readEntries:resolve=>{const now=remaining;remaining=[];resolve(now);}
  })};
  const event=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>folder}],files:[]}});
  drop.dispatchEvent(event);
 },wave);
 await expect(page.locator('#status-bar')).toContainText('Processed 4/4 audio file(s)',{timeout:90000});
 await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
 const [download]=await Promise.all([
  page.waitForEvent('download'),page.locator('#folder-download-area button').click()
 ]);
 const data=await fs.readFile(await download.path());
 assertZip(zipPaths(data));
});

function assertZip(paths){
 expect(paths).toEqual(['Drum Kit_x2/001 Kick.wav','Drum Kit_x2/056 Snare.wav','Drum Kit_x2/002 Kick.wav','Drum Kit_x2/Loose.wav']);
}

for(const fromFolder of [false,true]){
 test('K.O. Play II downloads the same named WAV as the '+(fromFolder?'folder':'single-file')+' result',async({page})=>{
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.goto('/');
  const name='056 Classic.Kick.wav',wave=sineWav();
  const expected=fromFolder?'056 Classic.Kick.wav':'056 Classic.Kick_x2.wav';
  if(fromFolder){
   await page.locator('#drop-zone').evaluate((drop,{name,wave})=>{
    const file=new File([new Uint8Array(wave)],name,{type:'audio/wav'});
    const files=[{isFile:true,isDirectory:false,name,file:resolve=>resolve(file)}];
    const folder={name:'Drum Kit',isFile:false,isDirectory:true,createReader:()=>({
     readEntries:resolve=>resolve(files.splice(0))
    })};
    const event=new Event('drop',{bubbles:true,cancelable:true});
    Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>folder}],files:[]}});
    drop.dispatchEvent(event);
   },{name,wave:Array.from(wave)});
  }else await page.locator('#audio-upload').setInputFiles({name,mimeType:'audio/wav',buffer:wave});
  await expect(page.locator('#overlay')).toBeHidden();
  const row=page.locator('#results-list .result-item');
  await expect(row.locator('.result-name')).toHaveText(expected);
  await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
  if(fromFolder)await row.getByRole('button',{name:'Preview',exact:true}).click();
  const preview=page.locator('#preview-window');
  await expect(preview).toBeVisible();
  const [fromPlayer]=await Promise.all([
   page.waitForEvent('download'),preview.getByRole('button',{name:'Download WAV',exact:true}).click()
  ]);
  expect(fromPlayer.suggestedFilename()).toBe(expected);
  await expect(preview.locator('.preview-file')).toHaveText(expected);
  await preview.getByRole('button',{name:'Close',exact:true}).click();
  const [fromRow]=await Promise.all([
   page.waitForEvent('download'),row.getByRole('button',{name:'Download',exact:true}).click()
  ]);
  expect(fromRow.suggestedFilename()).toBe(expected);
  expect(await fs.readFile(await fromPlayer.path())).toEqual(await fs.readFile(await fromRow.path()));
 });
}

test('a failed native WAV save is visible and the same audio can be saved on explicit retry',async({page})=>{
 const uncaught=[],browserDownloads=[];
 page.on('pageerror',error=>uncaught.push(error.message));
 page.on('download',event=>browserDownloads.push(event.suggestedFilename()));
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({name:'Save.wav',mimeType:'audio/wav',buffer:sineWav()});
 const preview=page.locator('#preview-window');
 await expect(preview).toBeVisible();
 await expect(page.locator('#overlay')).toBeHidden();
 await page.evaluate(()=>{
  window.__save={calls:0,writes:[],aborts:0};
  window.showSaveFilePicker=async options=>{
   const attempt=++window.__save.calls;
   if(attempt===2)throw new DOMException('User dismissed the picker','AbortError');
   return {async createWritable(){return {
    async write(blob){window.__save.writes.push({name:options.suggestedName,bytes:Array.from(new Uint8Array(await blob.arrayBuffer()))});},
    async close(){if(attempt===1)throw new DOMException('Disk is full','QuotaExceededError');},
    async abort(){window.__save.aborts++;}
   };}};
  };
 });
 const playerSave=preview.getByRole('button',{name:'Download WAV',exact:true});
 await playerSave.click();
 const dialog=page.getByRole('alertdialog');
 await expect(dialog).toContainText('Could not save Save_x2.wav');
 await expect(dialog).toContainText('Disk is full');
 await expect(dialog).toContainText('Try Download again');
 await dialog.getByRole('button',{name:'OK',exact:true}).click();
 await playerSave.click(); // Picker cancelled: no false error and no fallback.
 await expect.poll(()=>page.evaluate(()=>window.__save.calls)).toEqual(2);
 await expect(dialog).toBeHidden();
 await preview.getByRole('button',{name:'Close',exact:true}).click();
 await page.locator('#results-list .result-item').getByRole('button',{name:'Download',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>window.__save.writes.length)).toEqual(2);
 const result=await page.evaluate(()=>window.__save);
 expect(result.writes[1]).toEqual(result.writes[0]);
 expect(result.aborts).toEqual(1);
 expect(uncaught).toEqual([]);
 expect(browserDownloads).toEqual([]);
});

test('denied write for a prepared folder ZIP is reported without an implicit browser download',async({page})=>{
 const browserDownloads=[];
 page.on('download',event=>browserDownloads.push(event.suggestedFilename()));
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#drop-zone').evaluate((drop,bytes)=>{
  const file=new File([new Uint8Array(bytes)],'Kick.wav',{type:'audio/wav'});
  const entries=[{isFile:true,isDirectory:false,name:file.name,file:resolve=>resolve(file)}];
  const folder={name:'Kit',isDirectory:true,isFile:false,createReader:()=>({
   readEntries:resolve=>resolve(entries.splice(0))
  })};
  const event=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(event,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>folder}],files:[]}});
  drop.dispatchEvent(event);
 },Array.from(sineWav()));
 const exportZip=page.locator('#folder-download-area button');
 await expect(exportZip).toBeVisible();
 await expect(page.locator('#overlay')).toBeHidden();
 await page.evaluate(()=>{
  window.__zipSave=[];
  window.showSaveFilePicker=async options=>({async createWritable(){
   window.__zipSave.push(options.suggestedName);
   if(window.__zipSave.length===1)throw new DOMException('Write permission was denied','NotAllowedError');
   return {async write(blob){window.__zipBytes=Array.from(new Uint8Array(await blob.arrayBuffer()));},async close(){}};
  }});
 });
 await exportZip.click();
 const dialog=page.getByRole('alertdialog');
 await expect(dialog).toContainText('Could not save Kit_x2.zip');
 await expect(dialog).toContainText('Write permission was denied');
 await dialog.getByRole('button',{name:'OK',exact:true}).click();
 await exportZip.click();
 await expect.poll(()=>page.evaluate(()=>window.__zipBytes?.slice(0,4))).toEqual([80,75,3,4]);
 expect(await page.evaluate(()=>window.__zipSave)).toEqual(['Kit_x2.zip','Kit_x2.zip']);
 expect(browserDownloads).toEqual([]);
});

test('cancelling the save picker does not report the chop ZIP as exported',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({name:'Chop.wav',mimeType:'audio/wav',buffer:sineWav(48000)});
 await expect(page.locator('#preview-window')).toBeVisible();
 await expect(page.locator('#overlay')).toBeHidden();
 await page.locator('#preview-window .preview-close').click();
 await page.locator('.edit-waveform').click();
 await expect(page.locator('[data-chop-mode="even"]')).toBeVisible();
 await page.locator('[data-chop-mode="even"]').click();
 await page.evaluate(()=>{
  window.__chopSaveAttempts=0;
  window.showSaveFilePicker=async()=>{
   window.__chopSaveAttempts++;
   throw new DOMException('User dismissed the picker','AbortError');
  };
 });
 const exportChops=page.locator('[data-chop-export]');
 await expect(exportChops).toBeEnabled();
 await exportChops.click();
 await expect.poll(()=>page.evaluate(()=>window.__chopSaveAttempts)).toBe(1);
 await expect(exportChops).toHaveText('EXPORT CHOPS');
 await expect(page.locator('#status-bar')).not.toContainText('Exported');
 await expect(page.locator('#log-tab')).not.toContainText('Exported');
 await expect(page.getByRole('alertdialog')).toBeHidden();
});

test('different WAVs imported under the same name keep distinct export names in row and preview',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.evaluate(()=>{
  window.sameStemSaves=[];
  window.showSaveFilePicker=async({suggestedName})=>({
   createWritable:async()=>({
    write:async blob=>window.sameStemSaves.push({suggestedName,bytes:[...new Uint8Array(await blob.arrayBuffer())]}),
    close:async()=>{}
   })
  });
 });
 const preview=page.locator('#preview-window');
 const rows=page.locator('#results-list .result-item');
 for(const [index,frames] of [1200,2400].entries()){
  // Browser Files expose a basename; these can come from separate folders.
  await page.locator('#audio-upload').setInputFiles({
   name:'056 Closed Hat.wav',mimeType:'audio/wav',buffer:sineWav(frames)
  });
  await expect(rows).toHaveCount(index+1);
  await expect(page.locator('#overlay')).toBeHidden();
  await expect(preview).toBeVisible();
  await preview.getByRole('button',{name:'Download WAV',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>window.sameStemSaves.length)).toBe(2*index+1);
  await preview.getByRole('button',{name:'Close',exact:true}).click();
  await rows.nth(index).getByRole('button',{name:'Download',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>window.sameStemSaves.length)).toBe(2*index+2);
 }
 const [firstPlayer,firstRow,secondPlayer,secondRow]=await page.evaluate(()=>window.sameStemSaves);
 expect(firstPlayer).toEqual(firstRow);
 expect(secondPlayer).toEqual(secondRow);
 expect(secondRow.bytes).not.toEqual(firstRow.bytes);
 const names=['056 Closed Hat_x2.wav','056 Closed Hat_x2 (2).wav'];
 expect([firstRow.suggestedName,secondRow.suggestedName]).toEqual(names);
 await expect(rows.locator('.result-name')).toHaveText(names);
});

test('native loose drops stay individual and sibling directories retain both roots',async({page,context},info)=>{
 await page.addInitScript(()=>{window.showSaveFilePicker=undefined;});
 await page.goto('/');
 const cdp=await context.newCDPSession(page);
 const drop=async files=>{
  const box=await page.locator('#drop-zone').boundingBox();
  for(const type of ['dragEnter','dragOver','drop'])
   await cdp.send('Input.dispatchDragEvent',{type,x:box.x+box.width/2,y:box.y+box.height/2,data:{items:[],files,dragOperationsMask:1}});
 };
 const loose=info.outputPath('001 Kick.wav');
 await fs.writeFile(loose,sineWav());
 await drop([loose]);
 await expect(page.locator('.result-name')).toHaveText('001 Kick_x2.wav');
 await expect(page.locator('#folder-download-area button')).toHaveCount(0);
 await page.locator('#preview-window .preview-close').click();
 const roots=['A','B'].map(root=>info.outputPath(root));
 for(const root of roots){
  await fs.mkdir(root+'/Room',{recursive:true});
  await fs.writeFile(root+'/Room/001 Kick.wav',sineWav());
 }
 await drop(roots);
 const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#folder-download-area button').click()]);
 expect(zipPaths(await fs.readFile(await download.path())).sort()).toEqual(['Processed Folder_x2/A/Room/001 Kick.wav','Processed Folder_x2/B/Room/001 Kick.wav']);
});
