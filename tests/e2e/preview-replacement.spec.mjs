import {test,expect} from '@playwright/test';

function wav(frames=48000){
 const b=Buffer.alloc(44+frames*2);
 b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);
 b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
 b.writeUInt32LE(48000,24);b.writeUInt32LE(96000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);
 b.write('data',36);b.writeUInt32LE(frames*2,40);
 for(let i=0;i<frames;i++)b.writeInt16LE(Math.round(8000*Math.sin(i*.14)),44+i*2);
 return b;
}

test('replacing a looping converted preview stops the old playback',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.addInitScript(()=>{
  const create=AudioContext.prototype.createBufferSource;
  const active=new Set();
  window.activePreviewSources=active;
  AudioContext.prototype.createBufferSource=function(){
   const source=create.call(this);
   const start=source.start.bind(source),stop=source.stop.bind(source);
   source.start=(...args)=>{start(...args);active.add(source);};
   source.stop=(...args)=>{stop(...args);active.delete(source);};
   source.addEventListener('ended',()=>active.delete(source));
   return source;
  };
 });
 await page.goto('/');
 await page.locator('.playmode-control [data-value="loop"]').click();
 await page.locator('#audio-upload').setInputFiles(['first.wav','second.wav'].map(name=>({name,mimeType:'audio/wav',buffer:wav()})));
 const rows=page.locator('#results-list .result-item');
 await expect(rows).toHaveCount(2);
 await expect(page.locator('#overlay')).not.toBeVisible();
 await rows.filter({hasText:'first_x2.wav'}).getByRole('button',{name:'Preview'}).click();
 await expect(page.locator('.preview-file')).toHaveText('first_x2.wav');
 await page.locator('.preview-play').click();
 await expect.poll(()=>page.evaluate(()=>window.activePreviewSources.size)).toBe(1);
 await page.locator('.preview-minimize').click();
 await rows.filter({hasText:'second_x2.wav'}).getByRole('button',{name:'Preview'}).click();
 await expect(page.locator('.preview-file')).toHaveText('second_x2.wav');
 await expect.poll(()=>page.evaluate(()=>window.activePreviewSources.size)).toBe(0);
 await page.locator('.preview-play').click();
 await expect.poll(()=>page.evaluate(()=>window.activePreviewSources.size)).toBe(1);
 await page.locator('.preview-close').click();
 await expect.poll(()=>page.evaluate(()=>window.activePreviewSources.size)).toBe(0);
});

test('focused preview slider seeks once per arrow key and still supports Escape',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({name:'seek.wav',mimeType:'audio/wav',buffer:wav(24*48000)});
 const slider=page.getByRole('slider',{name:'Playback position'});
 await expect(slider).toHaveAttribute('aria-valuenow','0',{timeout:30000});
 await slider.focus();
 await slider.press('ArrowRight');
 // The 24-second input becomes a 12-second x2 preview: one seek is ~42%, two ~83%.
 await expect(slider).toHaveAttribute('aria-valuenow','42');
 await slider.press('ArrowLeft');
 await expect(slider).toHaveAttribute('aria-valuenow','0');
 await slider.press('Escape');
 await expect(slider).toHaveCount(0);
});

test('seeking to the end during one-shot playback stops until another Play',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({name:'end.wav',mimeType:'audio/wav',buffer:wav(12*48000)});
 const player=page.locator('#preview-window'),slider=player.getByRole('slider',{name:'Playback position'});
 const play=player.locator('.preview-play');
 await expect(player).toBeVisible({timeout:30000});
 await play.click();
 await expect(play).toHaveAttribute('title','Pause');
 await player.getByTitle('Go to end').click();
 await expect(slider).toHaveAttribute('aria-valuenow','100');
 await expect(play).toHaveAttribute('title','Play');
 await play.click();
 await expect(play).toHaveAttribute('title','Pause');
 expect(Number(await slider.getAttribute('aria-valuenow'))).toBeLessThan(20);
 await player.getByRole('button',{name:'Close',exact:true}).click();
});

test('Escape handled by My EP search leaves the independent K.O. Play II window open',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.addInitScript({path:new URL('./fake-ep-browser.js',import.meta.url).pathname});
 await page.goto('/');
 await page.locator('#my-ep-icon').click();
 await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
 await page.locator('#audio-upload').setInputFiles({name:'Two windows.wav',mimeType:'audio/wav',buffer:wav()});
 const preview=page.locator('#preview-window');
 await expect(preview).toBeVisible();
 await expect(page.locator('#overlay')).toBeHidden();

 const search=page.locator('#ep133-sample-search');
 await search.focus();
 await search.fill('kick');
 await expect(search).toBeFocused();
 await expect(search).toHaveValue('kick');
 await expect(preview).toBeVisible();
 await search.press('Escape');
 await expect(search).toHaveValue('');
 await expect(search).toBeFocused();
 await expect(preview).toBeVisible();

 const slider=preview.getByRole('slider',{name:'Playback position'});
 await slider.focus();
 await slider.press('Escape');
 await expect(preview).toHaveCount(0);
 await expect(search).toBeVisible();
});

