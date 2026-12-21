import{test,expect}from '@playwright/test';
import{readFile}from 'node:fs/promises';
import{
  TE_SYSEX_FILE,TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_GET,
  TE_SYSEX_FILE_METADATA_SET,TE_SYSEX_FILE_METADATA_SET_PAGED,
  TE_SYSEX_FILE_PUT,TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE_MOVED
}from '../../js/ep133/constants.js';

const fixture=await readFile(new URL('./fake-ep-browser.js',import.meta.url),'utf8');
const numberTabs=['001–099','100–199','200–299','300–399','400–499','500–599','600–699','700–799','800–899','900–999'];
const open=async(page,sku,tabs,os='2.5.1')=>{
  const identity="sku='TE032AS001',osVersion='2.5.1'";
  expect(fixture).toContain(identity);
  await page.addInitScript({content:fixture.replace(identity,"sku='"+sku+"',osVersion='"+os+"'")});
  await page.goto('/');
  if(tabs!==undefined)await page.evaluate(value=>window.__fakeEp.setSampleTabs(value),tabs);
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
  await expect(page.locator('#ep133-status')).not.toContainText('LOADING');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
};
for(const [sku,tabs,names,os] of [
  ['TE032AS001',undefined,numberTabs],
  ['TE032AS005',[{name:'bad',range:[7,1]}],['DRUMS','PHRASES','INSTR','ONE SHOT','SFX','USER'],'1.5'],
  ['TE032AS005',undefined,numberTabs,'1.0.3'],
  ['TE032AS006',[{name:'bad',range:[7,1]}],numberTabs]
])test(sku+' '+(os||'2.5.1')+' uses its own library navigation when folder tabs are absent or invalid',async({page})=>{
  await open(page,sku,tabs,os);
  const banks=page.locator('#ep133-sample-tabs button');
  await expect(banks).toHaveText(names);
  if(sku==='TE032AS005'){
    await banks.last().click();
    const slots=page.locator('#ep133-sample-list [data-slot]');
    await expect(slots.first()).toHaveAttribute('data-slot',os==='1.5'?'221':'900');
    await expect(slots.last()).toHaveAttribute('data-slot','999');
  }
});
test('Medieval reported banks take priority on an older firmware',async({page})=>{
  await open(page,'TE032AS005',[{name:'Reported by device',range:[1,999]}],'1.0.3');
  await expect(page.locator('#ep133-sample-tabs button')).toHaveText(['Reported by device']);
});
test('K.O. II 2.6.1 without device tabs retains high slot navigation without assigning names',async({page})=>{
  await open(page,'TE032AS001',[],'2.6.1');
  await expect(page.locator('#ep133-sample-tabs button')).toHaveText(numberTabs);
  await page.getByRole('button',{name:'900–999',exact:true}).click();
  await expect(page.locator('[data-slot="900"]')).toBeVisible();
  await expect(page.locator('[data-slot="999"]')).toHaveCount(1);
  await expect(page.locator('[data-slot="7"]')).toHaveCount(0);
});

