import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {TE_SYSEX_FILE_EVENT_FILE_UPDATED} from '../../js/ep133/constants.js';

const baseline=await readFile(new URL('./fake-ep-browser.js',import.meta.url),'utf8');
test('a sample replacement does not receive the old occupied-slot rename draft',async({page})=>{
 const point='    setFixtureSampleName(id,name){';
 expect(baseline).toContain(point);
 await page.route('https://cdnjs.cloudflare.com/**',r=>r.abort());
 await page.addInitScript({content:baseline.replace(point,`
   replaceFixtureSample(id,name){
     const sample=samples.get(id);
     sample.name=name;
     sample.data=Uint8Array.from(sample.data,byte=>byte^0x5a);
     sample.meta={...sample.meta,name};
     emitLater(eventFrame(concat(
       [${TE_SYSEX_FILE_EVENT_FILE_UPDATED},...be16(sample.id),...be16(1000),...be32(sample.data.length)],
       enc.encode(name),[0]
     )));
   },
 `+point)});
 await page.goto('/');
 await expect(page.locator('#status-bar')).toHaveText('Ready to process files');
 await page.locator('#my-ep-icon').click();
 await expect(page.locator('#ep133-status')).toHaveText('SYNCED · 2 SAMPLES',{timeout:12000});
 await expect(page.locator('#ep133-global-progress')).toBeHidden();
 const input=page.locator('[data-slot="7"] [data-name-input]');
 await expect(input).toHaveValue('kick808');
 await input.dblclick();
 await expect(input).toBeEditable();
 await input.fill('Old draft');
 const from=await page.evaluate(()=>{
   const from=window.__fakeEp.requestLog.length;
   window.__fakeEp.replaceFixtureSample(7,'New occupant');
   return from;
 });
 // No Enter, click-away, or manual blur. An observed occupant replacement
 // should discard the old draft rather than let a rerender auto-save it.
 await expect(input).not.toBeEditable({timeout:20000});
 const result=await page.evaluate(from=>({
   name:window.__fakeEp.snapshot().find(x=>x.id===7)?.meta?.name,
   sets:window.__fakeEp.requestLog.slice(from).filter(r=>r.command===5&&r.sub===7&&r.type===1)
 }),from);
 console.log('ordinary replacement without manual commit',JSON.stringify(result));
 expect(result).toEqual({name:'New occupant',sets:[]});
});
