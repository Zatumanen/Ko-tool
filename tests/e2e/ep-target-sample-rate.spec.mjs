import {test,expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {readFile} from 'node:fs/promises';
import {writeWav} from '../../js/audio/independent/wav.js';

const fakeEp=fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url));
const pcm=Uint8Array.from({length:384},(_,index)=>(7+index*29)%256);

async function open(page,{repitch=false}={}){
  await page.goto('/');
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await page.locator('#ep133-repitch-enabled').setChecked(repitch);
}

async function dropSample(page,rate=32000){
  const bytes=writeWav({channels:1,format:'s16',sample_rate:rate},pcm);
  await page.evaluate(wav=>{
    const dt=new DataTransfer();
    dt.items.add(new File([Uint8Array.from(wav)],'rate.wav',{type:'audio/wav'}));
    document.querySelector('[data-slot="9"]').dispatchEvent(new DragEvent('drop',{
      bubbles:true,cancelable:true,dataTransfer:dt
    }));
  },[...bytes]);
}

test('Upload keeps 32 kHz and PCM on the advertised direct WAV path',async({page})=>{
  await page.addInitScript({path:fakeEp});
  await open(page);
  await dropSample(page);
  await expect(page.locator('[data-slot="9"]')).toHaveAttribute('draggable','true');
  const actual=await page.evaluate(()=>({
    rate:window.__fakeEp.snapshot().find(sample=>sample.id===9)?.meta?.samplerate,
    pcm:window.__fakeEp.sampleBytes(9)
  }));
  expect(actual).toEqual({rate:32000,pcm:[...pcm]});
  await expect(page.locator('#log-tab')).toContainText(/DIRECT 32000→32000 Hz · READ [0-9.]+s · INSPECT [0-9.]+s · DECODE [0-9.]+s · SRC [0-9.]+s/);
});

test('Upload retains 46 kHz and exact PCM with the captured EP-133 array-format descriptor',async({page})=>{
  const script=await readFile(fakeEp,'utf8');
  const range="'samplerate.range':[8000,46875]";
  expect(script).toContain(range);
  const descriptor="{format:'s16',channels:[1,2],'samplerate.native':46875,'samplerate.range':[8000,46875]}";
  expect(script).toContain(descriptor);
  await page.addInitScript({content:script.replace(descriptor,"{format:['s16'],channels:[1,2],'samplerate.native':46875,'samplerate.range':[1,65535]}")});
  await open(page);
  await dropSample(page,46000);
  await expect(page.locator('[data-slot="9"]')).toHaveAttribute('draggable','true');
  const actual=await page.evaluate(()=>({
    rate:window.__fakeEp.snapshot().find(sample=>sample.id===9)?.meta?.samplerate,
    pcm:window.__fakeEp.sampleBytes(9)
  }));
  expect(actual).toEqual({rate:46000,pcm:[...pcm]});
  await expect(page.locator('#log-tab')).toContainText(/DIRECT 46000→46000 Hz · READ [0-9.]+s · INSPECT [0-9.]+s · DECODE [0-9.]+s · SRC [0-9.]+s/);
});

for(const repitch of [false,true]){
  test('Upload rejects an invalid EP rate before FILE PUT with REPITCH '+(repitch?'on':'off'),async({page})=>{
    const script=await readFile(fakeEp,'utf8');
    const range="'samplerate.range':[8000,46875]";
    expect(script).toContain(range);
    await page.addInitScript({content:script.replace(range,"'samplerate.range':[8000,-1]")});
    await open(page,{repitch});
    await dropSample(page);
    await expect(page.getByText('COULD NOT UPLOAD:',{exact:false})).toBeVisible();
    const outcome=await page.evaluate(()=>({
      filePuts:window.__fakeEp.requestLog.filter(r=>r.command===5&&r.sub===2&&r.type===0).length,
      bytes:window.__fakeEp.sampleBytes(9)
    }));
    expect(outcome).toEqual({filePuts:0,bytes:null});
  });
}
