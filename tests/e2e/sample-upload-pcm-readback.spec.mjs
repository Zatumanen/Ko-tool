import{test,expect}from '@playwright/test';
import path from 'node:path';
import{fileURLToPath}from 'node:url';

const fakeEpScript=path.join(path.dirname(fileURLToPath(import.meta.url)),'fake-ep-browser.js');
const pcm=Array.from({length:384},(_,i)=>(i*37+13)&255);
const wav=()=>{
  const b=Buffer.alloc(44+pcm.length);
  b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
  b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(46875,24);b.writeUInt32LE(93750,28);
  b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(pcm.length,40);
  b.set(pcm,44);return [...b];
};
const open=async(page,{repitch=false}={})=>{
  await page.addInitScript({path:fakeEpScript});await page.goto('/');
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  if(!repitch)await page.locator('#ep133-repitch-enabled').uncheck();
  await page.evaluate(()=>{window.__uploadReadbackStart=window.__fakeEp.requestLog.length;});
};
const drop=async(page,count=1,{firstBytes=wav(),firstName='incoming-0.wav'}={})=>{
  await page.locator('[data-slot="50"]').scrollIntoViewIfNeeded();
  await page.evaluate(({bytes,firstBytes,firstName,count})=>{
    const dt=new DataTransfer();
    for(let i=0;i<count;i++)dt.items.add(new File([new Uint8Array(i===0?firstBytes:bytes)],i===0?firstName:`incoming-${i}.wav`,{type:'audio/wav'}));
    document.querySelector('[data-slot="50"]').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));
  },{bytes:wav(),firstBytes,firstName,count});
  if(count>1){
    await expect(page.locator('.ep133-upload-choice-dialog')).toBeVisible();
    await page.locator('[data-upload-mode="sequential"]').click();
  }
};
const requests=page=>page.evaluate(()=>window.__fakeEp.requestLog.slice(window.__uploadReadbackStart).filter(r=>r.command===5));
const puts=log=>log.filter(r=>r.sub===2&&r.type===0);
const gets=log=>log.filter(r=>r.sub===3&&r.type===0);
const id=r=>(r.raw[2]<<8)|r.raw[3];

test('Upload verifies one canonical name after removing filename delimiters',async({page})=>{
  await open(page);
  await drop(page,1,{firstName:'" Kick ".wav'});
  await expect(page.locator('[data-slot="50"]')).toHaveAttribute('draggable','true');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  const log=await requests(page);
  expect(puts(log)).toHaveLength(1);
  expect(gets(log).map(id)).toEqual([50]);
  expect(log.some(r=>r.sub===6)).toBe(false);
  const sample=await page.evaluate(()=>window.__fakeEp.snapshot().find(s=>s.id===50));
  expect(sample).toMatchObject({name:'kick',meta:{name:'kick'}});
});

function wavWithTag(metadata,{pastList=false}={}){
  const source=Buffer.from(wav());
  const json=Buffer.from(JSON.stringify(metadata));
  const list=Buffer.alloc(20+json.length+(json.length&1));
  list.write('LIST',0);list.writeUInt32LE(list.length-8,4);
  list.write('INFOTNGE',8);
  list.writeUInt32LE(pastList?list.length-20+8:json.length,16);
  json.copy(list,20);
  const output=Buffer.concat([source.subarray(0,36),list,source.subarray(36)]);
  output.writeUInt32LE(output.length-8,4);
  return [...output];
}

for(const [label,bytes] of [
  ['transport fields in embedded metadata',wavWithTag({channels:2,samplerate:32000,format:'s16',crc:123})],
  ['TNGE length crossing the LIST boundary',wavWithTag({'sound.rootnote':64},{pastList:true})]
]){
  test('REPITCH off rejects '+label+' before FILE PUT',async({page})=>{
    await open(page);
    await drop(page,2,{firstBytes:bytes});
    await expect(page.locator('[data-slot="51"]')).toHaveAttribute('draggable','true');
    await expect(page.locator('#ep133-global-progress')).toBeHidden();
    expect(puts(await requests(page)).map(r=>(r.raw[3]<<8)|r.raw[4])).toEqual([51]);
    expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(50))).toBeNull();
  });
}

test('REPITCH off never sends PUT for a truncated WAV and preserves the next valid file',async({page})=>{
  await open(page);
  const truncated=Buffer.from(wav().slice(0,-1));
  truncated.writeUInt32LE(truncated.length-8,4);
  await drop(page,2,{firstBytes:[...truncated]});
  await expect(page.locator('[data-slot="51"]')).toHaveAttribute('draggable','true');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  const log=await requests(page);
  expect(puts(log).map(r=>(r.raw[3]<<8)|r.raw[4])).toEqual([51]);
  expect(log.some(r=>r.sub===6)).toBe(false);
  expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(50))).toBeNull();
  expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(51))).toEqual(pcm);
});

