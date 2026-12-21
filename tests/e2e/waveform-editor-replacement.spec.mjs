import {test,expect} from '@playwright/test';

function tone(seconds){
 const rate=48000,frames=rate*seconds;
 const bytes=Buffer.alloc(44+frames*2),period=Buffer.alloc(rate*2);
 bytes.write('RIFF',0);bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);
 bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);
 bytes.writeUInt32LE(rate,24);bytes.writeUInt32LE(rate*2,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);
 bytes.write('data',36);bytes.writeUInt32LE(frames*2,40);
 for(let i=0;i<rate;i++)period.writeInt16LE(Math.round(Math.sin(i*Math.PI/60)*12000),i*2);
 for(let i=0;i<seconds;i++)period.copy(bytes,44+period.length*i);
 return bytes;
}

test('a keyboard replacement tears down the old waveform playback',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.addInitScript(()=>{
  const create=AudioContext.prototype.createBufferSource;
  window.waveSources=[];
  AudioContext.prototype.createBufferSource=function(){
   const source=create.call(this), metrics={active:false,stops:0,disconnects:0};
   const start=source.start.bind(source),stop=source.stop.bind(source),disconnect=source.disconnect.bind(source);
   window.waveSources.push(metrics);
   source.start=(...args)=>{start(...args);metrics.active=true;};
   source.stop=(...args)=>{stop(...args);metrics.active=false;metrics.stops++;};
   source.disconnect=(...args)=>{disconnect(...args);metrics.disconnects++;};
   source.addEventListener('ended',()=>{metrics.active=false;});
   return source;
  };
 });
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles([
  {name:'first.wav',mimeType:'audio/wav',buffer:tone(32)},
  {name:'second.wav',mimeType:'audio/wav',buffer:tone(10)}
 ]);
 const rows=page.locator('#results-list .result-item');
 await expect(rows).toHaveCount(2,{timeout:30000});
 await expect(page.locator('#overlay')).not.toBeVisible();
 await rows.filter({hasText:'first_x2.wav'}).getByRole('button',{name:'Edit',exact:true}).click();
 const play=page.locator('[data-waveform-play]');
 await play.evaluate(button=>{window.firstWaveEditor=button.closest('#waveform-editor');});
 await play.click();
 expect(await page.evaluate(()=>window.waveSources[0]?.active)).toBe(true);
 // Focus the preceding tab stop so the regression uses one native Tab rather than
 // waiting for many automation round trips while a real selection is playing.
 await rows.filter({hasText:'first_x2.wav'}).getByRole('button',{name:'Download',exact:true}).focus();
 await page.keyboard.press('Tab');
 await expect(rows.filter({hasText:'second_x2.wav'}).getByRole('button',{name:'Edit',exact:true})).toBeFocused();
 // Ensure replacement, rather than finish of the synthetic selection, ends playback.
 expect(await page.evaluate(()=>window.waveSources[0]?.active)).toBe(true);
 await page.keyboard.press('Enter');
 await page.waitForFunction(()=>!window.firstWaveEditor.isConnected);
 await expect(page.locator('#waveform-editor')).toHaveCount(1);
 expect(await page.evaluate(()=>window.waveSources[0])).toEqual({active:false,stops:1,disconnects:1});
 await play.click();
 expect(await page.evaluate(()=>window.waveSources[1]?.active)).toBe(true);
 await page.locator('[data-waveform-cancel]').click();
 await expect(page.locator('#waveform-editor')).toHaveCount(0);
 expect(await page.evaluate(()=>window.waveSources[1])).toEqual({active:false,stops:1,disconnects:1});
});

test('waveform Play Selection waits for audio, handles failure and cancels late resume',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 const errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 await page.addInitScript(()=>{
  const NativeContext=window.AudioContext;
  window.AudioContext=class extends NativeContext{
   constructor(...args){super(...args);window.waveContext=this;}
  };
 });
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({
  name:'selection.wav',mimeType:'audio/wav',buffer:tone(12)
 });
 await page.getByRole('button',{name:'Edit',exact:true}).click();
 const editor=page.locator('#waveform-editor'),play=editor.locator('[data-waveform-play]');
 await expect(play).toBeVisible();
 await page.evaluate(async()=>{
  const context=window.waveContext,nativeResume=context.resume.bind(context);
  const nativeCreate=context.createBufferSource.bind(context);
  window.selectionStarts=0;
  context.createBufferSource=()=>{
   const source=nativeCreate(),start=source.start.bind(source);
   source.start=(...args)=>{window.selectionStarts++;return start(...args);};
   return source;
  };
  window.holdSelectionResume=async()=>{
   await context.suspend();
   window.settleSelectionResume=null;
   context.resume=()=>new Promise((resolve,reject)=>{window.settleSelectionResume=()=>{
    context.resume=nativeResume;
    return nativeResume().then(resolve,reject);
   };});
  };
  await context.suspend();
  context.resume=()=>new Promise((_,reject)=>{window.rejectSelectionResume=()=>{
   context.resume=nativeResume;
   reject(new DOMException('Controlled selection resume rejection','NotAllowedError'));
  };});
 });
 await play.click();
 await expect.poll(()=>page.evaluate(()=>typeof window.rejectSelectionResume)).toBe('function');
 const pendingStarts=await page.evaluate(()=>window.selectionStarts);
 await page.evaluate(()=>window.rejectSelectionResume());
 expect(pendingStarts).toBe(0);
 await expect(editor.locator('[data-waveform-play-status]')).toContainText('Playback could not start');
 expect(errors).toEqual([]);
 await play.click();
 await expect.poll(()=>page.evaluate(()=>window.selectionStarts)).toBe(1);
 await expect(editor.locator('[data-waveform-play-status]')).toBeHidden();
 await editor.locator('[data-waveform-stop]').click();
 await page.evaluate(()=>window.holdSelectionResume());
 await play.click();
 await expect.poll(()=>page.evaluate(()=>typeof window.settleSelectionResume)).toBe('function');
 await editor.locator('[data-waveform-stop]').click();
 await page.evaluate(()=>window.settleSelectionResume());
 expect(await page.evaluate(()=>window.selectionStarts)).toBe(1);
 await page.evaluate(()=>window.holdSelectionResume());
 await play.click();
 await expect.poll(()=>page.evaluate(()=>typeof window.settleSelectionResume)).toBe('function');
 await editor.locator('[data-waveform-cancel]').click();
 await page.evaluate(()=>window.settleSelectionResume());
 await expect(editor).toHaveCount(0);
 expect(await page.evaluate(()=>window.selectionStarts)).toBe(1);
 expect(errors).toEqual([]);
});
