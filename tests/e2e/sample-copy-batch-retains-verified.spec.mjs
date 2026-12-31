import {test,expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';

for(const waveform of ['open','pending'])test('My EP retains the first completed COPY and retires a '+waveform+' waveform when the second source changed',async({page})=>{
  const waveformErrors=[];
  page.on('console',message=>{if(message.type()==='error'&&message.text().startsWith('COULD NOT OPEN SAMPLE WAVEFORM.'))waveformErrors.push(message.text());});
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.addInitScript({path:fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url))});
  await page.goto('/');
  const fixture=await page.evaluate(async()=>{
    const {parseTeSysex}=await import('/js/ep133/sysex.js');
    const {TE_SYSEX_FILE,TE_SYSEX_FILE_DELETE}=await import('/js/ep133/constants.js');
    // Passive safety barrier: observe an unexpected DELETE intent but never
    // deliver it to the emulator. Non-DELETE requests still use the real app.
    window.__copyDeleteAttempts=[];
    const original=navigator.requestMIDIAccess.bind(navigator);
    const guarded=async options=>{
      const access=await original(options);
      for(const output of access.outputs.values()){
        const send=output.send.bind(output);
        output.send=bytes=>{
          const frame=parseTeSysex(bytes);
          if(frame?.isRequest&&frame.command===TE_SYSEX_FILE&&frame.rawData[0]===TE_SYSEX_FILE_DELETE){
            window.__copyDeleteAttempts.push([...frame.rawData]);
            throw new Error('Test boundary blocked compensation DELETE');
          }
          return send(bytes);
        };
      }
      return access;
    };
    Object.defineProperty(navigator,'requestMIDIAccess',{configurable:true,value:guarded});
    if(navigator.requestMIDIAccess!==guarded)throw new Error('Could not install passive DELETE barrier');
    const fake=window.__fakeEp,slots=fake.snapshot();
    fake.setSampleTabs([{name:'First bank',range:[1,99]},{name:'Remaining slots',range:[100,999]}]);
    return{originalFirst:fake.sampleBytes(7),secondCrc:slots.find(e=>e.id===8).meta.crc};
  });
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED');
  await expect(page.locator('#ep133-status')).not.toContainText('LOADING');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  for(const id of [7,8]){
    const row=page.locator(`[data-slot="${id}"]`);
    await row.locator('.ep133-sample-number').click({modifiers:['Control']});
    await expect(row).toHaveAttribute('aria-selected','true');
  }
  await expect(page.locator('[data-slot="7"]')).toHaveAttribute('aria-selected','true');
  if(waveform==='open'){
    await page.locator('#ep133-sample-waveform').click();
    await expect(page.locator('#waveform-editor')).toBeVisible();
    await expect(page.locator('.waveform-editor-file')).toContainText('SLOT 008');
  }
  const start=await page.evaluate(({crc,pending})=>{
    const fake=window.__fakeEp;
    fake.replaceSampleBeforeNextGet(8,fake.sampleBytes(8).map(byte=>byte^255),crc+1);
    if(pending)fake.holdNextGet(8);
    return fake.requestLog.length;
  },{crc:fixture.secondCrc,pending:waveform==='pending'});
  await page.locator('[data-slot="10"]').evaluate(row=>{
    const dataTransfer=new DataTransfer();
    const source=document.querySelector('[data-slot="7"]');
    source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,altKey:true,dataTransfer}));
    row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,altKey:true,dataTransfer}));
    source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer}));
  });
  if(waveform==='pending'){
    await expect.poll(()=>page.evaluate(()=>window.__fakeEp.hasHeldGet)).toBe(true);
    // COPY still owns the FILE lease. Queue the existing button's read;
    // it cannot start until the held COPY read settles.
    await page.locator('#ep133-sample-waveform').click();
    await expect(page.locator('#waveform-editor')).toBeHidden();
    await page.evaluate(()=>window.__fakeEp.releaseHeldGet());
  }
  const error=page.locator('#error-message');
  await expect(error).toContainText('COPY source sample changed before upload');
  const result=await page.evaluate(start=>{
    const fake=window.__fakeEp,log=fake.requestLog.slice(start).filter(e=>e.command===5);
    return{
      deletes:window.__copyDeleteAttempts,
      puts:log.filter(e=>e.sub===2&&e.type===0).map(e=>(e.raw[3]<<8)|e.raw[4]),
      first:fake.sampleBytes(10),
      second:fake.sampleBytes(11)
    };
  },start);
  expect(result).toEqual({deletes:[],puts:[10],first:fixture.originalFirst,second:null});
  await expect(error).toContainText('COPY slots 010 were not automatically deleted.');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  const status=page.locator('#ep133-status');
  await expect(status).toContainText('SAMPLE LIBRARY STALE · RECOVERY REQUIRED');
  await expect(status).not.toHaveClass('ep133-visually-hidden');
  await expect(page.locator('#ep133-sample-tabs button')).toHaveText(['First bank','Remaining slots']);
  await expect(page.locator('[data-slot="7"] [data-name-input]')).toHaveValue('kick808');
  await expect(page.locator('[data-slot="10"] [data-name-input]')).toHaveValue('kick808');
  await expect(page.locator('#waveform-editor')).toBeHidden();
  await page.locator('#error-ok').click();
  await page.locator('[data-slot="10"] .ep133-sample-number').click();
  await expect(status).toContainText('SAMPLE LIBRARY STALE · RECOVERY REQUIRED');
  await expect(page.locator('#ep133-sample-waveform')).toBeDisabled();
  const requestsBefore=await page.evaluate(()=>window.__fakeEp.requestLog.filter(e=>e.command===5).length);
  await page.getByRole('button',{name:'Download selected sample(s)'}).click();
  await expect(error).toContainText('SAMPLE LIBRARY STALE · RECOVERY REQUIRED');
  expect(await page.evaluate(()=>window.__fakeEp.requestLog.filter(e=>e.command===5).length)).toBe(requestsBefore);
  expect(waveformErrors).toEqual([]);
});