test('Upload holds VERIFY until PCM GET completes, then starts the next file',async({page})=>{
  await open(page);
  await page.evaluate(()=>{
    window.__uploadHeldSnapshot=null;
    window.__fakeEp.holdNextGet(50,()=>{
      const heldAt=performance.now();
      // Allow the application microtasks and rendering to settle while the
      // response is held, but take all pre-release observations in-page. A
      // series of cross-process assertion RPCs can exceed the real 2s FILE
      // deadline before reaching release, and must not extend that deadline.
      requestAnimationFrame(()=>requestAnimationFrame(()=>{
        const progress=document.querySelector('#ep133-global-progress');
        const rect=progress?.getBoundingClientRect();
        const style=progress&&getComputedStyle(progress);
        window.__uploadHeldSnapshot={
          held:window.__fakeEp.hasHeldGet,
          heldMs:performance.now()-heldAt,
          partial:window.__fakeEp.requestLog.slice(window.__uploadReadbackStart).filter(r=>r.command===5),
          progressVisible:!!rect&&rect.width>0&&rect.height>0&&style.visibility!=='hidden'&&style.display!=='none',
          phase:document.querySelector('#ep133-global-progress-label')?.textContent,
          written:document.querySelectorAll('[data-slot="50"] [title="WRITTEN"]').length
        };
        window.__fakeEp.releaseHeldGet();
      }));
    });
  });
  await drop(page,2);
  await expect.poll(()=>page.evaluate(()=>window.__uploadHeldSnapshot!==null)).toBe(true);
  const snapshot=await page.evaluate(()=>window.__uploadHeldSnapshot);
  expect(snapshot.held).toBe(true);expect(snapshot.heldMs).toBeLessThan(2000);
  expect(puts(snapshot.partial)).toHaveLength(1);expect(gets(snapshot.partial).map(id)).toEqual([50]);
  expect(snapshot.progressVisible).toBe(true);expect(snapshot.phase).toContain('VERIFY');expect(snapshot.written).toBe(0);
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await expect(page.locator('[data-slot="51"]')).toHaveAttribute('draggable','true');
  const log=await requests(page);
  expect(gets(log).map(id)).toEqual([50,51]);
  const secondPut=log.findIndex(r=>r.sub===2&&r.type===0&&((r.raw[3]<<8)|r.raw[4])===51);
  // The first stream has four 96-byte pages and must finish before the second PUT.
  expect(log.slice(0,secondPut).filter(r=>r.sub===3&&r.type===1)).toHaveLength(4);
  expect(secondPut).toBeGreaterThan(0);
  expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(50))).toEqual(pcm);
  expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(51))).toEqual(pcm);
  expect(log.some(r=>r.sub===6)).toBe(false);
});

test('Upload held beyond FILE deadline locks Recovery and ignores a late GET response',async({page})=>{
  await open(page);
  await page.evaluate(()=>window.__fakeEp.holdNextGet(50));
  await drop(page,2);
  await expect.poll(()=>page.evaluate(()=>window.__fakeEp.hasHeldGet)).toBe(true);
  // Deliberately do not release until the real transport timeout and safety
  // lock have occurred. A late reply must not reopen that expired operation.
  await expect(page.locator('#ep133-status')).toContainText('SAFETY LOCK');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  await page.evaluate(async()=>{
    window.__fakeEp.releaseHeldGet();
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  });
  await expect(page.locator('#ep133-status')).toContainText('SAFETY LOCK');
  const log=await requests(page);
  expect(puts(log)).toHaveLength(1);expect(gets(log).map(id)).toEqual([50]);
  expect(log.some(r=>r.sub===6)).toBe(false);
  expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(50))).toEqual(pcm);
  expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(51))).toBeNull();
  await expect(page.locator('[data-slot="50"] [title="WRITTEN"]')).toHaveCount(0);
  await expect(page.locator('[data-slot="50"] [title="UNVERIFIED"]')).toHaveCount(1);
  const recovery=await page.evaluate(async()=>{
    const{listSampleRecoveryTransactions}=await import('/js/ep133/filesystem.js?v=20261001-1');
    return(await listSampleRecoveryTransactions()).filter(t=>t.operation==='upload').map(t=>({status:t.status,affected:t.recoveryDetail?.affectedSlots}));
  });
  expect(recovery).toContainEqual({status:'requires-recovery',affected:[50]});
});

