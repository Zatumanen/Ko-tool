import{test,expect}from '@playwright/test';
import path from 'node:path';
import{fileURLToPath}from 'node:url';

const fakeEpScript=path.join(path.dirname(fileURLToPath(import.meta.url)),'fake-ep-browser.js');
const open=async page=>{
  await page.addInitScript({path:fakeEpScript});
  await page.goto('/');
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-browser')).toHaveAttribute('aria-hidden','false');
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
  await expect(page.locator('[data-slot="7"] [data-name-input]')).toHaveValue('kick808');
  await expect(page.locator('#ep133-status')).not.toContainText('LOADING');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await expect(page.locator('[data-slot="7"]')).toHaveAttribute('draggable','true');
};
const wav16=()=>{
 const samples=80;
 const bytes=Buffer.alloc(44+samples*2);
 bytes.write('RIFF',0);bytes.writeUInt32LE(bytes.length-8,4);
 bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);
 bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);
 bytes.writeUInt32LE(46875,24);bytes.writeUInt32LE(46875*2,28);
 bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);
 bytes.write('data',36);bytes.writeUInt32LE(samples*2,40);
 for(let i=0;i<samples;i++)bytes.writeInt16LE(Math.round(Math.sin(i*.2)*12000),44+i*2);
 return [...bytes];
};

test('right-click properties menu is anchored to pointer even inside the transformed My EP window',async({page})=>{
 await open(page);
 const row=page.locator('[data-slot="7"]');
 const slotRect=await row.boundingBox();
 const click={x:slotRect.x+18,y:slotRect.y+9};
 await row.click({button:'right',position:{x:18,y:9}});
 const menu=page.locator('#ep133-properties');
 await expect(menu).toBeVisible();
 const metrics=await menu.evaluate(node=>{
   const rect=node.getBoundingClientRect();
   return{x:rect.x,y:rect.y,right:rect.right,bottom:rect.bottom,
     viewportWidth:innerWidth,viewportHeight:innerHeight,
     parentIsBody:node.parentElement===document.body};
 });
 expect(metrics.parentIsBody).toBe(true);
 expect(Math.abs(metrics.x-(click.x+8))).toBeLessThanOrEqual(2);
 expect(Math.abs(metrics.y-(click.y+8))).toBeLessThanOrEqual(2);
 expect(metrics.right).toBeLessThanOrEqual(metrics.viewportWidth-7);
 expect(metrics.bottom).toBeLessThanOrEqual(metrics.viewportHeight-7);
 await page.mouse.click(10,10);
 await expect(menu).toBeHidden();
});

test('properties menu flips around the pointer near viewport edges without clipping',async({page})=>{
 await open(page);
 // Open at the default desktop size: at 850px the main converter overlaps
 // the My EP desktop icon and intercepts the initial click.
 await page.setViewportSize({width:850,height:600});
 await page.locator('[data-slot="7"]').evaluate(row=>{
   row.dispatchEvent(new MouseEvent('contextmenu',{
     bubbles:true,cancelable:true,button:2,
     clientX:innerWidth-3,clientY:innerHeight-3
   }));
 });
 const menu=page.locator('#ep133-properties');
 await expect(menu).toBeVisible();
 const bounds=await menu.evaluate(node=>{
   const rect=node.getBoundingClientRect();
   return{x:rect.x,y:rect.y,right:rect.right,bottom:rect.bottom,
     viewportWidth:innerWidth,viewportHeight:innerHeight};
 });
 expect(bounds.x).toBeGreaterThanOrEqual(7);
 expect(bounds.y).toBeGreaterThanOrEqual(7);
 expect(bounds.right).toBeLessThanOrEqual(bounds.viewportWidth-7);
 expect(bounds.bottom).toBeLessThanOrEqual(bounds.viewportHeight-7);
 expect(bounds.right).toBeLessThan(bounds.viewportWidth-3);
 expect(bounds.bottom).toBeLessThan(bounds.viewportHeight-3);
 await page.keyboard.press('Escape');
 await expect(menu).toBeHidden();
});