test('Riddim 2.6.1 without device banks can reach slots 900 and 999 directly',async({page})=>{
  await open(page,'TE032AS006',undefined,'2.6.1');
  await page.getByRole('button',{name:'900–999',exact:true}).click();
  await expect(page.locator('[data-slot="900"]')).toBeVisible();
  await expect(page.locator('[data-slot="7"]')).toHaveCount(0);
  await expect(page.locator('[data-slot="999"]')).toHaveCount(1);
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

// Synthetic names only: these cases establish metadata precedence, not factory layouts or HIL.
for(const [sku,os,label,secondStart] of [
  ['TE032AS001','2.6.1','Synthetic KO',500],
  ['TE032AS006','2.6.1','Synthetic Riddim',700],
  ['TE032AS006','2.5.1','Synthetic earlier Riddim',800]
])test(sku+' OS '+os+' uses the attached folder tabs on connect',async({page})=>{
  await open(page,sku,[{name:label,range:[1,secondStart-1]},{name:'Synthetic second bank',range:[secondStart,999]}],os);
  const tabs=page.locator('#ep133-sample-tabs button');
  await expect(tabs).toHaveText([label,'Synthetic second bank']);
  await tabs.nth(1).click();
  await expect(page.locator('#ep133-sample-list [data-slot]').first()).toHaveAttribute('data-slot',String(secondStart));
  const requestLog=await page.evaluate(()=>window.__fakeEp.requestLog);
  const fileRequests=requestLog.filter(request=>request.command===TE_SYSEX_FILE);
  expect(fileRequests.some(({sub,type,raw})=>sub===TE_SYSEX_FILE_METADATA&&
    type===TE_SYSEX_FILE_METADATA_GET&&raw.length===6&&((raw[2]<<8)|raw[3])===1000&&raw[4]===0&&raw[5]===0)).toBe(true);
  expect(fileRequests.filter(({sub,type})=>[TE_SYSEX_FILE_PUT,TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE_MOVED].includes(sub)||
    (sub===TE_SYSEX_FILE_METADATA&&[TE_SYSEX_FILE_METADATA_SET,TE_SYSEX_FILE_METADATA_SET_PAGED].includes(type)))).toEqual([]);
});

test('a partial Riddim device bank keeps its caption and all unlisted slots remain navigable',async({page})=>{
  await open(page,'TE032AS006',[{name:'Named by device',range:[100,199]}],'2.6.1');
  const buttons=page.locator('#ep133-sample-tabs button');
  await expect(buttons).toHaveText(['Named by device','001–099','200–999']);
  await page.getByRole('button',{name:'001–099',exact:true}).click();
  await page.locator('[data-slot="7"] .ep133-sample-number').click();
  await expect(page.locator('[data-slot="7"]')).toHaveClass(/selected/);
  await page.getByRole('button',{name:'200–999',exact:true}).click();
  await expect(page.locator('[data-slot="999"]')).toHaveCount(1);
});

test('a live bank reorder keeps the selected sample visible on Riddim',async({page})=>{
  await open(page,'TE032AS006',[{name:'Early',range:[1,99]},{name:'Late',range:[100,999]}],'2.6.1');
  await page.locator('[data-slot="7"] .ep133-sample-number').click({modifiers:['Control']});
  await expect(page.locator('[data-slot="7"]')).toHaveClass(/selected/);
  const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.evaluate(()=>window.__fakeEp.setSampleTabs(
    [{name:'Late',range:[100,999]},{name:'Renamed early',range:[1,99]}],{announce:true}
  ));
  const tabs=page.locator('#ep133-sample-tabs button');
  await expect(tabs).toHaveText(['Late','Renamed early']);
  await expect(tabs.nth(1)).toHaveClass(/selected/);
  await expect(page.locator('[data-slot="7"]')).toHaveClass(/selected/);
  const requestLog=await page.evaluate(index=>window.__fakeEp.requestLog.slice(index),start);
  expect(requestLog.filter(({command})=>command===TE_SYSEX_FILE)).toEqual([]);
});

test('leaving global search returns to the bank containing the selected sample',async({page})=>{
  await open(page,'TE032AS006',undefined,'2.6.1');
  const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  const search=page.locator('#ep133-sample-search');
  const selected=page.locator('[data-slot="7"]');
  const actualBank=page.getByRole('button',{name:'001–099',exact:true});
  const otherBank=page.getByRole('button',{name:'100–199',exact:true});
  for(const clear of [
    ()=>search.press('Escape'),
    ()=>page.locator('#ep133-search-clear').click(),
    ()=>search.fill('')
  ]){
    await search.fill('kick808');
    await search.press('ArrowDown');
    await expect(selected).toHaveClass(/\bselected\b/);
    // Changing bank with no local hit leaves the global result selected.
    await otherBank.click();
    await expect(otherBank).toHaveClass(/\bselected\b/);
    await expect(selected).toHaveClass(/\bselected\b/);
    await clear();
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused();
    await expect(actualBank).toHaveClass(/\bselected\b/);
    await expect(selected).toHaveClass(/\bselected\b/);
    await expect(selected).toBeInViewport();
    await expect(page.locator('#ep133-search-count')).toBeHidden();
  }
  const requests=await page.evaluate(index=>window.__fakeEp.requestLog.slice(index),start);
  expect(requests.filter(({command})=>command===TE_SYSEX_FILE)).toEqual([]);
});
