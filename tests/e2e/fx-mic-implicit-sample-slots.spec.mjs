import{test,expect}from '@playwright/test';
import{readFile}from 'node:fs/promises';
import{readPack,writePack}from '../../js/fxMic/pack.js';
import{encodePcmWav}from '../../js/fxMic/wav.js';

test('returning the first imported sample slot to factory leaves the second sample in its slot',async({page})=>{
 const makeWav=frames=>encodePcmWav(new Float32Array(frames),{sampleRate:22050,channels:1});
 const first=makeWav(2205),second=makeWav(4410);
 const pack={
  config:{name:'Indexed samples',samples:[{file:'first.wav'},{file:'second.wav',playmode:'hold'}],presets:[{list:[{effect:'SAMPLE'}]}]},
  files:new Map([['first.wav',first],['second.wav',second]])
 };
 const zip=await writePack(pack);
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#fx-mic-icon').click();
 const studio=page.getByRole('dialog',{name:'FX-MIC Studio'});
 await studio.getByRole('button',{name:'Samples',exact:true}).click();
 await studio.getByLabel('Import ZIP or config').setInputFiles({name:'implicit.zip',mimeType:'application/zip',buffer:Buffer.from(await zip.arrayBuffer())});
 const slot=n=>studio.locator(`[data-fx-slot="${n}"]`);
 await expect(slot(0)).toContainText('first.wav');
 await expect(slot(1)).toContainText('second.wav');
 page.once('dialog',dialog=>dialog.accept());
 await slot(0).getByRole('button',{name:'Use factory sample in slot 1'}).click();
 await expect(slot(0)).toContainText('Factory sample');
 await expect(slot(1)).toContainText('second.wav');
 const [download]=await Promise.all([page.waitForEvent('download'),studio.getByRole('button',{name:'Export ZIP',exact:true}).click()]);
 const exported=await readPack(await readFile(await download.path()));
 expect(exported.config.samples).toEqual([{pos:1,file:'second.wav',playmode:'hold'}]);
 expect([...exported.files.keys()]).toEqual(['second.wav']);
 expect(Buffer.from(exported.files.get('second.wav'))).toEqual(Buffer.from(second));
 await studio.getByRole('button',{name:'Undo edit'}).click();
 await expect(slot(0)).toContainText('first.wav');
 await expect(slot(1)).toContainText('second.wav');
});