test('K.O. Play II waits for audio resume, reports rejection and retries on Play',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 const errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 await page.addInitScript(()=>{
  const NativeContext=window.AudioContext;
  window.AudioContext=class extends NativeContext{
   constructor(...args){super(...args);window.previewContext=this;}
  };
 });
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({name:'resume.wav',mimeType:'audio/wav',buffer:wav(12*48000)});
 const player=page.locator('#preview-window'),play=player.locator('.preview-play');
 await expect(player).toBeVisible({timeout:30000});
 await page.evaluate(async()=>{
  const context=window.previewContext;
  await context.suspend();
  const resume=context.resume.bind(context);
  context.resume=()=>new Promise((_,reject)=>{window.rejectPreviewResume=()=>{
   context.resume=resume;
   reject(new DOMException('Fixture resume denied','NotAllowedError'));
  };});
 });
 await play.click();
 await expect.poll(()=>page.evaluate(()=>typeof window.rejectPreviewResume)).toBe('function');
 const pendingTitle=await play.getAttribute('title');
 await page.evaluate(()=>window.rejectPreviewResume());
 expect(pendingTitle).not.toBe('Pause');
 await expect(player.getByRole('status')).toContainText('Playback could not start');
 await expect(play).toHaveAttribute('title','Play');
 expect(errors).toEqual([]);
 await play.click();
 await expect(play).toHaveAttribute('title','Pause');
 await expect(player.getByRole('status')).toBeHidden();
 await player.getByRole('button',{name:'Close',exact:true}).click();
});

test('closing then replacing a preview or pressing STOP cancels its pending audio resume',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.addInitScript(()=>{
  const NativeContext=window.AudioContext;
  window.AudioContext=class extends NativeContext{
   constructor(...args){super(...args);window.previewContext=this;}
  };
 });
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles(['pending.wav','replacement.wav'].map(name=>({name,mimeType:'audio/wav',buffer:wav(12*48000)})));
 const rows=page.locator('#results-list .result-item'),player=page.locator('#preview-window');
 await expect(rows).toHaveCount(2);
 await expect(page.locator('#overlay')).not.toBeVisible();
 await rows.filter({hasText:'pending_x2.wav'}).getByRole('button',{name:'Preview'}).click();
 await expect(player.locator('.preview-file')).toHaveText('pending_x2.wav');
 await page.evaluate(async()=>{
  const context=window.previewContext;
  await context.suspend();
  window.previewStarts=0;
  const createSource=context.createBufferSource.bind(context);
  context.createBufferSource=()=>{
   const source=createSource(),start=source.start.bind(source);
   source.start=(...args)=>{window.previewStarts++;return start(...args);};
   return source;
  };
  const resume=context.resume.bind(context);
  window.holdPreviewResume=async()=>{
   await context.suspend();
   window.finishPreviewResume=null;
   context.resume=()=>new Promise((resolve,reject)=>{window.finishPreviewResume=()=>{
    context.resume=resume;
    return resume().then(resolve,reject);
   };});
  };
  await window.holdPreviewResume();
 });
 await player.locator('.preview-play').click();
 await expect.poll(()=>page.evaluate(()=>typeof window.finishPreviewResume)).toBe('function');
 await player.getByTitle('Stop',{exact:true}).click();
 await page.evaluate(()=>window.finishPreviewResume());
 expect(await page.evaluate(()=>window.previewStarts)).toBe(0);
 await expect(player.locator('.preview-play')).toHaveAttribute('title','Play');
 await page.evaluate(()=>window.holdPreviewResume());
 await player.locator('.preview-play').click();
 await expect.poll(()=>page.evaluate(()=>typeof window.finishPreviewResume)).toBe('function');
 await player.getByRole('button',{name:'Close',exact:true}).click();
 await rows.filter({hasText:'replacement_x2.wav'}).getByRole('button',{name:'Preview'}).click();
 await expect(player.locator('.preview-file')).toHaveText('replacement_x2.wav');
 await page.evaluate(()=>window.finishPreviewResume());
 expect(await page.evaluate(()=>window.previewStarts)).toBe(0);
 await expect(player.locator('.preview-play')).toHaveAttribute('title','Play');
 await player.locator('.preview-play').click();
 expect(await page.evaluate(()=>window.previewStarts)).toBe(1);
 await player.getByRole('button',{name:'Close',exact:true}).click();
});
