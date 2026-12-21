import{test,expect}from '@playwright/test';
import{mkdir,readFile,writeFile}from 'node:fs/promises';
import{join}from 'node:path';

function shortWav(){
  const frames=4096;
  const bytes=Buffer.alloc(44+frames*2);
  bytes.write('RIFF',0);bytes.writeUInt32LE(bytes.length-8,4);
  bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);
  bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);
  bytes.writeUInt32LE(48000,24);bytes.writeUInt32LE(96000,28);
  bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);
  bytes.write('data',36);bytes.writeUInt32LE(frames*2,40);
  for(let i=0;i<frames;i++)bytes.writeInt16LE(Math.round(Math.sin(i*.12)*12000),44+i*2);
  return bytes;
}

test('folder stats cover every retained WAV without adding prior folders to the current ZIP',async({page},info)=>{
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.goto('/');
  const packs=[['first-take','first.wav'],['second-take','second.wav']];
  const folderInput=page.locator('#folder-upload');
  const zip=page.locator('#folder-download-area button');
  for(const [folderName,fileName] of packs){
    const folder=info.outputPath(folderName);
    await mkdir(folder,{recursive:true});
    await writeFile(join(folder,fileName),shortWav());
    await folderInput.setInputFiles(folder);
    await expect(zip).toContainText(folderName,{timeout:20000});
    await expect(page.locator('#overlay')).not.toBeVisible();
  }
  await expect(page.locator('#results-list .result-item')).toHaveCount(2);
  await expect(page.locator('#stats-tab')).toContainText('Processed 2 file(s)');
  await expect(page.locator('#stats-tab')).toContainText('Source files: 16.1 KB');
  await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
  const [download]=await Promise.all([page.waitForEvent('download'),zip.click()]);
  const archive=await readFile(await download.path());
  expect(download.suggestedFilename()).toBe('second-take_x2.zip');
  expect(archive.includes(Buffer.from('second-take_x2/second.wav'))).toBe(true);
  expect(archive.includes(Buffer.from('first.wav'))).toBe(false);
  await page.locator('#clear-button').click();
  await expect(page.locator('#stats-tab')).toContainText('No statistics yet.');
  await expect(page.locator('#results-list .result-item')).toHaveCount(0);
  await expect(zip).toHaveCount(0);
});
