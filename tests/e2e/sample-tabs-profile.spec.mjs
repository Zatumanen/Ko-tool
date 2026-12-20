import{test,expect}from '@playwright/test';
import{readFile}from 'node:fs/promises';

const fixture=await readFile(new URL('./fake-ep-browser.js',import.meta.url),'utf8');
const open=async(page,sku,tabs)=>{
  await page.addInitScript({content:fixture.replace("sku='TE032AS001'","sku='"+sku+"'")});
  await page.goto('/');
  if(tabs!==undefined)await page.evaluate(value=>window.__fakeEp.setSampleTabs(value),tabs);
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
  await expect(page.locator('#ep133-status')).not.toContainText('LOADING');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
};
for(const [sku,tabs,names] of [
  ['TE032AS001',undefined,['KICK','SNARE','CYMB','PERC','BASS','MELOD','LOOP','USER 1','USER 2','SFX']],
  ['TE032AS005',[{name:'bad',range:[7,1]}],['DRUMS','PHRASES','INSTR','ONE SHOT','SFX','USER']],
  ['TE032AS006',[{name:'bad',range:[7,1]}],['SAMPLES']]
])test(sku+' uses its own library navigation when folder tabs are absent or invalid',async({page})=>{
  await open(page,sku,tabs);
  await expect(page.locator('#ep133-sample-tabs button')).toHaveText(names);
});
test('custom device groups keep their navigation, search and selection',async({page})=>{
  await open(page,'TE032AS001',[{name:'High',range:[100,999]},{name:'Low',range:[1,99]}]);
  const buttons=page.locator('#ep133-sample-tabs button');
  await expect(buttons).toHaveText(['High','Low']);
  await buttons.nth(1).click();
  await expect(page.locator('[data-slot="7"]')).toBeVisible();
  await page.locator('#ep133-sample-search').fill('kick808');
  await page.locator('[data-slot="7"]').click({modifiers:['Control']});
  await expect(page.locator('[data-slot="7"]')).toHaveClass(/selected/);
});
