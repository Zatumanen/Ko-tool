import {test,expect} from '@playwright/test';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {writeWav} from '../../js/audio/independent/wav.js';

const fakeEpScript=path.join(path.dirname(fileURLToPath(import.meta.url)),'fake-ep-browser.js');
const encoder=new TextEncoder();
const chunk=(id,payload)=>{
  const bytes=new Uint8Array(8+payload.length+(payload.length&1));
  bytes.set(encoder.encode(id));new DataView(bytes.buffer).setUint32(4,payload.length,true);
  bytes.set(payload,8);return bytes;
};
const wav=(pitch=-12, extra={}, frames=12)=>{
  const fmt=new Uint8Array(16),f=new DataView(fmt.buffer);
  f.setUint16(0,1,true);f.setUint16(2,1,true);f.setUint32(4,32000,true);
  f.setUint32(8,64000,true);f.setUint16(12,2,true);f.setUint16(14,16,true);
  const json=encoder.encode(JSON.stringify({'sound.pitch':pitch,'sound.playmode':'oneshot',...extra}));
  const tng=new Uint8Array(12+json.length);tng.set(encoder.encode('INFO'));
  tng.set(encoder.encode('TNGE'),4);new DataView(tng.buffer).setUint32(8,json.length,true);
  tng.set(json,12);
  const chunks=[chunk('fmt ',fmt),chunk('LIST',tng),chunk('data',new Uint8Array(frames*2))];
  const bytes=new Uint8Array(12+chunks.reduce((n,b)=>n+b.length,0));
  bytes.set(encoder.encode('RIFF'));new DataView(bytes.buffer).setUint32(4,bytes.length-8,true);
  bytes.set(encoder.encode('WAVE'),8);
  let at=12;for(const c of chunks){bytes.set(c,at);at+=c.length;}
  return [...bytes];
};
const putRequests=requests=>requests.filter(r=>r.command===5&&r.sub===2);
const open=async page=>{
  await page.addInitScript({path:fakeEpScript});
  await page.goto('/');
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
};
const dropBatch=async(page,slot,files)=>{
  await page.locator(`[data-slot="${slot}"]`).scrollIntoViewIfNeeded();
  await page.evaluate(({slot,files})=>{
    const target=document.querySelector(`[data-slot="${slot}"]`);
    if(!target)throw Error('Expected empty device slot');
    const dt=new DataTransfer();
    files.forEach(({name,bytes})=>dt.items.add(new File([new Uint8Array(bytes)],name,{type:'audio/wav'})));
    target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt}));
    target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));
  },{slot,files});
};
const drop=(page,slot,bytes)=>dropBatch(page,slot,[{name:'incoming.wav',bytes}]);

test('My EP REPITCH starts ON and user can switch it OFF without FILE mutation',async({page})=>{
  await open(page);
  const checkbox=page.locator('#ep133-repitch-enabled');
  await expect(checkbox).toBeChecked();
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await checkbox.uncheck();
  await expect(checkbox).not.toBeChecked();
  await checkbox.check();
  const requests=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start),before);
  expect(putRequests(requests)).toEqual([]);
});

test('unverified legacy -12 WAV requires explicit consent; cancellation causes zero PUT',async({page})=>{
  await open(page);
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await drop(page,50,wav(-12));
  await expect(page.locator('#ep133-confirm-dialog')).toBeVisible();
  await expect(page.locator('#ep133-confirm-message')).toContainText('no verified');
  await page.locator('#ep133-confirm-cancel').click();
  await expect(page.locator('#ep133-confirm-dialog')).toBeHidden();
  const requests=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start),before);
  expect(putRequests(requests)).toEqual([]);
});

test('damaged RIFF/TNGE fails before FILE PUT or user confirmation',async({page})=>{
  await open(page);
  const broken=wav(-12),pos=broken.findIndex((v,i)=>v===84&&broken[i+1]===78&&broken[i+2]===71&&broken[i+3]===69);
  expect(pos).toBeGreaterThan(0);
  // Change the metadata JSON length but leave the outer RIFF envelope intact.
  broken[pos+4]=0xff;broken[pos+5]=0xff;broken[pos+6]=0xff;broken[pos+7]=0x7f;
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await drop(page,51,broken);
  await expect(page.locator('#ep133-confirm-dialog')).toBeHidden();
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  const requests=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start),before);
  expect(putRequests(requests)).toEqual([]);
});


test('batch with a later unsupported loop refuses all files before FILE PUT',async({page})=>{
  await open(page);
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await dropBatch(page,52,[
    {name:'old.wav',bytes:wav(-12)},
    {name:'unsafe.wav',bytes:wav(0,{'sound.loopstart':5})}
  ]);
  await expect(page.locator('.ep133-upload-choice-dialog')).toBeVisible();
  await page.locator('[data-upload-mode="sequential"]').click();
  await expect(page.locator('#ep133-confirm-dialog')).toBeHidden();
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  const changes=await page.evaluate(index=>window.__fakeEp.requestLog.slice(index),before);
  expect(putRequests(changes)).toEqual([]);
});