test('mouse selects rows through readonly names, and guarded deletion still works with device permission',async({page})=>{
 await open(page);
 await page.locator('[data-slot="8"] [data-name-input]').click();
 await expect(page.locator('[data-slot="8"]')).toHaveClass(/selected/);
 await page.locator('[data-slot="7"] [data-name-input]').click();
 await expect(page.locator('[data-slot="7"]')).toHaveClass(/selected/);
 // Keep project assignments intact; use a separate unreferenced sample.
 await page.evaluate(()=>window.__fakeEp.seedSample(10));
 await expect(page.locator('[data-slot="10"] [data-name-input]')).toHaveValue('sample10');
 await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().some(s=>s.id===10))).toBe(true);
 await page.locator('[data-slot="10"]').click();
 await page.locator('[data-slot="10"] [data-delete-row]').click();
 await expect(page.locator('#ep133-confirm-dialog')).not.toHaveAttribute('hidden','');
 await page.locator('#ep133-confirm-cancel').click();
 await expect(page.locator('#ep133-confirm-dialog')).toHaveAttribute('hidden','');
 await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().some(s=>s.id===10))).toBe(true);
 await page.locator('[data-slot="10"] [data-delete-row]').click();
 await expect(page.locator('#ep133-confirm-dialog')).not.toHaveAttribute('hidden','');
 await page.locator('#ep133-confirm-ok').click();
 await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().some(s=>s.id===10))).toBe(false);
 await expect(page.locator('[data-slot="10"]')).toHaveClass(/empty/);
 await page.locator('#ep133-view-projects').click();
 await expect(page.locator('.ep-project-row')).toHaveCount(2,{timeout:15000});
 await expect(page.locator('#ep133-project-inspector')).toContainText('READ ONLY');
});

// Native Chromium pointer DnD can lose the injected Option modifier in CI.
// Retry only the affected gestures, never weakening their byte-level assertions.
test.describe('native Option drag integration',()=>{
 test.describe.configure({retries:2});

test('Option-drag duplicates a sample into an empty slot without moving the source',async({page})=>{
 await open(page);
 const source=page.locator('[data-slot="7"]');
 const target=page.locator('[data-slot="10"]');
 await expect(target).toHaveClass(/empty/);
 const original=await page.evaluate(()=>{
   const sample=window.__fakeEp.snapshot().find(s=>s.id===7);
   return{bytes:window.__fakeEp.sampleBytes(7),name:sample.meta.name,size:sample.size};
 });
 await page.keyboard.down('Alt');
 try{
   await source.dragTo(target);
 }finally{
   await page.keyboard.up('Alt');
 }
 await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().find(s=>s.id===10)?.meta?.name),{
   timeout:20000
 }).toBe(original.name);
 const after=await page.evaluate(()=>{
   const samples=window.__fakeEp.snapshot();
   const pick=id=>{
     const sample=samples.find(s=>s.id===id);
     return sample?{bytes:window.__fakeEp.sampleBytes(id),name:sample.meta.name,size:sample.size}:null;
   };
   return{source:pick(7),copy:pick(10),moved:!samples.some(s=>s.id===7),
     log:window.__fakeEp.requestLog.filter(x=>x.command===5).map(x=>x.sub)};
 });
 expect(original.bytes.length).toBeGreaterThan(0);
 expect(after.source).toEqual(original);
 expect(after.copy).toEqual(original);
 expect(after.moved).toBe(false);
});

test('internal sample drag previews COPY while Option is held',async({page})=>{
 await open(page);
 const source=page.locator('[data-slot="7"]');
 const target=page.locator('[data-slot="10"]');
 const from=await source.boundingBox();
 const to=await target.boundingBox();
 await page.keyboard.down('Alt');
 try{
   await page.mouse.move(from.x+65,from.y+from.height/2);
   await page.mouse.down();
   await page.mouse.move(to.x+65,to.y+to.height/2,{steps:12});
   await expect(target).toHaveAttribute('data-transfer-action','copy');
   await expect(target).toHaveAttribute('data-transfer-label','COPY');
   await page.mouse.up();
 }finally{
   await page.keyboard.up('Alt');
 }
});

});

