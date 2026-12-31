import {test,expect} from '@playwright/test';

function silentWav(frames=48000*12){
 const b=Buffer.alloc(44+frames*2);
 b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);
 b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
 b.writeUInt32LE(48000,24);b.writeUInt32LE(96000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);
 b.write('data',36);b.writeUInt32LE(frames*2,40);
 return b;
}

async function setup(page,{recording=false}={}){
 await page.route('https://cdnjs.cloudflare.com/**',r=>r.abort());
 await page.addInitScript(recording=>{
  const active=new Set(),probe=window.__previewLifecycle={active,context:null,closeCalls:0};
  const close=AudioContext.prototype.close;
  AudioContext.prototype.close=function(...args){
   if(this===probe.context)probe.closeCalls++;
   return close.apply(this,args);
  };
  const create=AudioContext.prototype.createBufferSource;
  AudioContext.prototype.createBufferSource=function(){
   const source=create.call(this),start=source.start.bind(source),stop=source.stop.bind(source);
   source.start=(...args)=>{start(...args);probe.context=this;active.add(source)};
   source.stop=(...args)=>{stop(...args);active.delete(source)};
   source.addEventListener('ended',()=>active.delete(source));
   return source;
  };
  if(recording)Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:Object.assign(new EventTarget(),{
   enumerateDevices:async()=>[{kind:'audioinput',deviceId:'lifecycle-test',label:'Synthetic silent input'}],
   getUserMedia:async request=>{
    if(request.audio?.deviceId?.exact!=='lifecycle-test')throw Error('wrong input');
    const context=new AudioContext(),source=context.createConstantSource(),dest=context.createMediaStreamDestination();
    source.offset.value=0;dest.channelCount=1;dest.channelCountMode='explicit';
    source.connect(dest);source.start();await context.resume();
    const until=performance.now()+3000;
    while(dest.stream.getAudioTracks()[0].getSettings().channelCount!==1){
     if(performance.now()>until)throw Error('mono input negotiation timeout');
     await new Promise(requestAnimationFrame);
    }
    probe.recordingContext=context;
    return dest.stream;
   }
  })});
 },recording);
 await page.goto('/');
 await page.locator('.playmode-control [data-value="loop"]').click();
 await page.locator('#audio-upload').setInputFiles({name:'lifecycle.wav',mimeType:'audio/wav',buffer:silentWav()});
 await expect(page.locator('#preview-window')).toBeVisible({timeout:30000});
 await expect(page.locator('#overlay')).toBeHidden();
}
const active=page=>page.evaluate(()=>window.__previewLifecycle.active.size);
const contextState=page=>page.evaluate(()=>window.__previewLifecycle.context?.state);
const player=page=>page.locator('#preview-window');
const play=page=>player(page).locator('.preview-play');

test('staying after the real unsaved Visuals recording navigation prompt keeps player controls usable',async({page})=>{
 await setup(page,{recording:true});
 await play(page).click();
 await expect.poll(()=>active(page)).toBe(1);
 await page.locator('#visuals-icon').click();
 await page.locator('[data-source]').selectOption('lifecycle-test');
 await page.locator('.vis-toolbar [data-action="start"]').click();
 await expect(page.locator('[data-audio-status]')).toContainText('LIVE');
 await page.locator('.vis-toolbar [data-action="recorder"]').click();
 const panel=page.locator('[data-recorder]');
 await page.locator('[data-rec-command="start"]').click();
 await expect.poll(async()=>Number(await panel.getAttribute('data-rec-frames'))).toBeGreaterThan(4096);
 await page.locator('[data-rec-command="stop"]').click();
 await expect(panel).toHaveAttribute('data-rec-state','done');
 const frames=await panel.getAttribute('data-rec-frames');
 await page.locator('[data-rec-command="hide"]').click();

 const pending=page.waitForEvent('dialog');
 await page.evaluate(()=>setTimeout(()=>location.reload(),0));
 const dialog=await pending;
 expect(dialog.type()).toBe('beforeunload');
 await dialog.dismiss(); // Native Stay. Navigation did not commit.
 await expect.poll(()=>contextState(page)).toBe('running');
 await expect(play(page)).toHaveAttribute('title','Pause');
 expect(await active(page)).toBe(1);
 await expect(page.locator('#results-list .result-item')).toHaveCount(1);
 await expect(panel).toHaveAttribute('data-rec-frames',frames);

 await player(page).locator('.preview-stop').click();
 await expect.poll(()=>active(page)).toBe(0);
 await play(page).click();
 await expect.poll(()=>active(page)).toBe(1);
 await expect(play(page)).toHaveAttribute('title','Pause');
 await expect(player(page).locator('.preview-play-status')).toBeHidden();
 await player(page).locator('.preview-stop').click();
 await page.locator('.vis-toolbar [data-action="recorder"]').click();
 await page.locator('[data-rec-command="discard"]').click();
 await page.locator('.vis-toolbar [data-action="stop"]').click();
 await page.evaluate(()=>window.__previewLifecycle.recordingContext.close());
});