test('a later raw WAV with authored pitch refuses the entire drag batch without FILE PUT',async({page})=>{
 await open(page);
 const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
 await dropBatch(page,58,[
  {name:'raw.wav',bytes:wav(0)},
  {name:'pitched.wav',bytes:wav(5)}
 ]);
 await expect(page.locator('.ep133-upload-choice-dialog')).toBeVisible();
 await page.locator('[data-upload-mode="sequential"]').click();
 await expect(page.locator('#ep133-confirm-dialog')).toBeHidden();
 await expect(page.locator('#ep133-global-progress')).toBeHidden();
 const requests=await page.evaluate(index=>window.__fakeEp.requestLog.slice(index),before);
 expect(putRequests(requests)).toEqual([]);
 await expect(page.locator('[data-slot="58"]')).not.toHaveClass(/occupied/);
 await expect(page.locator('[data-slot="59"]')).not.toHaveClass(/occupied/);
});

test('content-verified SpeedUpperCut WAV is uploaded without a legacy prompt',async({page})=>{
  await open(page);
  const marked=await page.evaluate(async source=>{
    const {markSpeedUppercutWav}=await import('/js/ep133/repitchProvenance.js?v=20261113-1');
    return [...new Uint8Array(await (await markSpeedUppercutWav(new Blob([new Uint8Array(source)]))).arrayBuffer())];
  },wav(-12,{'envelope.release':255,'sound.rootnote':60},4096));
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await drop(page,54,marked);
  await expect(page.locator('[data-slot="54"]')).toHaveClass(/occupied/);
  await expect(page.locator('#ep133-confirm-dialog')).toBeHidden();
  const changes=await page.evaluate(index=>window.__fakeEp.requestLog.slice(index),before);
  expect(putRequests(changes).length).toBeGreaterThan(0);
});

test('raw WAV REPITCH uploads compensation metadata through the fake EP transport',async({page})=>{
  await open(page);
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await drop(page,55,wav(0,{},4096));
  await expect(page.locator('[data-slot="55"]')).toHaveClass(/occupied/);
  const result=await page.evaluate(index=>({
    requests:window.__fakeEp.requestLog.slice(index),
    sample:window.__fakeEp.snapshot().find(sample=>sample.id===55)
  }),before);
  expect(putRequests(result.requests).length).toBeGreaterThan(0);
  expect(result.sample?.meta?.['sound.pitch']).toBe(-12);
});


test('actual SpeedUpperCut crop dragged into My EP has trusted provenance and no second x2 prompt',async({page})=>{
  await page.addInitScript({path:fakeEpScript});
  await page.goto('/');
  await page.locator('#audio-upload').setInputFiles({
    name:'raw-edit.wav',mimeType:'audio/wav',
    buffer:Buffer.from(wav(0,{},4096))
  });
  await expect(page.locator('.result-item')).toHaveCount(1,{timeout:15000});
  await page.locator('#preview-window .preview-close').click();
  await page.locator('.edit-waveform').click();
  await expect(page.locator('#waveform-editor')).toBeVisible();
  await page.locator('[data-waveform-start]').fill('0.010');
  await page.locator('[data-waveform-start]').press('Tab');
  await page.locator('[data-waveform-apply]').click();
  await expect(page.locator('#waveform-editor')).toHaveCount(0);
  await expect(page.locator('.result-item')).toHaveAttribute('data-edited','true');

  const kind=await page.evaluate(async()=>{
    const item=[...window.__speedUpperCutFiles.values()][0];
    const {classifyRepitchInput}=await import('/js/ep133/repitchProvenance.js?v=20261113-1');
    return (await classifyRepitchInput(new Uint8Array(await item.result.blob.arrayBuffer()),{
      filename:'raw-edit_x2.wav'
    })).kind;
  });
  expect(kind).toBe('trusted');

  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED');
  await expect(page.locator('#ep133-global-progress')).toBeHidden();
  const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
  await page.evaluate(()=>{
    const target=document.querySelector('[data-slot="56"]');
    const row=document.querySelector('.result-item');
    if(!target||!row)throw new Error('Missing drag source or target');
    const dataTransfer=new DataTransfer();
    row.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer}));
    target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer}));
    target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer}));
    row.dispatchEvent(new DragEvent('dragend',{bubbles:true,cancelable:true,dataTransfer}));
  });
  await expect(page.locator('[data-slot="56"]')).toHaveClass(/occupied/);
  await expect(page.locator('#ep133-confirm-dialog')).toBeHidden();
  const result=await page.evaluate(index=>({
    requests:window.__fakeEp.requestLog.slice(index),
    sample:window.__fakeEp.snapshot().find(sample=>sample.id===56)
  }),before);
  expect(putRequests(result.requests).length).toBeGreaterThan(0);
  expect(result.sample?.meta?.['sound.pitch']).toBe(-12);
});