test('plain internal drag previews MOVE without Option',async({page})=>{
 await open(page);
 const moveSource=page.locator('[data-slot="8"]');
 const moveTarget=page.locator('[data-slot="11"]');
 // The native COPY path is covered above. For MOVE feedback, emit the
 // native browser drag events directly, avoiding two sequential pointer drags.
 await page.evaluate(()=>{
   const source=document.querySelector('[data-slot="8"]');
   const destination=document.querySelector('[data-slot="11"]');
   const dataTransfer=new DataTransfer();
   source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer}));
   destination.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer}));
 });
 await expect(moveTarget).toHaveAttribute('data-transfer-action','move');
 await expect(moveTarget).toHaveAttribute('data-transfer-label','MOVE');
 await page.evaluate(()=>{
   document.querySelector('[data-slot="8"]').dispatchEvent(
     new DragEvent('dragend',{bubbles:true,cancelable:true})
   );
 });
 // Native MOVE is verified separately in the My EP transfer E2E.
});

test('verified EP MOVE skips redundant source CRC MIDI request but checks destination CRC',async({page})=>{
 await open(page);
 await page.evaluate(()=>window.__fakeEp.seedSample(10));
 await expect(page.locator('[data-slot="10"] [data-name-input]')).toHaveValue('sample10');
 await expect(page.locator('[data-slot="10"]')).toHaveAttribute('draggable','true');
 const source=page.locator('[data-slot="10"]');
 await expect(page.locator('#ep133-status')).not.toContainText('LOADING');
 await expect(page.locator('#ep133-global-progress')).toBeHidden();
 await expect(source).toHaveAttribute('draggable','true');
 // SYNC completion hides a layout row: wait for stable geometry before drag.
 await expect.poll(()=>source.evaluate(async row=>{
   const rect=()=>{const r=row.getBoundingClientRect();return[r.x,r.y,r.width,r.height];};
   const before=rect();
   await new Promise(requestAnimationFrame);
   await new Promise(requestAnimationFrame);
   return row.isConnected&&rect().every((value,index)=>value===before[index]);
 })).toBe(true);
 const countMetadataGets=async id=>page.evaluate(slot=>window.__fakeEp.requestLog.filter(item=>
   item.command===5&&item.sub===7&&item.type===2&&
   ((item.raw[2]<<8)|item.raw[3])===slot
 ).length,id);
 const sourceBefore=await countMetadataGets(10);
 const targetBefore=await countMetadataGets(11);
 await page.locator('[data-slot="10"]').dragTo(page.locator('[data-slot="11"]'));
 await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().some(x=>x.id===11))).toBe(true);
 await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().some(x=>x.id===10))).toBe(false);
 await expect(page.locator('[data-slot="11"]')).toHaveClass(/occupied/);
 await expect.poll(async()=>await countMetadataGets(11)).toBeGreaterThan(targetBefore);
 // We already read the source CRC in the authoritative device sync. No
 // repeat METADATA_GET may delay this move; destination is still verified.
 expect(await countMetadataGets(10)).toBe(sourceBefore);
 const activity=await page.evaluate(()=>window.__fakeEp.requestLog);
 expect(activity.some(item=>item.command===5&&item.sub===12)).toBe(true);
});

test('device upload from 056-prefixed source writes stripped filename and local device metadata',async({page})=>{
 await open(page);
 await page.evaluate(bytes=>{
  const file=new File([new Uint8Array(bytes)],'056 Vinyl Clap.wav',{type:'audio/wav'});
  const transfer=new DataTransfer();transfer.items.add(file);
  const row=document.querySelector('[data-slot="9"]');
  row.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer}));
  row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));
 },wav16());
 await expect(page.locator('.ep133-upload-choice-dialog')).toBeVisible();
 await page.locator('[data-upload-mode="sequential"]').click();
 await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().find(s=>s.id===9)?.meta?.name),{
  message:'Actual device metadata should omit numeric prefix on upload',timeout:20000
 }).toBe('vinyl clap');
 await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().find(s=>s.id===9)?.name)).toBe('vinyl clap');
 await expect(page.locator('[data-slot="9"] [data-name-input]')).toHaveValue('vinyl clap');
 await expect(page.locator('#ep133-status')).not.toContainText('COULD NOT');
});