test('persisted pagehide stops the player but keeps the preview context reusable, actual unload closes it',async({page})=>{
 await setup(page);
 await play(page).click();
 await expect.poll(()=>active(page)).toBe(1);
 // Exercise the page lifecycle event contract, without claiming physical BFCache admission.
 await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
 await expect.poll(()=>active(page)).toBe(0);
 await expect(play(page)).toHaveAttribute('title','Play');
 await expect.poll(()=>contextState(page)).toBe('suspended');
 await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
 expect(await active(page)).toBe(0);
 await play(page).click();
 await expect.poll(()=>active(page)).toBe(1);
 await expect.poll(()=>contextState(page)).toBe('running');
 await expect(play(page)).toHaveAttribute('title','Pause');
 await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:false})));
 await expect.poll(()=>active(page)).toBe(0);
 await expect.poll(()=>contextState(page)).toBe('closed');
});

test('persisted pagehide stops waveform audition without losing a local edit or starting on restore',async({page})=>{
 await setup(page);
 await player(page).locator('.preview-close').click();
 await page.locator('.result-item .edit-waveform').click();
 const gain=page.locator('[data-waveform-gain]');
 await gain.fill('-6');
 await expect(page.locator('[data-waveform-gain-label]')).toHaveText('-6 dB');
 await page.locator('[data-waveform-play]').click();
 await expect.poll(()=>active(page)).toBe(1);
 await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
 await expect.poll(()=>active(page)).toBe(0);
 await expect.poll(()=>contextState(page)).toBe('suspended');
 await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
 expect(await active(page)).toBe(0);
 await expect(gain).toHaveValue('-6');
 await page.locator('[data-waveform-play]').click();
 await expect.poll(()=>active(page)).toBe(1);
 await expect(page.locator('[data-waveform-play-status]')).toBeHidden();
 await page.locator('[data-waveform-close]').click();
 await expect.poll(()=>active(page)).toBe(0);
});

test('actual permitted navigation releases the active player audio source and its context',async({page})=>{
 await setup(page);
 await play(page).click();
 await expect.poll(()=>active(page)).toBe(1);
 await page.evaluate(()=>{
  window.addEventListener('pagehide',event=>{
   const probe=window.__previewLifecycle;
   // Same-origin sessionStorage survives the permitted, real navigation.
   sessionStorage.setItem('ko-player-lifecycle-exit',JSON.stringify({
    persisted:event.persisted,active:probe.active.size,closeCalls:probe.closeCalls
   }));
  },{once:true});
 });
 await page.goto('/?navigation=committed');
 const outcome=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('ko-player-lifecycle-exit')));
 expect(outcome).toEqual({
  persisted:false,active:0,closeCalls:1
 });
 await expect(page).toHaveURL(/navigation=committed/);
 await expect(page.locator('#preview-window')).toHaveCount(0);
});