for(const fault of ['corruptNextGet','truncateNextGet','rejectNextGet']){
  test('Upload '+fault+' cannot announce success, DELETE, retry or continue the batch',async({page})=>{
    await open(page);
    await page.evaluate(method=>window.__fakeEp[method](50),fault);
    await drop(page,2);
    await expect(page.locator('#ep133-status')).toContainText('SAFETY LOCK');
    await expect(page.locator('#ep133-global-progress')).toBeHidden();
    const log=await requests(page);
    expect(puts(log)).toHaveLength(1);expect(gets(log).map(id)).toEqual([50]);
    expect(log.some(r=>r.sub===6)).toBe(false);
    expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(50))).toEqual(pcm);
    expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(51))).toBeNull();
    await expect(page.locator('[data-slot="50"] [title="WRITTEN"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="50"]')).toHaveClass(/occupied/);
    await expect(page.locator('[data-slot="50"] [title="UNVERIFIED"]')).toHaveCount(1);
    const recovery=await page.evaluate(async()=>{
      const{listSampleRecoveryTransactions}=await import('/js/ep133/filesystem.js?v=20261001-1');
      return(await listSampleRecoveryTransactions()).filter(t=>t.operation==='upload').map(t=>({status:t.status,affected:t.recoveryDetail?.affectedSlots}));
    });
    expect(recovery).toContainEqual({status:'requires-recovery',affected:[50]});
  });
}

test('Upload receipt separates verified, unverified and untouched samples when a batch stops',async({page})=>{
  test.setTimeout(65000);
  await open(page);
  await page.evaluate(()=>window.__fakeEp.corruptNextGet(51));
  await drop(page,3);
  // Wait for both strict transactions to reach the actual readback safety lock.
  await expect(page.locator('#ep133-status')).toContainText('SAFETY LOCK',{timeout:20000});
  const receipt=page.locator('#error-message');
  await expect(receipt).toBeVisible();
  expect((await receipt.textContent()).split('\n')).toEqual([
    'COULD NOT UPLOAD:',
    '• SLOT 051 · incoming-1.wav · DEVICE WRITE NOT VERIFIED',
    '',
    'VERIFIED (1):',
    '• SLOT 050 · incoming-0.wav',
    '',
    'NOT ATTEMPTED (1):',
    '• SLOT 052 · incoming-2.wav'
  ]);
  await expect(receipt).toHaveCSS('white-space','pre-wrap');
  await expect(receipt).toHaveCSS('overflow-y','auto');
  await expect(page.locator('#ep133-status')).toContainText('SAFETY LOCK');
  const log=await requests(page);
  expect(puts(log).map(r=>(r.raw[3]<<8)|r.raw[4])).toEqual([50,51]);
  expect(gets(log).map(id)).toEqual([50,51]);
  expect(log.some(r=>r.sub===6)).toBe(false);
  expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(50))).toEqual(pcm);
  expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(52))).toBeNull();
});

test('Upload receipt identifies a partial batch as original after EP disconnect',async({page})=>{
  test.setTimeout(65000);
  await open(page);
  await page.evaluate(()=>window.__fakeEp.holdNextGet(51));
  await drop(page,3);
  await expect.poll(()=>page.evaluate(()=>window.__fakeEp.hasHeldGet),{timeout:20000}).toBe(true);
  await page.evaluate(()=>{
    window.__fakeEp.disconnect();
    window.__fakeEp.releaseHeldGet();
  });
  const receipt=page.locator('#error-message');
  await expect(receipt).toBeVisible();
  await expect(receipt).toContainText('EP CONNECTION CHANGED · SLOTS BELOW REFER TO THE ORIGINAL BATCH');
  await expect(receipt).toContainText('SLOT 050 · incoming-0.wav');
  await expect(receipt).toContainText('SLOT 052 · incoming-2.wav');
  const log=await requests(page);
  expect(puts(log).map(r=>(r.raw[3]<<8)|r.raw[4])).toEqual([50,51]);
  expect(log.some(r=>r.sub===6)).toBe(false);
  expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(52))).toBeNull();
});

test('REPITCH Upload reads back the transformed PCM actually sent in PUT pages',async({page})=>{
  await open(page,{repitch:true});await drop(page);
  await expect(page.locator('[data-slot="50"]')).toHaveAttribute('draggable','true');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  const log=await requests(page);
  const sent=log.filter(r=>r.sub===2&&r.type===1&&r.raw.length>4).flatMap(r=>r.raw.slice(4));
  expect(sent).not.toEqual(pcm);expect(sent.length).toBeGreaterThan(0);
  expect(await page.evaluate(()=>window.__fakeEp.sampleBytes(50))).toEqual(sent);
  expect(gets(log).map(id)).toEqual([50]);
  expect(await page.evaluate(()=>window.__fakeEp.snapshot().find(s=>s.id===50).meta['sound.pitch'])).toBe(-12);
});
