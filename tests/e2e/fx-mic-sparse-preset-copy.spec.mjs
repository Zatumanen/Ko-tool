import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';

async function exportedConfig(page,studio){
 const [download]=await Promise.all([
  page.waitForEvent('download'),
  studio.getByRole('button',{name:'Export config',exact:true}).click()
 ]);
 return JSON.parse(await readFile(await download.path(),'utf8'));
}

test('a valid config with no preset list can copy the shown preset and undo',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#fx-mic-icon').click();
 const studio=page.getByRole('dialog',{name:'FX-MIC Studio'});
 await studio.getByLabel('Import ZIP or config').setInputFiles({
  name:'sparse.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({name:'Sparse'}))
 });
 await expect(studio.locator('[data-fx-status]')).toHaveText('Imported and validated');
 await expect(studio.getByRole('textbox',{name:'Preset name'})).toHaveValue('PRESET 1');
 page.once('dialog',dialog=>dialog.accept());
 await studio.getByRole('button',{name:'Copy selected preset'}).click();
 await expect(studio.getByRole('button',{name:'Edit FX preset 2'})).toHaveAttribute('aria-pressed','true');
 await expect(studio.locator('[data-fx-error]')).toBeEmpty();
 expect((await exportedConfig(page,studio)).presets).toEqual([{pos:1,name:'PRESET 1 COPY',list:[{effect:'SAMPLE'}]}]);
 await studio.getByRole('button',{name:'Undo edit'}).click();
 expect(await exportedConfig(page,studio)).toEqual({name:'Sparse'});
});

test('UX-17 a delayed local pack list preserves the open file picker',async({page})=>{
 await page.route('**/fxMic/storage.js*',route=>route.fulfill({contentType:'application/javascript',
  body:'export const createLocalPacks=()=>({list:()=>new Promise(resolve=>window.finishList=()=>resolve(["Local"]))});'}));
 await page.goto('/');
 await page.locator('#fx-mic-icon').click();
 const studio=page.getByRole('dialog',{name:'FX-MIC Studio'});
 const [picker]=await Promise.all([page.waitForEvent('filechooser'),studio.getByLabel('Import ZIP or config').evaluate(el=>el.click())]);
 await page.evaluate(()=>window.finishList());
 await expect(studio.locator('[data-local]')).toContainText('Local');
 await picker.setFiles({name:'sparse.json',mimeType:'application/json',buffer:Buffer.from('{"name":"Sparse"}')});
 await expect(studio.locator('[data-fx-status]')).toHaveText('Imported and validated');
});
