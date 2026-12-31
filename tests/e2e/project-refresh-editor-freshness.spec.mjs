import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';

test('a failed manual project-list refresh retires the old editor and legacy Sequencer until a fresh read',async({page})=>{
  const fake=await readFile(new URL('./fake-ep-browser.js',import.meta.url),'utf8');
  const target='      const page=u16(raw,1),node=u16(raw,3);';
  expect(fake).toContain(target);
  await page.addInitScript({content:fake.replace(target,target+`
    if(node===2000&&window.__rejectProjectList){emitLater(response(request,enc.encode('project list unavailable\\0'),3));return;}
  `)});
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.goto('/');await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:15000});
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await page.locator('#ep133-view-projects').click();
  await expect(page.locator('[data-project="02"]')).toBeVisible({timeout:15000});
  await page.locator('[data-project="02"]').click();
  const editor=page.locator('#ep133-project-edit'),sequencer=page.locator('#ep133-project-sequencer');
  await expect(editor).toBeEnabled();await expect(sequencer).toBeEnabled();
  const start=await page.evaluate(()=>{window.__rejectProjectList=true;return window.__fakeEp.requestLog.length;});
  await page.locator('#ep133-project-refresh').click();
  await expect(page.locator('#ep133-project-inspector')).toContainText('COULD NOT READ PROJECTS');
  await expect(editor).toBeDisabled();await expect(sequencer).toBeDisabled();
  await expect(page.locator('[data-project="02"]')).toHaveCount(0);
  expect(await page.evaluate(index=>window.__fakeEp.requestLog.slice(index).filter(entry=>entry.command===5&&[2,6,12].includes(entry.sub)),start)).toEqual([]);
  await page.locator('#error-ok').click();
  await page.evaluate(()=>{window.__rejectProjectList=false;});await page.locator('#ep133-project-refresh').click();
  await expect(page.locator('[data-project="02"]')).toBeVisible({timeout:15000});
  await page.locator('[data-project="02"]').click();
  await expect(editor).toBeEnabled();await expect(sequencer).toBeEnabled();
});

async function setupPendingAutoList(page){
  const fake=await readFile(new URL('./fake-ep-browser.js',import.meta.url),'utf8');
  const target='      const page=u16(raw,1),node=u16(raw,3);';expect(fake).toContain(target);
  await page.addInitScript({content:fake.replace(target,target+`
    if(node===2000&&window.__holdProjectList&&page===0){
      window.__holdProjectList=false;
      window.__releaseProjectList=mode=>{
        if(mode==='error')emitLater(response(request,enc.encode('fixture list unavailable\\0'),3));
        else emitLater(response(request,concat(be16(page),...[...projects.values()].filter(p=>p.id!==3002).map(p=>listEntry(p.id,CAP.DIR|CAP.READ,p.data.length,p.name)))));
      };return;
    }
  `)});
  await page.addInitScript(()=>{
    const old=window.setInterval.bind(window);window.setInterval=(callback,delay,...args)=>{
      if(delay===20000){window.__triggerFixturePoll=()=>callback(...args);return old(()=>{},delay);}
      return old(callback,delay,...args);
    };
  });
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.goto('/');await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:15000});
  await expect(page.locator('#ep133-global-progress')).toBeHidden();await page.locator('#ep133-view-projects').click();
  await expect(page.locator('[data-project="02"]')).toBeVisible({timeout:15000});await page.locator('[data-project="02"]').click();
  await expect(page.locator('#ep133-project-edit')).toBeEnabled();await page.locator('#ep133-project-auto-refresh').click();
  await page.evaluate(()=>{window.__holdProjectList=true;window.__triggerFixturePoll();});
  await expect.poll(()=>page.evaluate(()=>typeof window.__releaseProjectList)).toBe('function');
}

test('manual Refresh requested during a held AUTO list is explicitly queued and actually runs',async({page})=>{
  await setupPendingAutoList(page);
  const edit=page.locator('#ep133-project-edit'),seq=page.locator('#ep133-project-sequencer'),refresh=page.locator('#ep133-project-refresh');
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await refresh.click();await expect(refresh).toHaveText('REFRESH QUEUED');
  await expect(edit).toBeDisabled();await expect(seq).toBeDisabled();
  await page.evaluate(()=>window.__releaseProjectList('error'));
  await expect(refresh).toHaveText('REFRESH');await expect(edit).toBeEnabled({timeout:15000});
  await expect(seq).toBeEnabled();await expect(page.locator('#ep133-project-inspector')).toContainText('P02');
  expect(await page.evaluate(()=>window.__fakeEp.requestLog.length)).toBeGreaterThan(before);
});
test('held AUTO list blocks new edit entry; its authoritative removal retires old project controls even if AUTO stops',async({page})=>{
  await setupPendingAutoList(page);
  const edit=page.locator('#ep133-project-edit'),seq=page.locator('#ep133-project-sequencer');
  await expect(edit).toBeDisabled();await expect(seq).toBeDisabled();
  await expect(page.locator('#ep133-project-editor-dialog')).toBeHidden();
  await page.locator('#ep133-project-auto-refresh').click();
  await page.evaluate(()=>window.__releaseProjectList('missing'));
  await expect(page.locator('[data-project="02"]')).toHaveCount(0);
  await expect(page.locator('#ep133-project-inspector')).toContainText('NO LONGER AVAILABLE');
  await expect(edit).toBeDisabled();await expect(seq).toBeDisabled();
  await expect(page.locator('#ep133-project-editor-dialog')).toBeHidden();
});

test('an already open unsaved project draft is not discarded by AUTO or a manual Refresh intent',async({page})=>{
  const fake=await readFile(new URL('./fake-ep-browser.js',import.meta.url),'utf8');await page.addInitScript({content:fake});
  await page.addInitScript(()=>{
    const old=window.setInterval.bind(window);window.setInterval=(callback,delay,...args)=>{
      if(delay===20000){window.__triggerFixturePoll=()=>callback(...args);return old(()=>{},delay);}
      return old(callback,delay,...args);
    };
  });
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.goto('/');await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:15000});
  await expect(page.locator('#ep133-global-progress')).toBeHidden();await page.locator('#ep133-view-projects').click();
  await expect(page.locator('[data-project="02"]')).toBeVisible({timeout:15000});await page.locator('[data-project="02"]').click();
  await expect(page.locator('#ep133-project-edit')).toBeEnabled();await page.locator('#ep133-project-auto-refresh').click();
  await page.locator('#ep133-project-edit').click();const draft=page.locator('#ep133-project-editor-dialog');
  await expect(draft).toBeVisible();const bpm=draft.locator('[data-editor-bpm]');await bpm.fill('141');
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  // AUTO already enabled before the modal opened. The explicit event also
  // reaches the controller if issued by keyboard/programmatic integration.
  await page.evaluate(()=>{window.__triggerFixturePoll();document.querySelector('#ep133-project-refresh').click();});
  await expect(draft).toBeVisible();await expect(bpm).toHaveValue('141');
  await expect(page.locator('#ep133-project-editor-save')).toBeEnabled();
  await expect(page.locator('#ep133-status')).toContainText('FINISH OR CANCEL THE OPEN EDITOR');
  expect(await page.evaluate(()=>window.__fakeEp.requestLog.length)).toBe(before);
});