test('long WAV filenames preserve the original 16-character EP name through device readback',async({page})=>{
 await open(page);
 await page.evaluate(bytes=>{
   const transfer=new DataTransfer();
   transfer.items.add(new File([new Uint8Array(bytes)],'biggie loop codeinedemonz intro.wav',{type:'audio/wav'}));
   const row=document.querySelector('[data-slot="9"]');
   row.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer}));
   row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));
 },wav16());
 // A single unnumbered file uploads to the next free slot immediately.
 await expect(page.locator('.ep133-upload-choice-dialog')).toHaveCount(0);
 await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().find(s=>s.id===9)?.meta?.name),{
   timeout:25000,message:'EP should preserve the normalized name through PUT and METADATA_SET'
 }).toBe('biggie .nz intro');
 await expect(page.locator('[data-slot="9"] [data-name-input]')).toHaveValue('biggie .nz intro');
 const report=await page.evaluate(()=>({
   slot:window.__fakeEp.snapshot().find(s=>s.id===9),
   errors:document.querySelector('#errors-tab')?.innerText||''
 }));
 expect(report.slot.name).toBe('biggie .nz intro');
 expect(report.errors).not.toContain('Uploaded sample name differs from device metadata readback');
});

test('sample names can be changed by F2 or double click and are confirmed by device readback',async({page})=>{
  await open(page);
  await expect(page.locator('[data-slot="7"] [data-name-input]')).toHaveValue('kick808');
  await page.locator('[data-slot="7"]').click();
  await expect(page.locator('[data-slot="7"]')).toHaveClass(/selected/);
  await expect(page.locator('[data-slot="7"] [data-name-input]')).toHaveAttribute('readonly','');
  await expect.poll(()=>page.evaluate(()=>document.querySelector('[data-slot="7"] [data-name-input]').readOnly)).toBe(true);
  await expect.poll(()=>page.evaluate(()=>!document.querySelector('#ep133-browser').classList.contains('busy'))).toBe(true);
  await page.keyboard.press('F2');
  await expect(page.locator('[data-slot="7"] [data-name-input]')).not.toHaveAttribute('readonly','');
  await page.locator('[data-slot="7"] [data-name-input]').fill('new kick');
  await page.keyboard.press('Enter');
  await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().find(s=>s.id===7)?.meta?.name)).toBe('new kick');
  await expect(page.locator('[data-slot="7"] [data-name-input]')).toHaveValue('new kick');
  await page.locator('[data-slot="7"] [data-name-input]').dblclick();
  await expect(page.locator('[data-slot="7"] [data-name-input]')).not.toHaveAttribute('readonly','');
  await page.locator('[data-slot="7"] [data-name-input]').fill('kick 2');
  await page.keyboard.press('Enter');
  await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().find(s=>s.id===7)?.meta?.name)).toBe('kick 2');
});

test('selected sample name remains legible during F2 and double-click rename',async({page})=>{
 await open(page);
 const name=page.locator('[data-slot="7"] [data-name-input]');
 const readableEditor=async()=>{
   const style=await name.evaluate(input=>({
     foreground:getComputedStyle(input).color,
     background:getComputedStyle(input).backgroundColor
   }));
   expect(style).toEqual({
     foreground:'rgb(0, 0, 0)',
     background:'rgb(255, 255, 255)'
   });
 };
 await name.dblclick();
 await expect(page.locator('[data-slot="7"]')).toHaveClass(/selected/);
 await expect(name).not.toHaveAttribute('readonly','');
 await readableEditor();
 await name.press('Escape');
 await expect(name).toHaveAttribute('readonly','');
 await page.keyboard.press('F2');
 await expect(name).not.toHaveAttribute('readonly','');
 await readableEditor();
 await name.press('Escape');
});

