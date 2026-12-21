import {test,expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';

test('My EP retains the first completed COPY when the second selected sample changed',async({page})=>{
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
  const start=await page.evaluate(crc=>{
    const fake=window.__fakeEp;
    fake.replaceSampleBeforeNextGet(8,fake.sampleBytes(8).map(byte=>byte^255),crc+1);
    return fake.requestLog.length;
  },fixture.secondCrc);
  await page.locator('[data-slot="10"]').evaluate(row=>{
    const dataTransfer=new DataTransfer();
    dataTransfer.setData('application/x-speeduppercut-slot','7');
    row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,altKey:true,dataTransfer}));
  });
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
});
