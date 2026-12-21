import{test,expect}from '@playwright/test';
import{readFile}from 'node:fs/promises';
import{TE_SYSEX_FILE_EVENT_FILE_UPDATED}from '../../js/ep133/constants.js';

const fake=await readFile(new URL('./fake-ep-browser.js',import.meta.url),'utf8');

test('My EP does not keep old Properties open when a reconciled FILE_UPDATED replaces the sample',async({page})=>{
  const fixtureEntry='    setFixtureSampleName(id,name){';
  const metadataReply='      emitLater(response(request,concat(be16(0),enc.encode(JSON.stringify(meta)),[0])));return;';
  expect(fake).toContain(fixtureEntry);
  expect(fake).toContain(metadataReply);
  const hooked=fake.replace(metadataReply,`
      const reply=response(request,concat(be16(0),enc.encode(JSON.stringify(meta)),[0]));
      if(window.__holdReplacedMetadata===id){
        window.__holdReplacedMetadata=null;
        window.__releaseReplacedMetadata=()=>emitLater(reply);
        return;
      }
      emitLater(reply);return;
`);
  await page.addInitScript({content:hooked.replace(fixtureEntry,`
    replaceFixtureSample({id=7,name,pitch,notify=false}){
      const sample=samples.get(id);
      sample.name=name;
      sample.data=Uint8Array.from(sample.data,byte=>byte^0x5a);
      sample.meta={...sample.meta,name,'sound.pitch':pitch};
      if(notify)emitLater(eventFrame(concat(
        [${TE_SYSEX_FILE_EVENT_FILE_UPDATED},...be16(sample.id),...be16(1000),...be32(sample.data.length)],
        enc.encode(sample.name),[0]
      )));
    },
`+fixtureEntry)});
  await page.goto('/');
  await page.locator('#my-ep-icon').click();
  const status=page.locator('#ep133-status');
  const row=page.locator('[data-slot="7"]');
  const props=page.getByRole('dialog',{name:'Sample properties',exact:true});
  const pitch=props.locator('[data-property-row="sound.pitch"] .ep133-prop-value');
  const openProperties=()=>row.locator('.ep133-sample-number').click({button:'right'});
  const waitForSync=async()=>{
    await expect(status).toHaveText('SYNCED · 2 SAMPLES',{timeout:12000});
    await expect(page.locator('#ep133-global-progress')).toBeHidden();
  };
  await waitForSync();
  await openProperties();
  await expect(pitch).toHaveText('0');
  await page.evaluate(()=>window.__fakeEp.disconnect());
  await expect(status).toHaveText('DEVICE DISCONNECTED');
  await expect(props).toBeHidden();

  await page.evaluate(()=>{
    window.__fakeEp.replaceFixtureSample({name:'reconnected sample',pitch:4});
    window.__fakeEp.reconnect();
  });
  await waitForSync();
  await expect(row.locator('[data-name-input]')).toHaveValue('reconnected sample');
  await openProperties();
  await expect(pitch).toHaveText('+4');
  await page.evaluate(()=>window.__fakeEp.replaceFixtureSample({id:8,name:'other replacement',pitch:8,notify:true}));
  await expect(page.locator('[data-slot="8"] [data-name-input]')).toHaveValue('other replacement');
  await expect(props).toBeVisible();
  await expect(pitch).toHaveText('+4');
  const start=await page.evaluate(()=>{
    const index=window.__fakeEp.requestLog.length;
    window.__holdReplacedMetadata=7;
    window.__fakeEp.replaceFixtureSample({name:'replacement sample',pitch:-7,notify:true});
    return index;
  });

  // The same slot number now denotes a different sample, so old visible
  // controls cannot continue to present the earlier sample's settings.
  await expect.poll(()=>page.evaluate(()=>typeof window.__releaseReplacedMetadata)).toBe('function');
  try{
    await expect(props).toBeHidden();
    await openProperties();
    await expect(props).toBeHidden(); // no stale/default editable controls while metadata is unknown
  }finally{
    await page.evaluate(()=>window.__releaseReplacedMetadata());
  }
  await expect(row.locator('[data-name-input]')).toHaveValue('replacement sample');
  await openProperties();
  await expect(pitch).toHaveText('-7');
  const files=await page.evaluate(index=>window.__fakeEp.requestLog.slice(index).filter(r=>r.command===5),start);
  expect(files.some(r=>r.sub===11)).toBe(true);
  expect(files.some(r=>r.sub===7&&r.type===2)).toBe(true);
  expect(files.filter(r=>[2,6,12].includes(r.sub)||r.sub===7&&r.type===1)).toEqual([]);
});