test('standard loop WAV cannot start raw REPITCH FILE PUT',async({page})=>{
 await open(page);
 const raw=writeWav({channels:1,format:'s16',sample_rate:46875,
   extra:{midi_root_note:65,loop_start:10,loop_end:90,bpm:96}},new Uint8Array(4096*2));
 const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
 await drop(page,60,[...raw]);
 await expect(page.locator('#error-message')).toContainText('REPITCH cannot safely preserve WAV sampler loop boundaries');
 await expect(page.locator('#ep133-global-progress')).toBeHidden();
 const commands=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start),before);
 expect(putRequests(commands)).toEqual([]);
 await expect(page.locator('[data-slot="60"]')).not.toHaveClass(/occupied/);
});

test('direct preparation retains a mixed tagged loop WAV but does not bypass the Fake EP playmode gate',async({page})=>{
 await open(page);
 await page.locator('#ep133-repitch-enabled').uncheck();
 const pcm=new Uint8Array(4096*2).fill(17);
 const source=writeWav({channels:1,format:'s16',sample_rate:46875,
   extra:{midi_root_note:65,loop_start:1024,loop_end:2047,bpm:96,
     json:JSON.stringify({'sound.pitch':0,'sound.playmode':'loop'})}},pcm);
 const prepared=await page.evaluate(async bytes=>{
  const {prepareEp133Sample}=await import('/js/ep133/audio.js?v=20261001-1');
  const result=await prepareEp133Sample(new File([new Uint8Array(bytes)],'tagged.wav',{type:'audio/wav'}));
  return {metadata:result.metadata,data:[...result.data]};
 },[...source]);
 expect(prepared.data).toEqual([...pcm]);
 expect(prepared.metadata).toMatchObject({
  'sound.pitch':0,'sound.playmode':'loop','sound.rootnote':65,'sound.bpm':96,
  'sound.loopstart':1024,'sound.loopend':2047
 });
 // The synthetic default device profile only authorizes specific
 // playmodes. This exact source must not open the unsupported loop mode.
 const before=await page.evaluate(()=>window.__fakeEp.requestLog.length);
 await drop(page,61,[...source]);
 await expect(page.locator('#error-message')).toContainText('COULD NOT UPLOAD');
 const commands=await page.evaluate(start=>window.__fakeEp.requestLog.slice(start),before);
 expect(putRequests(commands)).toEqual([]);
 await expect(page.locator('[data-slot="61"]')).not.toHaveClass(/occupied/);
});

test('direct OFF transfers a mixed tagged WAV in an already allowed playmode with sampler metadata',async({page})=>{
 await open(page);
 await page.locator('#ep133-repitch-enabled').uncheck();
 const source=writeWav({channels:1,format:'s16',sample_rate:46875,
   extra:{midi_root_note:65,loop_start:1024,loop_end:2047,bpm:96,
     json:JSON.stringify({'sound.pitch':0,'sound.playmode':'oneshot','envelope.release':255})}},new Uint8Array(4096*2));
 await drop(page,61,[...source]);
 await expect(page.locator('[data-slot="61"]')).toHaveClass(/occupied/);
 const sample=await page.evaluate(()=>window.__fakeEp.snapshot().find(sample=>sample.id===61));
 expect(sample.meta).toMatchObject({
  'sound.pitch':0,'sound.playmode':'oneshot','envelope.release':255,'sound.rootnote':65,'sound.bpm':96,
  'sound.loopstart':1024,'sound.loopend':2047
 });
});

test('reimporting a verified SpeedUpperCut WAV shows file-specific refusal and keeps existing and unrelated results',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',r=>r.abort());
 await page.goto('/');
 const source={name:'raw.wav',mimeType:'audio/wav',buffer:Buffer.from(wav(0,{},4096))};
 await page.locator('#audio-upload').setInputFiles(source);
 await expect(page.locator('#status-bar')).toContainText('Processed 1/1 audio file(s)',{timeout:15000});
 await expect(page.locator('.result-item')).toHaveCount(1);
 await page.locator('#preview-window .preview-close').click();
 const prepared=Buffer.from(await page.evaluate(async()=>{
  const item=[...window.__speedUpperCutFiles.values()][0];
  return [...new Uint8Array(await item.result.blob.arrayBuffer())];
 }));
 await page.locator('#audio-upload').setInputFiles([
   {name:'already.wav',mimeType:'audio/wav',buffer:prepared},
   {name:'legacy.wav',mimeType:'audio/wav',buffer:Buffer.from(wav(-12,{},4096))},
   {...source,name:'other.wav'}
 ]);
 await expect(page.locator('#status-bar')).toContainText('Processed 1/3 audio file(s)',{timeout:15000});
 await expect(page.locator('#errors-tab')).toContainText('already.wav');
 await expect(page.locator('#errors-tab')).toContainText('already prepared by SpeedUpperCut');
 await expect(page.locator('#errors-tab')).toContainText('legacy.wav');
 await expect(page.locator('#errors-tab')).toContainText('REPITCH origin is unverified');
 await expect(page.locator('#error-message')).toContainText('The successful files are available.');
 await expect(page.locator('.result-item')).toHaveCount(2);
 expect(Buffer.from(await page.evaluate(async()=>{
  const item=[...window.__speedUpperCutFiles.values()][0];
  return [...new Uint8Array(await item.result.blob.arrayBuffer())];
 }))).toEqual(prepared);
});
