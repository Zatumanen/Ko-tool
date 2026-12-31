import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_DELETED} from '../../js/ep133/constants.js';

// Fake EP only: a valid INFO response may precede a later deletion event,
// with the earlier METADATA_GET response arriving after that event.
test('a held older FILE_UPDATED cannot resurrect a slot deleted on Fake EP',async({page})=>{
  const fake=await readFile(new URL('./fake-ep-browser.js',import.meta.url),'utf8');
  const apiEntry='    setFixtureSampleName(id,name){';
  const metadataReply='      emitLater(response(request,concat(be16(0),enc.encode(JSON.stringify(meta)),[0])));return;';
  expect(fake).toContain(apiEntry);expect(fake).toContain(metadataReply);
  await page.addInitScript({content:fake.replace(metadataReply,`
      const reply=response(request,concat(be16(0),enc.encode(JSON.stringify(meta)),[0]));
      if(window.__holdEventMetadata===id){window.__holdEventMetadata=null;window.__releaseEventMetadata=()=>emitLater(reply);return;}
      emitLater(reply);return;
    `).replace(apiEntry,`
    notifyFixtureUpdate(id){const sample=samples.get(id);emitLater(eventFrame(concat(
      [${TE_SYSEX_FILE_EVENT_FILE_UPDATED},...be16(id),...be16(1000),...be32(sample.data.length)],enc.encode(sample.name),[0]
    )));},
    deleteFixtureAndNotify(id){samples.delete(id);emitLater(eventFrame(Uint8Array.from([${TE_SYSEX_FILE_EVENT_FILE_DELETED},...be16(id)])));},
    `+apiEntry)});
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.goto('/');await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toHaveText('SYNCED · 2 SAMPLES',{timeout:15000});
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  const row=page.locator('[data-slot="7"]');await expect(row).toHaveClass(/occupied/);
  await page.evaluate(()=>{window.__holdEventMetadata=7;window.__fakeEp.notifyFixtureUpdate(7);});
  await expect.poll(()=>page.evaluate(()=>!!window.__releaseEventMetadata)).toBe(true);
  await page.evaluate(()=>window.__fakeEp.deleteFixtureAndNotify(7));
  await expect(row).toHaveClass(/empty/);
  await page.evaluate(()=>window.__releaseEventMetadata());
  await expect.poll(()=>page.evaluate(async()=>{
    const {getFileOperationCoordinatorState}=await import('/js/ep133/filesystem.js?v=20261001-1');
    return getFileOperationCoordinatorState().state;
  })).toBe('idle');
  await expect(row).toHaveClass(/empty/);
  await expect(page.locator('#ep133-sample-count')).toHaveText('1');
});
