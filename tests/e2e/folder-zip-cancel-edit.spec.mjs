import {test,expect} from '@playwright/test';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

function sineWav(){
 const frames=48000;
 const bytes=Buffer.alloc(44+frames*2);
 bytes.write('RIFF',0);bytes.writeUInt32LE(bytes.length-8,4);
 bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);
 bytes.writeUInt32LE(48000,24);bytes.writeUInt32LE(96000,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);
 bytes.write('data',36);bytes.writeUInt32LE(frames*2,40);
 for(let i=0;i<frames;i++)bytes.writeInt16LE(Math.round(Math.sin(i*.12)*12000),44+i*2);
 return bytes;
}

test('cancelling an applying crop does not replace the folder WAV or its ZIP',async({page},testInfo)=>{
 const folder=testInfo.outputPath('pack');
 await mkdir(folder,{recursive:true});
 await writeFile(join(folder,'tone.wav'),sineWav());
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
 await page.locator('#folder-upload').setInputFiles(folder);
 const row=page.locator('#results-list .result-item');
 const zipButton=page.locator('#folder-download-area button');
 const downloadZip=async()=>{
  const [download]=await Promise.all([page.waitForEvent('download'),zipButton.click()]);
  return readFile(await download.path());
 };
 await expect(zipButton).toBeVisible({timeout:20000});
 const originalZip=await downloadZip();
 await row.getByRole('button',{name:'Edit',exact:true}).click();
 await page.locator('[data-waveform-start]').fill('0.100');
 await page.locator('[data-waveform-start]').press('Tab');
 await page.locator('[data-waveform-end]').fill('0.300');
 await page.locator('[data-waveform-end]').press('Tab');
 const apply=page.locator('[data-waveform-apply]');
 await apply.evaluate(button=>{
  const item=[...window.__speedUpperCutFiles.values()][0];
  const source=item.result.blob, read=source.arrayBuffer.bind(source);
  source.arrayBuffer=async()=>{
   await new Promise(resolve=>{window.releaseSourceVerification=resolve;});
   return read();
  };
  const handler=button.onclick;
  button.onclick=function(event){window.applyingCrop=handler.call(this,event);};
 });
 await apply.click();
 await page.waitForFunction(()=>typeof window.releaseSourceVerification==='function');
 await page.locator('[data-waveform-cancel]').click();
 await expect(page.locator('#waveform-editor')).toHaveCount(0);
 await page.evaluate(async()=>{window.releaseSourceVerification();await window.applyingCrop;});
 expect((await downloadZip()).equals(originalZip)).toBe(true);
 await expect(row).not.toHaveAttribute('data-edited','true');
});

test('a later keyboard-opened editor supersedes an outstanding folder crop',async({page},testInfo)=>{
 const folder=testInfo.outputPath('pack');
 await mkdir(folder,{recursive:true});
 await Promise.all(['first.wav','second.wav'].map(name=>writeFile(join(folder,name),sineWav())));
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#folder-upload').setInputFiles(folder);
 const rows=page.locator('#results-list .result-item');
 await expect(rows).toHaveCount(2,{timeout:20000});
 await expect(page.locator('#folder-download-area button')).toBeVisible({timeout:20000});
 await rows.filter({hasText:'first.wav'}).getByRole('button',{name:'Edit',exact:true}).click();
 await page.locator('[data-waveform-start]').fill('0.100');
 await page.locator('[data-waveform-start]').press('Tab');
 await page.locator('[data-waveform-end]').fill('0.300');
 await page.locator('[data-waveform-end]').press('Tab');
 const apply=page.locator('[data-waveform-apply]');
 await apply.evaluate(button=>{
  window.firstEditor=button.closest('#waveform-editor');
  const item=[...window.__speedUpperCutFiles.values()].find(value=>value.file.name==='first.wav');
  const source=item.result.blob, read=source.arrayBuffer.bind(source);
  source.arrayBuffer=async()=>{
   await new Promise(resolve=>{window.releaseSourceVerification=resolve;});
   return read();
  };
  const handler=button.onclick;
  button.onclick=function(event){window.applyingCrop=handler.call(this,event);};
 });
 await apply.click();
 await page.waitForFunction(()=>typeof window.releaseSourceVerification==='function');
 const activeIsSecondEdit=()=>page.evaluate(()=>{
  const active=document.activeElement;
  return active?.matches?.('.edit-waveform')&&active.closest('.result-item')?.querySelector('.result-name')?.textContent==='second.wav';
 });
 // The browser can still Tab to the converter's other result controls.
 for(let i=0;i<90&&!(await activeIsSecondEdit());i++)await page.keyboard.press('Tab');
 expect(await activeIsSecondEdit()).toBe(true);
 await page.keyboard.press('Enter');
 await page.waitForFunction(()=>!window.firstEditor.isConnected);
 await expect(page.locator('#waveform-editor')).toHaveCount(1);
 await page.evaluate(async()=>{window.releaseSourceVerification();await window.applyingCrop;});
 await expect(rows.filter({hasText:'first.wav'})).not.toHaveAttribute('data-edited','true');
});
