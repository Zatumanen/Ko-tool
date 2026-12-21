import {test,expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';

test('sample controls and selected slot stay inside My EP when banks receive focus',async({page})=>{
  await page.setViewportSize({width:1061,height:626});
  await page.addInitScript({path:fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url))});
  await page.goto('/');
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  const tabs=page.locator('#ep133-sample-tabs button');
  const memory=page.locator('#ep133-samples-panel .ep133-sample-memory');
  await expect(page.locator('#ep133-sample-waveform')).toBeVisible();
  for(const [width,height] of [[1061,626],[540,680],[390,844],[1366,768]]){
    await page.setViewportSize({width,height});
    await tabs.last().click();
    await page.locator('#ep133-sample-search').focus();
    await tabs.first().click();
    await page.locator('[data-slot="7"] .ep133-sample-number').click();
    await expect(page.locator('[data-download-row="7"]')).toBeVisible();
    const problems=await memory.evaluate(box=>{
      const errors=[];
      const bounds=box.getBoundingClientRect();
      if(box.scrollLeft||box.scrollWidth>box.clientWidth+1)errors.push('horizontal overflow');
      const controls=[...box.querySelectorAll('.ep133-sample-nav > *, .ep133-sample-tab, [data-slot="7"] > *')];
      for(const el of controls){
        const r=el.getBoundingClientRect();
        if(!r.width||r.left<bounds.left-1||r.right>bounds.right+1||r.bottom>bounds.bottom+1||
          r.top<bounds.top-1||r.right>innerWidth+1||r.bottom>innerHeight+1)
          errors.push(el.id||el.className);
      }
      const rate=box.querySelector('[data-slot="7"] .ep133-sample-rate');
      const actions=box.querySelector('[data-slot="7"] .ep133-row-actions');
      if(rate.getBoundingClientRect().right>actions.getBoundingClientRect().left+1)errors.push('rate covered');
      return errors;
    });
    expect(problems,'viewport '+width+'x'+height).toEqual([]);
  }
});
