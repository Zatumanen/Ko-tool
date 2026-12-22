import{test,expect}from '@playwright/test';
import path from 'node:path';
import{readFile}from 'node:fs/promises';
import{parseWavAudioMeta}from '../../js/ep133/audio.js';
import{fileURLToPath}from 'node:url';

const here=path.dirname(fileURLToPath(import.meta.url));
const fakeEpScript=path.join(here,'fake-ep-browser.js');

const openMyEp=async(page,sampleName)=>{
  await page.addInitScript({path:fakeEpScript});
  await page.goto('/');
  if(sampleName)await page.evaluate(name=>window.__fakeEp.setFixtureSampleName(7,name),sampleName);
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-browser')).toHaveAttribute('aria-hidden','false');
  await expect.poll(()=>page.evaluate(()=>{
    const status=document.querySelector('#ep133-status')?.textContent||'';
    const overlay=document.querySelector('#ep133-connection-overlay')?.textContent||'';
    return status.startsWith('SYNCED ·')&&!status.includes('LOADING')&&overlay===''?'SYNCED':status+'|'+overlay;
  }),{timeout:7000}).toBe('SYNCED');
  await expect(page.locator('.ep133-sample-row.occupied')).toHaveCount(2);
};

const mutationRequests=entries=>entries.filter(entry=>
  entry.sub===2||entry.sub===6||entry.sub===12||(entry.sub===7&&entry.type===1)
);

test('My EP opens the same waveform/chop editor read-only and downloads a local candidate',async({page})=>{
  await openMyEp(page,'kick808.v2');
  await page.locator('[data-slot="7"] .ep133-sample-number').click();
  await expect(page.locator('[data-slot="7"]')).toHaveClass(/selected/);
  const button=page.locator('#ep133-sample-waveform');
  await expect(button).toBeVisible();
  await expect(button).toBeEnabled();

  const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await button.click();
  await expect(page.locator('#waveform-editor')).toBeVisible();
  await expect(page.locator('.waveform-editor-title')).toContainText('MY EP · WAVEFORM / CHOP');
  await expect(page.locator('.waveform-editor-file')).toContainText('SLOT 007');

  await page.locator('[data-chop-mode="even"]').click();
  await page.locator('[data-chop-target]').fill('4');
  await page.locator('[data-chop-target]').press('Enter');
  await expect(page.locator('[data-chop-status]')).toHaveText('4 SLICES');

  const downloadPromise=page.waitForEvent('download');
  await page.locator('[data-waveform-apply]').click();
  const download=await downloadPromise;
  expect(download.suggestedFilename()).toBe('kick808.v2-edited.wav');
  await expect(page.locator('#waveform-editor')).toHaveCount(0);

  const mutations=await page.evaluate(startIndex=>{
    const entries=window.__fakeEp.requestLog.slice(startIndex);
    return entries.filter(entry=>entry.sub===2||entry.sub===6||entry.sub===12||(entry.sub===7&&entry.type===1));
  },start);
  expect(mutationRequests(mutations)).toEqual([]);
});

test('My EP downloads a dotted sample label with its original PCM bytes',async({page})=>{
  await openMyEp(page,'biggie .nz intro');
  await page.evaluate(()=>{window.showSaveFilePicker=undefined;});
  await page.locator('[data-slot="7"] .ep133-sample-number').click();
  const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  const [download]=await Promise.all([
    page.waitForEvent('download'),page.locator('[data-download-row="7"]').click()
  ]);
  expect(download.suggestedFilename()).toBe('biggie .nz intro.wav');
  const bytes=await readFile(await download.path());
  const meta=parseWavAudioMeta(bytes);
  expect(meta).toMatchObject({channels:1,rate:46875,dataSize:128});
  const source=await page.evaluate(()=>window.__fakeEp.sampleBytes(7));
  expect([...bytes.subarray(meta.dataOffset,meta.dataOffset+meta.dataSize)]).toEqual(source);
  const requests=await page.evaluate(index=>window.__fakeEp.requestLog.slice(index),start);
  expect(mutationRequests(requests)).toEqual([]);
});

test('My EP waveform Play Selection schedules only local Web Audio, never FILE writes',async({page})=>{
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{
    const create=AudioContext.prototype.createBufferSource;
    window.waveformLocalStarts=0;
    AudioContext.prototype.createBufferSource=function(){
      const source=create.call(this),start=source.start.bind(source);
      source.start=(...args)=>{start(...args);window.waveformLocalStarts++;};
      return source;
    };
  });
  await openMyEp(page);
  await page.locator('[data-slot="7"] .ep133-sample-number').click();
  const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.locator('#ep133-sample-waveform').click();
  const editor=page.locator('#waveform-editor');
  await editor.locator('[data-waveform-play]').click();
  await expect.poll(()=>page.evaluate(()=>window.waveformLocalStarts)).toBe(1);
  await editor.locator('[data-waveform-cancel]').click();
  expect(errors).toEqual([]);
  const requests=await page.evaluate(index=>window.__fakeEp.requestLog.slice(index),start);
  expect(mutationRequests(requests)).toEqual([]);
});

test('UX-01 My EP shortcuts cannot act through the waveform editor',async({page})=>{
  await openMyEp(page);
  await page.locator('[data-slot="7"] .ep133-sample-number').click();
  const opener=page.locator('#ep133-sample-waveform');
  await opener.click();
  await expect(page.locator('#waveform-editor [data-waveform-close]')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('[data-slot="7"]')).toHaveClass(/selected/);
  await page.keyboard.press('Delete');
  await page.keyboard.press('Backspace');
  await expect(page.locator('#ep133-confirm-dialog')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page.locator('#waveform-editor')).toHaveCount(0);
  await expect(opener).toBeFocused();
  await expect(page.locator('#ep133-browser')).toHaveAttribute('aria-hidden','false');
  await expect(page.locator('#ep133-browser .my-ep-window')).toBeInViewport();
  await opener.click({trial:true});
  expect(mutationRequests(await page.evaluate(()=>window.__fakeEp.requestLog))).toHaveLength(0);
});
