import{test,expect}from '@playwright/test';
import{readFile}from 'node:fs/promises';
import{parseWavAudioMeta}from '../../js/ep133/audio.js';

const fixture=await readFile(new URL('./fake-ep-browser.js',import.meta.url),'utf8');

test('a WAV download after reconnect uses the label recovered by its own metadata read',async({page})=>{
  const metadataLine='      const meta=id===1000?soundsMeta()';
  const helpersLine='    setFixtureSampleName(id,name){';
  expect(fixture).toContain(metadataLine);
  expect(fixture).toContain(helpersLine);
  await page.addInitScript({content:fixture
    .replace(metadataLine,`      if(window.__rejectSample7Metadata&&id===7){
        window.__rejectSample7Metadata=false;
        emitLater(response(request,enc.encode('metadata read refused\\0'),3));return;
      }
`+metadataLine)
    .replace(helpersLine,`    clearInitialLibrary(){
      window.__downloadFixtureSample=samples.get(7);
      samples.clear();
    },
    prepareReconnectDownload(){
      const sample=window.__downloadFixtureSample;
      sample.name='007.raw';sample.meta.name='verse.v2.raw';
      samples.set(7,sample);
      window.__rejectSample7Metadata=true;
    },
`+helpersLine)});
  await page.goto('/');
  await page.evaluate(()=>window.__fakeEp.clearInitialLibrary());
  await page.locator('#my-ep-icon').click();
  const status=page.locator('#ep133-status');
  const row=page.locator('[data-slot="7"]');
  await expect(status).toHaveText('SYNCED · 0 SAMPLES');
  await page.evaluate(()=>window.__fakeEp.disconnect());
  await expect(status).toHaveText('DEVICE DISCONNECTED');
  await page.evaluate(()=>{
    window.showSaveFilePicker=undefined;
    window.__fakeEp.prepareReconnectDownload();
    window.__fakeEp.reconnect();
  });
  await expect(status).toHaveText('SYNCED · 1 SAMPLES');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await expect(row.locator('[data-name-input]')).toHaveValue('007.raw');
  await row.locator('.ep133-sample-number').click({modifiers:['Control']});
  const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  const [download]=await Promise.all([
    page.waitForEvent('download'),row.locator('[data-download-row]').click()
  ]);
  const requests=await page.evaluate(index=>window.__fakeEp.requestLog.slice(index),start);
  expect(requests.filter(r=>r.command===5&&r.sub===7&&r.type===2&&r.raw[2]===0&&r.raw[3]===7)).toHaveLength(1);
  expect(requests.filter(r=>r.command===5&&([2,6,12].includes(r.sub)||r.sub===7&&r.type===1))).toEqual([]);
  const bytes=await readFile(await download.path());
  const meta=parseWavAudioMeta(bytes);
  expect(meta).toMatchObject({channels:1,rate:46875,dataSize:128});
  expect([...bytes.subarray(meta.dataOffset,meta.dataOffset+meta.dataSize)])
    .toEqual(await page.evaluate(()=>window.__fakeEp.sampleBytes(7)));
  expect(download.suggestedFilename()).toBe('verse.v2.raw.wav');
});
