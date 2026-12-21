import{test,expect}from '@playwright/test';
import{fileURLToPath}from 'node:url';
import{TE_SYSEX_FILE,TE_SYSEX_FILE_MOVED}from '../../js/ep133/constants.js';

test('a delayed native drag hover cannot select a different bank after a live reorder',async({page})=>{
  await page.addInitScript({path:fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url))});
  await page.goto('/');
  await page.evaluate(()=>window.__fakeEp.setSampleTabs([
    {name:'Source bank',range:[1,99]},{name:'Hovered bank',range:[100,199]},{name:'Different bank',range:[200,999]}
  ]));
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  const source=page.locator('[data-slot="7"]');
  await expect(source).toHaveAttribute('draggable','true');
  const buttons=page.locator('#ep133-sample-tabs button');
  const selected=page.locator('#ep133-sample-tabs button.selected');
  await expect(buttons).toHaveText(['Source bank','Hovered bank','Different bank']);
  const start=await page.evaluate(()=>{
    const set=window.setTimeout.bind(window),clear=window.clearTimeout.bind(window);
    const pending=new Map();
    let nextId=-1;
    window.setTimeout=(fn,delay,...args)=>{
      if(delay!==220||!document.querySelector('.drag-switch-pending'))return set(fn,delay,...args);
      const id=nextId--;
      pending.set(id,()=>fn(...args));
      return id;
    };
    window.clearTimeout=id=>pending.delete(id)||clear(id);
    window.releaseBankHover=()=>{
      for(const [id,callback] of pending){
        pending.delete(id);
        callback();
      }
    };
    return window.__fakeEp.requestLog.length;
  });
  const from=await source.boundingBox();
  const target=await buttons.nth(1).boundingBox();
  await page.mouse.move(from.x+60,from.y+from.height/2);
  await page.mouse.down();
  await page.mouse.move(target.x+target.width/2,target.y+target.height/2,{steps:18});
  await expect(buttons.nth(1)).toHaveClass(/drag-switch-pending/);
  await page.evaluate(()=>window.__fakeEp.setSampleTabs([
    {name:'Source bank',range:[1,99]},{name:'Different bank',range:[200,999]},{name:'Hovered bank',range:[100,199]}
  ],{announce:true}));
  await expect(buttons).toHaveText(['Source bank','Different bank','Hovered bank']);
  await expect(selected).toHaveText('Source bank');
  await page.evaluate(()=>window.releaseBankHover());
  await expect(selected).toHaveText('Source bank');
  await page.mouse.up();
  expect(await page.evaluate(({start,file,move})=>window.__fakeEp.requestLog.slice(start)
    .filter(r=>r.command===file&&r.sub===move),{start,file:TE_SYSEX_FILE,move:TE_SYSEX_FILE_MOVED})).toEqual([]);
});
