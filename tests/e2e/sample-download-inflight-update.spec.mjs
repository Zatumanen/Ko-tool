import{test,expect}from '@playwright/test';
import{readFile}from 'node:fs/promises';
import{TE_SYSEX_FILE_EVENT_FILE_UPDATED}from '../../js/ep133/constants.js';

test('My EP does not save replacement PCM with the original WAV name and metadata',async({page})=>{
  const fake=await readFile(new URL('./fake-ep-browser.js',import.meta.url),'utf8');
  const hook='      const file=samples.get(id)||projects.get(id);';
  expect(fake.split(hook)).toHaveLength(2);
  await page.addInitScript({content:fake.replace(hook,`
      if(window.__replaceAtGet===id){
        window.__replaceAtGet=null;
        const sample=samples.get(id);
        sample.name='replacement';
        sample.meta={...sample.meta,name:sample.name,channels:2,samplerate:32000};
        sample.data=Uint8Array.from(sample.data,byte=>byte^0x5a);
        emitLater(eventFrame(concat([${TE_SYSEX_FILE_EVENT_FILE_UPDATED},...be16(id),...be16(1000),...be32(sample.data.length)],enc.encode(sample.name),[0])));
      }
  `+hook)});
  await page.goto('/');
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toHaveText('SYNCED · 2 SAMPLES',{timeout:12000});
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await page.locator('[data-slot="7"] .ep133-sample-number').click({modifiers:['Control']});
  const captured=[];
  page.on('download',download=>captured.push(download.suggestedFilename()));
  await page.evaluate(()=>{window.showSaveFilePicker=undefined;window.__replaceAtGet=7;});
  await page.locator('[data-download-row="7"]').click();
  await expect(page.locator('#error-message')).toContainText('changed during download');
  expect(captured).toEqual([]);
  await expect(page.locator('[data-slot="7"] [data-name-input]')).toHaveValue('replacement');
});
