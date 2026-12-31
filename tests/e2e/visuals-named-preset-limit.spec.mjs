import {test,expect} from '@playwright/test';

test('saving a 31st Visuals preset cannot evict an existing layout',async({page})=>{
  await page.goto('/');
  const key='ko-tool-visuals-presets-v1';
  const original=await page.evaluate(async key=>{
    const {makePreset}=await import('/js/visuals/layout.js');
    const original=Array.from({length:30},(_,i)=>({name:'Studio '+(i+1),layout:makePreset('Mixing')}));
    localStorage.setItem(key,JSON.stringify(original));
    return original;
  },key);
  await page.locator('#visuals-icon').click();
  await page.locator('[data-preset]').selectOption('Live');
  const current=()=>page.evaluate(k=>JSON.parse(localStorage.getItem(k)),key);
  const save=async name=>{
    page.once('dialog',dialog=>dialog.accept(name));
    await page.locator('.vis-toolbar [data-action="save"]').click();
  };
  await save('Another layout');
  expect(await current()).toEqual(original);
  await expect(page.locator('[data-audio-status]')).toContainText('30');
  await expect(page.locator('[data-preset]')).toHaveValue('Live');

  // Explicitly naming a preset still lets the owner update only that layout at capacity.
  await save('Studio 2');
  const updated=await current();
  expect(updated).toHaveLength(30);
  expect(updated.filter(p=>p.name!=='Studio 2')).toEqual(original.filter(p=>p.name!=='Studio 2'));
  expect(updated.find(p=>p.name==='Studio 2').layout.visible).toEqual(['waveform','spectrum','spectrogram','oscilloscope','output']);
  await page.reload();await page.locator('#visuals-icon').click();
  await page.locator('[data-preset]').selectOption('Studio 1');
  await expect(page.locator('.vis-meter')).toHaveCount(6);
  await page.locator('[data-preset]').selectOption('Studio 2');
  await expect(page.locator('.vis-meter')).toHaveCount(5);
});

const key='ko-tool-visuals-presets-v1';
async function seedPresets(page,count,extra=[]){
 await page.goto('/');
 return page.evaluate(async({key,count,extra})=>{
  const {makePreset}=await import('/js/visuals/layout.js');
  const records=[...Array.from({length:count},(_,i)=>({name:'Studio '+(i+1),layout:makePreset('Mixing')})),...extra.map(name=>({name,layout:makePreset('Live')}))];
  localStorage.setItem(key,JSON.stringify(records));
  return records;
 },{key,count,extra});
}
const readPresets=page=>page.evaluate(key=>JSON.parse(localStorage.getItem(key)),key);
const saveNamed=async(page,name)=>{
 page.once('dialog',dialog=>dialog.accept(name));
 await page.locator('.vis-toolbar [data-action="save"]').click();
};

test('pre-existing over-limit presets are all visible and survive a targeted edit',async({page})=>{
 const original=await seedPresets(page,31);
 await page.locator('#visuals-icon').click();
 await expect(page.locator('[data-preset] option')).toHaveCount(36);
 await page.locator('[data-preset]').selectOption({label:'Studio 31'});
 await expect(page.locator('.vis-meter')).toHaveCount(6);
 await page.locator('[data-preset]').selectOption('Live');
 await saveNamed(page,'New preset');
 expect(await readPresets(page)).toEqual(original);
 await saveNamed(page,'Studio 2');
 const updated=await readPresets(page);
 expect(updated).toHaveLength(31);
 expect(updated.filter(p=>p.name!=='Studio 2')).toEqual(original.filter(p=>p.name!=='Studio 2'));
 expect(updated.find(p=>p.name==='Studio 2').layout.visible).toEqual(['waveform','spectrum','spectrogram','oscilloscope','output']);
 await page.locator('[data-preset]').selectOption({label:'Studio 31'});
 await page.locator('.vis-toolbar [data-action="delete"]').click();
 expect(await readPresets(page)).toEqual(updated.filter(p=>p.name!=='Studio 31'));
});

test('a stale second tab cannot overwrite another tab’s newly saved 30th preset',async({page,context})=>{
 const original=await seedPresets(page,29);
 const other=await context.newPage();await other.goto('/');
 for(const tab of [page,other])await tab.locator('#visuals-icon').click();
 await page.locator('[data-preset]').selectOption('Live');
 await other.locator('[data-preset]').selectOption('Beatmaking');
 await saveNamed(page,'Tab A');
 const stored=await readPresets(page);
 expect(stored).toHaveLength(30);
 expect(stored.slice(0,29)).toEqual(original);
 await saveNamed(other,'Tab B');
 expect(await readPresets(page)).toEqual(stored);
 await expect(other.locator('[data-audio-status]')).toContainText('другой вкладке');
 await expect(other.locator('[data-preset] option', {hasText:'Tab A'})).toHaveCount(1);
 await expect(other.locator('.vis-meter')).toHaveCount(5);
 await saveNamed(other,'Tab B');
 expect(await readPresets(page)).toEqual(stored);
 await expect(other.locator('[data-audio-status]')).toContainText('30');
 await other.close();
});

