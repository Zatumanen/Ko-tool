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
