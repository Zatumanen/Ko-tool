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
    for(const action of await page.locator('[data-slot="7"] .ep133-row-actions button').all()){
      const rect=await action.boundingBox();
      expect(Math.min(rect.width,rect.height),"UX-14").toBeGreaterThanOrEqual(24);
      await action.click({trial:true});
    }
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

for(const [icon,selector] of [
  ['#my-ep-icon','.my-ep-window'],
  ['#fx-mic-icon','#fx-mic-window'],
  ['#sequencer-icon','#sequencer-window']
]){
  test(selector+' remains reachable when the viewport shrinks after dragging',async({page})=>{
    await page.setViewportSize({width:1440,height:900});
    await page.addInitScript({path:fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url))});
    await page.goto('/');
    await page.locator(icon).click();
    const win=page.locator(selector);
    const bar=win.locator('.title-bar').first();
    await expect(bar).toBeVisible();
    if(icon==='#my-ep-icon')await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
    const rect=await bar.boundingBox();
    await page.mouse.move(rect.x+12,rect.y+10);
    await page.mouse.down();
    await page.mouse.move(1200,650,{steps:6});
    await page.mouse.up();
    await expect.poll(()=>win.evaluate(el=>el.style.position)).toBe('fixed');
    for(const [width,height] of [[1061,626],[540,680],[390,844]]){
      await page.setViewportSize({width,height});
      await expect.poll(()=>bar.evaluate(el=>{
        const r=el.getBoundingClientRect();
        return r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1;
      })).toBe(true);
      await expect(bar.locator('button').last()).toBeInViewport({ratio:0.98});
    }
  });
}

test('converter and Visuals keep their controls reachable at compact desktop widths',async({page})=>{
  await page.goto('/');
  await page.locator('#visuals-icon').click();
  const dock=page.locator('.vis-dock');
  await expect(dock).toBeVisible();
  for(const [width,height] of [[1061,626],[540,680],[390,844]]){
    await page.setViewportSize({width,height});
    await expect(page.locator('#main-window .title-bar').first()).toBeInViewport({ratio:0.98});
    await expect(dock).toBeInViewport({ratio:0.98});
    const toolbar=dock.locator('.vis-toolbar');
    await expect(toolbar).toBeVisible();
    expect(await toolbar.evaluate(el=>el.scrollWidth<=el.clientWidth+1||
      ['auto','scroll'].includes(getComputedStyle(el).overflowX))).toBe(true);
  }
});

test('UX-06 both ends of the Projects list fit below the compact toolbar',async({page})=>{
  await page.setViewportSize({width:1061,height:626});
  await page.addInitScript({path:fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url))});
  await page.goto('/');
  await page.evaluate(()=>window.__fakeEp.seedProjects(9));
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
  await page.locator('#ep133-view-projects').click();
  const rows=page.locator('.ep-project-row');
  await expect(rows).toHaveCount(9);
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await page.setViewportSize({width:707,height:417});
  for(const row of [rows.last(),rows.first()]){
    await row.scrollIntoViewIfNeeded();
    await expect(row).toBeInViewport({ratio:.98});
    await row.click();
    await expect(row).toHaveClass(/selected/);
    await expect(page.locator('#ep133-global-progress')).toBeHidden();
  }
});
