import {test,expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';

test('COPY rejects a changed verified source before PUT without occupying the destination',async({page})=>{
  const fixture=fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url));
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.addInitScript({path:fixture});
  await page.goto('/');
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED');
  await expect(page.locator('#ep133-status')).not.toContainText('LOADING');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await expect(page.locator('[data-slot="7"]')).toHaveAttribute('draggable','true');
  const prepared=await page.evaluate(()=>{
    const fake=window.__fakeEp,old=fake.snapshot().find(item=>item.id===7);
    const pcm=fake.sampleBytes(7),replacement=pcm.map(byte=>byte^255);
    const hydrated=fake.requestLog.some(r=>r.command===5&&r.sub===7&&r.type===2&&((r.raw[2]<<8)|r.raw[3])===7);
    fake.replaceSampleBeforeNextGet(7,replacement,7107);
    return{old,pcm,replacement,hydrated,requestStart:fake.requestLog.length};
  });
  expect(prepared.old).toMatchObject({id:7,name:'kick808',size:128,meta:{crc:7007}});
  expect(prepared.hydrated).toBe(true);
  expect(prepared.replacement).not.toEqual(prepared.pcm);

  // Exercise the exact browser drop handler and existing in-app drag payload.
  // Native Alt drag is covered elsewhere but depends on Chromium/host drag modifiers.
  await page.locator('[data-slot="10"]').evaluate(row=>{
    const dataTransfer=new DataTransfer();
    const source=document.querySelector('[data-slot="7"]');
    source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,altKey:true,dataTransfer}));
    row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,altKey:true,dataTransfer}));
    source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer}));
  });
  await expect.poll(()=>page.evaluate(()=>{
    const target=window.__fakeEp.sampleBytes(10);
    const error=document.querySelector('#error-message')?.textContent||'';
    return !!target||error.includes('COPY source sample changed');
  })).toBe(true);
  const after=await page.evaluate(start=>{
    const fake=window.__fakeEp,source=fake.snapshot().find(item=>item.id===7);
    const files=fake.requestLog.slice(start).filter(item=>item.command===5);
    return{
      source,sourcePcm:fake.sampleBytes(7),
      targetPcm:fake.sampleBytes(10),set:files.filter(item=>item.sub===2||item.sub===6||item.sub===12||(item.sub===7&&item.type===1)),
      error:document.querySelector('#error-message')?.textContent||''
    };
  },prepared.requestStart);
  expect(after.source).toMatchObject({id:7,name:prepared.old.name,size:prepared.old.size,meta:{crc:7107}});
  expect(after.sourcePcm).toEqual(prepared.replacement);
  // RED reports actual legacy target bytes, not just that a modal failed to show.
  expect({targetPcm:after.targetPcm,mutations:after.set.map(({sub,type})=>[sub,type])}).toEqual({targetPcm:null,mutations:[]});
  expect(after.error).toContain('COPY source sample changed before upload');
});
