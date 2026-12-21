import{test,expect}from '@playwright/test';
import{fileURLToPath}from 'node:url';
import{readFile}from 'node:fs/promises';
import{parseWavAudioMeta}from '../../js/ep133/audio.js';

const openMyEp=async page=>{
  await page.addInitScript({path:fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url))});
  await page.goto('/');
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toHaveText('SYNCED · 2 SAMPLES',{timeout:12000});
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await select(page,7);
};
const select=(page,id)=>page.locator(`[data-slot="${id}"] .ep133-sample-number`).click({modifiers:['Control']});
const downloadButton=(page,id=7)=>page.locator(`[data-download-row="${id}"]`);
const bytesFor=async(page,download,id)=>{
  const data=await readFile(await download.path());
  const meta=parseWavAudioMeta(data);
  expect(meta.channels).toBe(1);
  expect([...data.subarray(meta.dataOffset,meta.dataOffset+meta.dataSize)])
    .toEqual(await page.evaluate(slot=>window.__fakeEp.sampleBytes(slot),id));
};
const assertNoMutation=async(page,index)=>{
  const entries=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start),index);
  expect(entries.filter(r=>r.command===5&&([2,6,12].includes(r.sub)||r.sub===7&&[1,4].includes(r.type)))).toEqual([]);
  return entries;
};

for(const stage of ['picker','writable'])test('My EP does not silently download after native '+stage+' denies the single WAV save',async({page})=>{
  await openMyEp(page);
  const before=await page.evaluate(stage=>{
    const click=HTMLAnchorElement.prototype.click;
    window.__localSave={picker:0,writable:0,anchors:0};
    HTMLAnchorElement.prototype.click=function(){
      if(this.download.endsWith('.wav'))window.__localSave.anchors++;
      return click.call(this);
    };
    window.showSaveFilePicker=async()=>{
      window.__localSave.picker++;
      if(stage==='picker')throw new DOMException('Browser refused the WAV destination','SecurityError');
      return{createWritable:async()=>{
        window.__localSave.writable++;
        throw new DOMException('Browser refused writing the selected WAV','NotAllowedError');
      }};
    };
    return window.__fakeEp.requestLog.length;
  },stage);
  await downloadButton(page).click();
  await expect.poll(()=>page.evaluate(()=>({
   ...window.__localSave,error:document.querySelector('#error-dialog')?.classList.contains('show')||
     document.querySelector('#error-message')?.textContent?.includes('Browser refused')
  }))).toEqual({picker:1,writable:stage==='writable'?1:0,anchors:0,error:true});
  await expect(page.locator('#error-message')).toContainText('Browser refused');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await assertNoMutation(page,before);
});

test('My EP still downloads a single WAV when transient activation expired before native picker',async({page})=>{
  await openMyEp(page);
  const before=await page.evaluate(()=>{
    window.__pickerCalls=0;
    window.showSaveFilePicker=async()=>{
      window.__pickerCalls++;
      throw new DOMException('Picker has no transient activation','SecurityError');
    };
    return window.__fakeEp.requestLog.length;
  });
  let hold,continueImport;
  const started=new Promise(resolve=>{hold=resolve;});
  const unblocked=new Promise(resolve=>{continueImport=resolve;});
  await page.route('**/js/audio/independent/engine.js*',async route=>{
    hold();
    await unblocked;
    await route.continue();
  });
  const pending=page.waitForEvent('download');
  await downloadButton(page).click();
  try{
    await started;
    await page.waitForFunction(()=>navigator.userActivation.isActive===false);
  }finally{continueImport();}
  const download=await pending;
  expect(download.suggestedFilename()).toBe('kick808.wav');
  await bytesFor(page,download,7);
  expect(await page.evaluate(()=>window.__pickerCalls)).toBe(0);
  await assertNoMutation(page,before);
});

test('My EP multi-WAV download cannot begin the next slot after the first browser handoff disconnects',async({page})=>{
  await openMyEp(page);
  await select(page,8);
  await expect(page.locator('.ep133-sample-row.occupied[aria-selected=true]')).toHaveCount(2);
  const before=await page.evaluate(()=>{
    const click=HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click=function(){
      const result=click.call(this);
      if(this.download==='kick808.wav')window.__fakeEp.disconnect();
      return result;
    };
    return window.__fakeEp.requestLog.length;
  });
  const [first]=await Promise.all([page.waitForEvent('download'),downloadButton(page,8).click()]);
  expect(first.suggestedFilename()).toBe('kick808.wav');
  await bytesFor(page,first,7);
  await expect(page.locator('#error-message')).toContainText('1 of 2 WAV downloads requested');
  await expect(page.locator('#error-message')).toContainText('slot 008');
  await page.evaluate(()=>{
    window.__fakeEp.setFixtureSampleName(8,'replacement sample');
    window.__fakeEp.reconnect();
  });
  await expect(page.locator('[data-slot="8"] [data-name-input]')).toHaveValue('replacement sample',{timeout:12000});
  const entries=await assertNoMutation(page,before);
  const begins=entries.filter(r=>r.command===5&&r.sub===3&&r.type===0).map(r=>(r.raw[2]<<8)|r.raw[3]);
  expect(begins).toEqual([7]);
});
