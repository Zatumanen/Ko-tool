import{test,expect}from '@playwright/test';
import{readFile}from 'node:fs/promises';
import{defaultConfig}from '../../js/fxMic/config.js';
import{configText,validatePack,writePack}from '../../js/fxMic/pack.js';
import{encodePcmWav}from '../../js/fxMic/wav.js';
import{STOCK_PROFILE}from '../../js/fxMic/profile.js';

test('renaming an offline FX-MIC pack and clicking Export config downloads it on the first click',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#fx-mic-icon').click();
 const studio=page.getByRole('dialog',{name:'FX-MIC Studio'});
 const input=studio.getByRole('textbox',{name:'Pack name'});
 await expect(input).toBeVisible();
 const originalName=await input.inputValue();
 await input.fill('Daily mic pack');
 const [download]=await Promise.all([
  page.waitForEvent('download',{timeout:10000}),
  studio.getByRole('button',{name:'Export config',exact:true}).click()
 ]);
 expect(download.suggestedFilename()).toBe('config.json');
 expect(JSON.parse(await readFile(await download.path(),'utf8')).name).toBe('Daily mic pack');
 const undo=studio.getByRole('button',{name:'Undo edit'});
 await expect(undo).toBeEnabled();
 await undo.click();
 await expect(input).toHaveValue(originalName);
});

test('rejected pack rename restores the committed name and does not export on the same click',async({page})=>{
 const config=defaultConfig();
 config.name='Valid';
 config.samples=[{pos:0,file:'1.wav',playmode:'oneshot'}];
 const frames=Math.floor((STOCK_PROFILE.budgetBytes-Buffer.byteLength(configText(config))-44-8)/2);
 const wav=encodePcmWav(new Float32Array(frames),{sampleRate:48000,channels:1});
 const pack={config,files:new Map([['1.wav',wav]])};
 const invalid='Longer title '.repeat(8);
 expect(validatePack(pack).bytes).toBeLessThanOrEqual(STOCK_PROFILE.budgetBytes);
 expect(()=>validatePack({...pack,config:{...config,name:invalid}})).toThrow(/exceeds conservative/);
 const zip=await writePack(pack);
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#fx-mic-icon').click();
 const studio=page.getByRole('dialog',{name:'FX-MIC Studio'});
 const input=studio.getByRole('textbox',{name:'Pack name'});
 await studio.getByLabel('Import ZIP or config').setInputFiles({name:'near-capacity.zip',mimeType:'application/zip',buffer:Buffer.from(await zip.arrayBuffer())});
 await expect(input).toHaveValue('Valid');
 await input.fill(invalid);
 const noDownload=page.waitForEvent('download',{timeout:1200}).then(()=>false,()=>true);
 await studio.getByRole('button',{name:'Export config',exact:true}).click();
 await expect(input).toHaveValue('Valid');
 await expect(studio.getByRole('alert')).toContainText('exceeds conservative');
 expect(await noDownload).toBe(true);
 const [download]=await Promise.all([
  page.waitForEvent('download'),
  studio.getByRole('button',{name:'Export config',exact:true}).click()
 ]);
 expect(JSON.parse(await readFile(await download.path(),'utf8')).name).toBe('Valid');
});