test('multiple converted outputs are dragged to My EP and uploaded with per-file device verification',async({page})=>{
  await page.addInitScript({path:fakeEpScript});
  await page.goto('/');
  const wav=Buffer.from(wav16());
  await page.locator('#audio-upload').setInputFiles([
    {name:'Kick.wav',mimeType:'audio/wav',buffer:wav},
    {name:'Snare.wav',mimeType:'audio/wav',buffer:wav}
  ]);
  await expect(page.locator('#results-list .result-item')).toHaveCount(2,{timeout:90000});
  await page.locator('#results-list .result-item').first().click();
  await page.locator('#results-list .result-item').last().click({modifiers:['Control']});
  await expect(page.locator('#results-list .result-item.selected')).toHaveCount(2);
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
  // SYNCED is also emitted while metadata hydration still disables drops.
  await expect(page.locator('#ep133-status')).not.toContainText('LOADING');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await expect(page.locator('[data-slot="7"]')).toHaveAttribute('draggable','true');
  await page.evaluate(()=>{
    const source=document.querySelector('#results-list .result-item');
    const row=document.querySelector('[data-slot="9"]');
    const transfer=new DataTransfer();
    source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:transfer}));
    row.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer}));
    row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));
    source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:transfer}));
  });
  await expect(page.locator('.ep133-upload-choice-dialog')).toBeVisible();
  await expect(page.locator('.ep133-upload-choice-preview')).toContainText('009 ← Kick_x2.wav');
  await expect(page.locator('.ep133-upload-choice-preview')).toContainText('010 ← Snare_x2.wav');
  await page.locator('[data-upload-mode="sequential"]').click();
  await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().filter(s=>s.id===9||s.id===10).map(s=>s.id)),{timeout:25000}).toEqual([9,10]);
  const log=await page.evaluate(()=>window.__fakeEp.requestLog);
  const puts=log.map((entry,index)=>entry.command===5&&entry.sub===2&&entry.raw[1]===0?index:-1).filter(index=>index>=0);
  expect(puts).toHaveLength(2);
  expect(log.slice(puts[0]+1,puts[1]).some(entry=>entry.command===5&&entry.sub===11)).toBe(true);
  await expect(page.locator('[data-slot="9"] [data-name-input]')).toHaveValue('kick_x2');
  await expect(page.locator('[data-slot="10"] [data-name-input]')).toHaveValue('snare_x2');
});

test('selected occupied sample slot number remains readable',async({page})=>{
  await open(page);
  await page.locator('[data-slot="7"]').click();
  await expect(page.locator('[data-slot="7"]')).toHaveClass(/selected/);
  const style=await page.locator('[data-slot="7"] [data-name-input]').evaluate(el=>{
    const number=el.closest('[data-slot]').querySelector('.ep133-sample-number');
    return{number:getComputedStyle(number).color,row:getComputedStyle(number.closest('[data-slot]')).color};
  });
  expect(style.number).toBe(style.row);
});

test('failed sample upload is marked FAILED and the next queued sample still uploads',async({page})=>{
  await open(page);
  await page.evaluate(()=>window.__fakeEp.rejectUploadSlot(9));
  const bytes=wav16();
  await page.evaluate(bytes=>{
    const transfer=new DataTransfer();
    transfer.items.add(new File([new Uint8Array(bytes)],'First.wav',{type:'audio/wav'}));
    transfer.items.add(new File([new Uint8Array(bytes)],'Second.wav',{type:'audio/wav'}));
    const row=document.querySelector('[data-slot="9"]');
    row.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer}));
    row.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));
  },bytes);
  await expect(page.locator('.ep133-upload-choice-dialog')).toBeVisible();
  await page.locator('[data-upload-mode="sequential"]').click();
  await expect.poll(()=>page.evaluate(()=>window.__fakeEp.snapshot().some(s=>s.id===10)),{timeout:25000}).toBe(true);
  const result=await page.evaluate(()=>({
    slots:window.__fakeEp.snapshot().filter(s=>s.id===9||s.id===10).map(s=>s.id),
    puts:window.__fakeEp.requestLog.filter(r=>r.command===5&&r.sub===2&&r.raw[1]===0)
      .map(r=>r.raw[4]+(r.raw[3]<<8))
  }));
  expect(result.slots).toEqual([10]);
  expect(result.puts).toEqual([9,10]);
});