test('a stale tab cannot delete a preset modified in another tab without a new selection',async({page,context})=>{
 await seedPresets(page,1);
 const other=await context.newPage();await other.goto('/');
 for(const tab of [page,other]){
  await tab.locator('#visuals-icon').click();
  await tab.locator('[data-preset]').selectOption({label:'Studio 1'});
 }
 await page.locator('[data-preset]').selectOption('Live');
 await saveNamed(page,'Studio 1');
 const stored=await readPresets(page);
 await other.locator('.vis-toolbar [data-action="delete"]').click();
 expect(await readPresets(page)).toEqual(stored);
 await expect(other.locator('[data-audio-status]')).toContainText('другой вкладке');
 await expect(other.locator('.vis-meter')).toHaveCount(6);
 await other.locator('[data-preset]').selectOption({label:'Studio 1'});
 await expect(other.locator('.vis-meter')).toHaveCount(5);
 await other.locator('.vis-toolbar [data-action="delete"]').click();
 expect(await readPresets(page)).toEqual([]);
 await other.close();
});

test('the working-layout sentinel cannot be created as a named preset',async({page})=>{
 await seedPresets(page,0);
 await page.locator('#visuals-icon').click();
 await saveNamed(page,'Custom');
 expect(await readPresets(page)).toEqual([]);
 await expect(page.locator('[data-audio-status]')).toContainText('имя пресета');
});

test('an existing named Custom is separate from the working layout and can be safely deleted',async({page})=>{
 const original=await seedPresets(page,1,['Custom']);
 await page.locator('#visuals-icon').click();
 await expect(page.locator('[data-preset] option',{hasText:'Custom'})).toHaveCount(1);
 const option=page.locator('[data-preset] option',{hasText:'Custom'});
 const value=await option.getAttribute('value');
 expect(value).not.toBe('Custom');
 await page.locator('[data-preset]').selectOption(value);
 await expect(page.locator('.vis-meter')).toHaveCount(5);
 await page.locator('.vis-toolbar [data-action="delete"]').click();
 expect(await readPresets(page)).toEqual(original.filter(p=>p.name!=='Custom'));
 await expect(page.locator('.vis-meter')).toHaveCount(5);
});

test('a preset storage quota failure neither changes the current layout nor discards saved presets',async({page})=>{
 const original=await seedPresets(page,1);
 await page.locator('#visuals-icon').click();
 await page.locator('[data-preset]').selectOption('Live');
 await page.evaluate(key=>{
  const set=Storage.prototype.setItem;
  Storage.prototype.setItem=function(name,value){
   if(name===key)throw new DOMException('Quota','QuotaExceededError');
   return set.call(this,name,value);
  };
 },key);
 await saveNamed(page,'Studio 1');
 expect(await readPresets(page)).toEqual(original);
 await expect(page.locator('[data-audio-status]')).toContainText('Не удалось сохранить');
 await expect(page.locator('.vis-meter')).toHaveCount(5);
});

test('selecting the working-layout sentinel clears the named delete target',async({page})=>{
 const original=await seedPresets(page,1);
 await page.locator('#visuals-icon').click();
 const select=page.locator('[data-preset]');
 const del=page.locator('.vis-toolbar [data-action="delete"]');
 await select.selectOption({label:'Studio 1'});
 await expect(del).toBeEnabled();
 const meters=await page.locator('.vis-meter').evaluateAll(nodes=>nodes.map(node=>node.dataset.meter));
 await select.selectOption('Custom');
 await expect(select).toHaveValue('Custom');
 expect(await page.locator('.vis-meter').evaluateAll(nodes=>nodes.map(node=>node.dataset.meter))).toEqual(meters);
 // A real pointer gesture on the former DEL target must not delete the named layout.
 await del.scrollIntoViewIfNeeded();
 const box=await del.boundingBox();
 await page.mouse.click(box.x+box.width/2,box.y+box.height/2);
 expect(await readPresets(page)).toEqual(original);
 await expect(del).toBeDisabled();
 // The controller must also refuse a stale event regardless of button presentation.
 await del.dispatchEvent('click');
 expect(await readPresets(page)).toEqual(original);
 await expect(select).toHaveValue('Custom');
 await expect(page.locator('.vis-meter')).toHaveCount(meters.length);
 await select.selectOption('Balanced');
 await expect(del).toBeDisabled();
 await select.selectOption({label:'Studio 1'});
 await expect(del).toBeEnabled();
});