test('My EP rejects a stale sample deletion confirmation after reconnect',async({page})=>{
 await open(page);
 await page.evaluate(()=>window.__fakeEp.seedSample(10));
 const slot=page.locator('[data-slot="10"]');
 await expect(slot.locator('[data-name-input]')).toHaveValue('sample10');
 await slot.click();
 await slot.locator('[data-delete-row]').click();
 await expect(page.locator('#ep133-confirm-dialog')).toBeVisible();
 const start=await page.evaluate(()=>window.__fakeEp.requestLog.length);
 await page.evaluate(()=>window.__fakeEp.disconnect());
 await expect(page.locator('#ep133-status')).toHaveText('DEVICE DISCONNECTED');
 await page.evaluate(()=>window.__fakeEp.reconnect());
 await expect(slot.locator('[data-name-input]')).toHaveValue('sample10',{timeout:15000});
 await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:15000});
 await page.locator('#ep133-confirm-ok').click();
 await expect(page.locator('#error-message')).toContainText(/connection changed/i);
 const outcome=await page.evaluate(index=>({
   stillPresent:window.__fakeEp.snapshot().some(sample=>sample.id===10),
   deletes:window.__fakeEp.requestLog.slice(index).filter(entry=>entry.command===5&&entry.sub===6)
 }),start);
 expect(outcome).toEqual({stillPresent:true,deletes:[]});
});

test('rapid My EP sample selection stops the acknowledged preview and skips the superseded slot',async({page})=>{
 await open(page);
 await page.evaluate(()=>window.__fakeEp.seedSample(10));
 await expect(page.locator('[data-slot="10"] [data-name-input]')).toHaveValue('sample10');
 const before=await page.evaluate(()=>{
   window.__fakeEp.holdNextPlayback();
   return window.__fakeEp.requestLog.length;
 });
 const playback=()=>page.evaluate(start=>window.__fakeEp.requestLog.slice(start)
   .filter(record=>record.command===5&&record.sub===5)
   .map(record=>[record.type,(record.raw[2]<<8)|record.raw[3]]),before);
 await page.locator('[data-slot="7"] .ep133-sample-number').click();
 await expect.poll(playback).toEqual([[1,7]]);
 await page.evaluate(()=>{
   document.querySelector('[data-slot="8"] .ep133-sample-number').click();
   document.querySelector('[data-slot="10"] .ep133-sample-number').click();
   window.__fakeEp.releasePlayback();
 });
 await expect.poll(playback).toEqual([[1,7],[2,7],[1,10]]);
 await expect(page.locator('[data-slot="10"]')).toHaveClass(/selected/);
});

test('an older readonly name click cannot override a newer slot selection',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await open(page);
 // Keep exactly the existing double-click disambiguation timer pending while
 // using two real browser clicks. Complete it only after the newer choice.
 await page.evaluate(()=>{
   const schedule=window.setTimeout.bind(window),cancel=window.clearTimeout.bind(window);
   const pending=new Map();
   let token=-1;
   window.setTimeout=(callback,delay,...args)=>{
     if(delay!==240)return schedule(callback,delay,...args);
     pending.set(token,()=>callback(...args));
     return token--;
   };
   window.clearTimeout=id=>pending.has(id)?pending.delete(id):cancel(id);
   window.__nameClickTest={pending,flush(){
     for(const [id,callback] of [...pending])if(pending.delete(id))callback();
   }};
 });
 const first=page.locator('[data-slot="7"]');
 const next=page.locator('[data-slot="9"]');
 await first.locator('[data-name-input]').click();
 expect(await page.evaluate(()=>window.__nameClickTest.pending.size)).toBe(1);
 await next.locator('.ep133-sample-number').click();
 await expect(next).toHaveAttribute('aria-selected','true');
 const midiBefore=await page.evaluate(()=>window.__fakeEp.requestLog.length);
 await page.evaluate(()=>window.__nameClickTest.flush());
 await expect(next).toHaveAttribute('aria-selected','true');
 await expect(first).toHaveAttribute('aria-selected','false');
 const sent=await page.evaluate(from=>window.__fakeEp.requestLog.slice(from),midiBefore);
 expect(sent.some(item=>item.command===5&&item.sub===5)).toBe(false);
});
