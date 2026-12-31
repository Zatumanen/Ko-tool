import{test,expect}from '@playwright/test';

const wav16Mono=(sampleRate=48000,frames=48000)=>{
  const dataSize=frames*2;
  const buffer=Buffer.alloc(44+dataSize);
  buffer.write('RIFF',0);buffer.writeUInt32LE(36+dataSize,4);buffer.write('WAVE',8);
  buffer.write('fmt ',12);buffer.writeUInt32LE(16,16);buffer.writeUInt16LE(1,20);
  buffer.writeUInt16LE(1,22);buffer.writeUInt32LE(sampleRate,24);
  buffer.writeUInt32LE(sampleRate*2,28);buffer.writeUInt16LE(2,32);buffer.writeUInt16LE(16,34);
  buffer.write('data',36);buffer.writeUInt32LE(dataSize,40);
  for(let index=0;index<frames;index++){
    const sample=Math.round(Math.sin(index/37)*9000);
    buffer.writeInt16LE(sample,44+index*2);
  }
  return buffer;
};


const transientWav=(sampleRate=48000,seconds=2)=>{
  const frames=Math.floor(sampleRate*seconds);
  const buffer=wav16Mono(sampleRate,frames);
  for(let index=0;index<frames;index++)buffer.writeInt16LE(0,44+index*2);
  for(const second of [.30,.80,1.30]){
    const start=Math.floor(second*sampleRate);
    const length=Math.floor(.09*sampleRate);
    for(let offset=0;offset<length&&start+offset<frames;offset++){
      const envelope=Math.exp(-offset/(sampleRate*.018));
      const sample=Math.max(-32767,Math.min(32767,Math.round(Math.sin(offset*.42)*26000*envelope)));
      buffer.writeInt16LE(sample,44+(start+offset)*2);
    }
  }
  return buffer;
};

test('SpeedUpperCut waveform editor crops, adjusts gain, normalizes and replaces the EP-ready result',async({page})=>{
  await page.goto('/');
  const wav=wav16Mono();
  await page.locator('#audio-upload').setInputFiles({
    name:'waveform-test.wav',
    mimeType:'audio/wav',
    buffer:wav
  });

  await expect(page.locator('.result-item')).toHaveCount(1,{timeout:15000});
  await expect(page.locator('.result-item .edit-waveform')).toBeVisible();
  await page.locator('#preview-window .preview-close').click();

  const before=await page.evaluate(()=>{
    const item=[...window.__speedUpperCutFiles.values()][0];
    return{
      duration:item?.result?.epStorage?.duration,
      size:item?.result?.blob?.size,
      length:item?.result?.buffer?.length
    };
  });
  expect(before.duration).toBeGreaterThan(.45);
  expect(before.duration).toBeLessThan(.55);

  await page.locator('.edit-waveform').click();
  await expect(page.locator('#waveform-editor')).toBeVisible();
  await expect(page.locator('[data-waveform-canvas]')).toBeVisible();

  await page.locator('[data-waveform-start]').fill('0.100');
  await page.locator('[data-waveform-start]').press('Tab');
  await page.locator('[data-waveform-end]').fill('0.300');
  await page.locator('[data-waveform-end]').press('Tab');
  await expect(page.locator('[data-waveform-duration]')).toHaveText('00:00.200');

  await page.locator('[data-waveform-zoom]').fill('4');
  await expect(page.locator('[data-waveform-zoom-label]')).toHaveText('4×');
  await page.locator('[data-waveform-gain]').fill('-6');
  await expect(page.locator('[data-waveform-gain-label]')).toHaveText('-6 dB');
  await page.locator('[data-waveform-normalize]').check();

  await page.locator('[data-waveform-apply]').click();
  await expect(page.locator('#waveform-editor')).toHaveCount(0);
  await expect(page.locator('.result-item')).toHaveAttribute('data-edited','true');

  const after=await page.evaluate(()=>{
    const item=[...window.__speedUpperCutFiles.values()][0];
    return{
      duration:item?.result?.epStorage?.duration,
      size:item?.result?.blob?.size,
      length:item?.result?.buffer?.length,
      edit:item?.result?.edit,
      type:item?.result?.blob?.type
    };
  });
  expect(after.duration).toBeGreaterThan(.19);
  expect(after.duration).toBeLessThan(.21);
  expect(after.duration).toBeLessThan(before.duration);
  expect(after.length).toBeLessThan(before.length);
  expect(after.edit).toMatchObject({start:.1,end:.3,gainDb:-6,normalize:true});
  expect(after.type).toBe('audio/wav');
  expect(after.size).toBeGreaterThan(100);
  const provenance=await page.evaluate(async()=>{
    const item=[...window.__speedUpperCutFiles.values()][0];
    const {classifyRepitchInput}=await import('/js/ep133/repitchProvenance.js?v=20261113-1');
    return classifyRepitchInput(new Uint8Array(await item.result.blob.arrayBuffer()),{filename:'edited.wav'});
  });
  expect(provenance.kind).toBe('trusted');

  await page.locator('.result-item .download').last().click();
});


test('SpeedUpperCut refuses to tag a crop when the source PCM no longer matches its provenance',async({page})=>{
  await page.goto('/');
  await page.locator('#audio-upload').setInputFiles({
    name:'provenance-tamper.wav',mimeType:'audio/wav',buffer:wav16Mono(48000,24000)
  });
  await expect(page.locator('.result-item')).toHaveCount(1,{timeout:15000});
  await page.locator('#preview-window .preview-close').click();
  await page.evaluate(async()=>{
    const item=[...window.__speedUpperCutFiles.values()][0];
    const bytes=new Uint8Array(await item.result.blob.arrayBuffer());
    const view=new DataView(bytes.buffer);
    let edited=false;
    for(let offset=12;offset+8<=bytes.length;){
      const name=String.fromCharCode(...bytes.subarray(offset,offset+4));
      const size=view.getUint32(offset+4,true);
      if(name==='data'&&size>0){bytes[offset+8]^=1;edited=true;break;}
      offset+=8+size+(size&1);
    }
    if(!edited)throw new Error('Expected PCM data in SpeedUpperCut WAV');
    item.result.blob=new Blob([bytes],{type:'audio/wav'});
  });
  await page.locator('.edit-waveform').click();
  await page.locator('[data-waveform-apply]').click();
  await expect(page.locator('#error-dialog')).toBeVisible();
  await expect(page.locator('#error-message')).toContainText('PCM changed');
  await page.locator('#error-ok').click();
  await expect(page.locator('#waveform-editor')).toBeVisible();
  await expect(page.locator('.result-item')).not.toHaveAttribute('data-edited','true');
});

test('waveform editor Reset restores full-range selection and neutral processing controls',async({page})=>{
  await page.goto('/');
  await page.locator('#audio-upload').setInputFiles({
    name:'waveform-reset.wav',
    mimeType:'audio/wav',
    buffer:wav16Mono(48000,24000)
  });
  await expect(page.locator('.edit-waveform')).toBeVisible({timeout:15000});
  await page.locator('#preview-window .preview-close').click();
  await page.locator('.edit-waveform').click();

  const originalEnd=Number(await page.locator('[data-waveform-end]').inputValue());
  await page.locator('[data-waveform-start]').fill('0.050');
  await page.locator('[data-waveform-start]').press('Tab');
  await page.locator('[data-waveform-gain]').fill('9');
  await page.locator('[data-waveform-normalize]').check();
  await page.locator('[data-waveform-zoom]').fill('8');
  await page.locator('[data-waveform-reset]').click();

  expect(Number(await page.locator('[data-waveform-start]').inputValue())).toBe(0);
  expect(Number(await page.locator('[data-waveform-end]').inputValue())).toBeCloseTo(originalEnd,2);
  await expect(page.locator('[data-waveform-gain]')).toHaveValue('0');
  await expect(page.locator('[data-waveform-zoom]')).toHaveValue('1');
  await expect(page.locator('[data-waveform-normalize]')).not.toBeChecked();
});


test('waveform chop modes detect transients, build even slices, allow manual marker edits and export ZIP',async({page})=>{
  await page.goto('/');
  await page.locator('#auto-trim').uncheck();
  await page.locator('#audio-upload').setInputFiles({
    name:'transients.wav',
    mimeType:'audio/wav',
    buffer:transientWav()
  });
  await expect(page.locator('.edit-waveform')).toBeVisible({timeout:15000});
  await page.locator('#preview-window .preview-close').click();
  await page.locator('.edit-waveform').click();

  await page.locator('[data-chop-target]').fill('4');
  await page.locator('[data-chop-target]').press('Tab');
  await page.locator('[data-chop-mode="transients"]').click();
  await expect(page.locator('[data-chop-mode="transients"]')).toHaveClass(/active/);
  await expect.poll(async()=>{
    const text=await page.locator('[data-chop-status]').textContent();
    return Number(String(text).match(/\d+/)?.[0]||0);
  }).toBeGreaterThan(1);

  await page.locator('[data-chop-mode="even"]').click();
  await expect(page.locator('[data-chop-status]')).toHaveText('4 SLICES');
  await expect(page.locator('[data-chop-mode="even"]')).toHaveClass(/active/);

  const canvas=page.locator('[data-waveform-canvas]');
  const box=await canvas.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.dblclick(box.x+box.width*.36,box.y+box.height*.5);
  await expect(page.locator('[data-chop-mode="manual"]')).toHaveClass(/active/);
  await expect(page.locator('[data-chop-status]')).toHaveText('5 SLICES');
  await expect(page.locator('[data-chop-remove]')).toBeEnabled();

  await page.locator('[data-chop-remove]').click();
  await expect(page.locator('[data-chop-status]')).toHaveText('4 SLICES');

  await page.evaluate(()=>{
    window.__savedChopZip=null;
    window.showSaveFilePicker=async options=>{
      const record={name:options?.suggestedName||'',size:0,type:'',entries:[]};
      window.__savedChopZip=record;
      return{
        async createWritable(){
          return{
            async write(blob){
              record.size=blob?.size||0;record.type=blob?.type||'';
              const bytes=new Uint8Array(await blob.arrayBuffer()),view=new DataView(bytes.buffer);
              const {classifyRepitchInput}=await import('/js/ep133/repitchProvenance.js?v=20261113-1');
              let offset=0;
              while(offset+30<=bytes.length&&view.getUint32(offset,true)===0x04034b50){
                const compressed=view.getUint32(offset+18,true);
                const nameSize=view.getUint16(offset+26,true);
                const extraSize=view.getUint16(offset+28,true);
                const name=new TextDecoder().decode(bytes.subarray(offset+30,offset+30+nameSize));
                const dataOffset=offset+30+nameSize+extraSize;
                const verdict=await classifyRepitchInput(bytes.subarray(dataOffset,dataOffset+compressed),{filename:name});
                record.entries.push({name,kind:verdict.kind});
                offset=dataOffset+compressed;
              }
            },
            async close(){record.closed=true;}
          };
        }
      };
    };
  });
  await page.locator('[data-chop-export]').click();
  await expect.poll(()=>page.evaluate(()=>window.__savedChopZip)).toMatchObject({
    name:'transients_x2_chops.zip',
    type:'application/zip',
    closed:true
  });
  expect(await page.evaluate(()=>window.__savedChopZip.size)).toBeGreaterThan(200);
  const entries=await page.evaluate(()=>window.__savedChopZip.entries);
  expect(entries).toHaveLength(4);
  expect(entries.every(entry=>entry.kind==='trusted')).toBe(true);
  await expect(page.locator('#status-bar')).toContainText('Exported 4 chops');
});


test('reference AudioEngine preserves LOOP playmode and x2 pitch compensation in the actual WAV',async({page})=>{await page.goto('/');await page.locator('.playmode-control [data-value="loop"]').click();await page.locator('#auto-trim').uncheck();await page.locator('#audio-upload').setInputFiles({name:'reference-metadata.wav',mimeType:'audio/wav',buffer:wav16Mono(48000,12000)});await expect(page.locator('.result-item')).toHaveCount(1,{timeout:15000});const result=await page.evaluate(async()=>{const item=[...window.__speedUpperCutFiles.values()][0],bytes=new Uint8Array(await item.result.blob.arrayBuffer());const{parseKo2Metadata,parseWavAudioMeta}=await import('./js/ep133/audio.js?v=20261001-1');const metadata=parseKo2Metadata(bytes),wav=parseWavAudioMeta(bytes);if(!metadata)throw new Error('Teenage Engineering metadata not found');if(!wav)throw new Error('WAV metadata not found');return{metadata,sampleRate:wav.rate,duration:item.result.epStorage.duration};});expect(result.metadata['sound.playmode']).toBe('loop');expect(result.metadata['sound.pitch']).toBe(-12);expect(result.metadata['time.mode']).toBe('off');expect(result.sampleRate).toBe(46875);expect(result.duration).toBeGreaterThan(.12);expect(result.duration).toBeLessThan(.13);});

test('clearing results during pending chop ZIP preparation cannot start an obsolete save',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({
  name:'discard-chops.wav',mimeType:'audio/wav',buffer:wav16Mono(48000,6000)
 });
 await expect(page.locator('#preview-window')).toBeVisible();
 await page.locator('#preview-window .preview-close').click();
 await page.locator('.edit-waveform').click();
 await page.locator('[data-chop-target]').fill('4');
 await page.locator('[data-chop-target]').press('Tab');
 await page.locator('[data-chop-mode="even"]').click();
 await expect(page.locator('[data-chop-status]')).toHaveText('4 SLICES');
 const downloaded=[];
 page.on('download',file=>downloaded.push(file.suggestedFilename()));
 await page.evaluate(()=>{
  const read=Blob.prototype.arrayBuffer;
  window.chopExportButton=document.querySelector('[data-chop-export]');
  window.chopPickerCalls=[];window.chopZipReads=0;
  Blob.prototype.arrayBuffer=function(...args){
   if(!new Error().stack?.includes('/js/zip.js?'))return read.apply(this,args);
   if(++window.chopZipReads!==1)return read.apply(this,args);
   const blob=this;
   return new Promise((resolve,reject)=>{
    window.releaseChopZip=()=>{
     Blob.prototype.arrayBuffer=read;
     read.apply(blob,args).then(resolve,reject);
    };
   });
  };
  window.showSaveFilePicker=async({suggestedName})=>{
   window.chopPickerCalls.push(suggestedName);
   return {createWritable:async()=>({write:async()=>{},close:async()=>{}})};
  };
 });
 await page.locator('[data-chop-export]').click();
 await expect.poll(()=>page.evaluate(()=>typeof window.releaseChopZip)).toBe('function');
 await page.locator('[data-waveform-close]').click();
 await page.locator('#clear-button').click();
 await expect(page.locator('#status-bar')).toHaveText('File list cleared');
 await page.evaluate(()=>window.releaseChopZip());
 // The detached button's finally-path proves the old async click settled.
 await expect.poll(()=>page.evaluate(()=>window.chopExportButton.textContent)).toBe('EXPORT CHOPS');
 expect(await page.evaluate(()=>window.chopPickerCalls)).toEqual([]);
 expect(downloaded).toEqual([]);
 await expect(page.locator('#status-bar')).toHaveText('File list cleared');
 await expect(page.locator('.result-item')).toHaveCount(0);
});

test('an already chosen chop destination finishes once, without updating cleared results',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({
  name:'keep-authorized-chops.wav',mimeType:'audio/wav',buffer:wav16Mono(48000,6000)
 });
 await expect(page.locator('#preview-window')).toBeVisible();
 await page.locator('#preview-window .preview-close').click();
 await page.locator('.edit-waveform').click();
 await page.locator('[data-chop-mode="even"]').click();
 await expect(page.locator('[data-chop-export]')).toBeEnabled();
 await page.evaluate(()=>{
  window.chopExportButton=document.querySelector('[data-chop-export]');
  window.chopDestination={names:[],writes:0,closes:0,aborts:0};
  window.showSaveFilePicker=async({suggestedName})=>{
   const evidence=window.chopDestination;evidence.names.push(suggestedName);
   return {createWritable:async()=>({
    write:blob=>new Promise(resolve=>{
     evidence.writes++;
     evidence.bytes=blob.size;
     window.finishChopWrite=resolve;
    }),
    close:async()=>{evidence.closes++;},
    abort:async()=>{evidence.aborts++;}
   })};
  };
 });
 await page.locator('[data-chop-export]').click();
 await expect.poll(()=>page.evaluate(()=>typeof window.finishChopWrite)).toBe('function');
 await page.locator('[data-waveform-close]').click();
 await page.locator('#clear-button').click();
 await expect(page.locator('#status-bar')).toHaveText('File list cleared');
 await page.evaluate(()=>window.finishChopWrite());
 await expect.poll(()=>page.evaluate(()=>window.chopExportButton.textContent)).toBe('EXPORT CHOPS');
 expect(await page.evaluate(()=>window.chopDestination)).toEqual({
  names:['keep-authorized-chops_x2_chops.zip'],writes:1,closes:1,aborts:0,bytes:expect.any(Number)
 });
 await expect(page.locator('#status-bar')).toHaveText('File list cleared');
 await expect(page.locator('#log-tab')).not.toContainText('keep-authorized-chops');
});

for(const closed of [true,false])test('a refused chop picker starts fallback only for a current editor (closed='+closed+')',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({
  name:'fallback-chops.wav',mimeType:'audio/wav',buffer:wav16Mono(48000,6000)
 });
 await expect(page.locator('#preview-window')).toBeVisible();
 await page.locator('#preview-window .preview-close').click();
 await page.locator('.edit-waveform').click();
 await page.locator('[data-chop-mode="even"]').click();
 await expect(page.locator('[data-chop-export]')).toBeEnabled();
 await page.evaluate(()=>{
  window.chopExportButton=document.querySelector('[data-chop-export]');
  window.chopFallbackNames=[];
  const click=HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click=function(...args){
   if(this.download.endsWith('_chops.zip'))window.chopFallbackNames.push(this.download);
   return click.apply(this,args);
  };
  window.showSaveFilePicker=()=>new Promise((_,reject)=>{
   window.refuseChopPicker=()=>reject(new DOMException('Fixture picker unavailable','SecurityError'));
  });
 });
 await page.locator('[data-chop-export]').click();
 await expect.poll(()=>page.evaluate(()=>typeof window.refuseChopPicker)).toBe('function');
 if(closed){
  await page.locator('[data-waveform-close]').click();
  await page.locator('#clear-button').click();
  await expect(page.locator('#status-bar')).toHaveText('File list cleared');
 }
 const download=closed?null:page.waitForEvent('download');
 await page.evaluate(()=>window.refuseChopPicker());
 // The old async click (including a possible fallback) has fully settled.
 await expect.poll(()=>page.evaluate(()=>window.chopExportButton.textContent)).toBe('EXPORT CHOPS');
 const filename='fallback-chops_x2_chops.zip';
 expect(await page.evaluate(()=>window.chopFallbackNames)).toEqual(closed?[]:[filename]);
 if(closed){
  await expect(page.locator('#status-bar')).toHaveText('File list cleared');
  await expect(page.locator('#error-dialog')).toBeHidden();
 }else{
  expect((await download).suggestedFilename()).toBe(filename);
  await expect(page.locator('#status-bar')).toContainText('Download requested');
 }
});

test('playing a waveform preserves an uncommitted numeric crop, then applies those samples',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#auto-trim').uncheck();
 await page.locator('#audio-upload').setInputFiles({
  name:'playing-crop.wav',mimeType:'audio/wav',buffer:wav16Mono(46875,46875*4)
 });
 await expect(page.locator('#preview-window')).toBeVisible({timeout:15000});
 await page.locator('#preview-window .preview-close').click();
 await page.locator('.edit-waveform').click();
 const start=page.locator('[data-waveform-start]'),end=page.locator('[data-waveform-end]');
 const fullEnd=await end.inputValue();
 await end.fill('9.999');
 await end.press('Enter');
 await expect(end).toBeFocused();
 await expect(end).toHaveValue(fullEnd);
 await end.fill('1.600');
 await end.press('Tab');
 await expect(page.locator('[data-waveform-duration]')).toHaveText('00:01.600');
 await page.locator('[data-waveform-play]').click();
 const head=page.locator('[data-waveform-playhead]');
 await expect(head).not.toHaveText('00:00.000');
 await start.fill('0.250');
 const playback=await page.evaluate(async()=>{
  const head=document.querySelector('[data-waveform-playhead]');
  const before=head.textContent;
  for(let frame=0;frame<4;frame++)await new Promise(requestAnimationFrame);
  return {before,after:head.textContent,typed:document.querySelector('[data-waveform-start]').value};
 });
 expect(playback.after).not.toBe(playback.before);
 expect(playback.typed).toBe('0.250');
 await start.press('Tab');
 await expect(page.locator('[data-waveform-duration]')).toHaveText('00:01.350');
 await page.locator('[data-waveform-apply]').click();
 await expect(page.locator('.result-item')).toHaveAttribute('data-edited','true');
 const item=await page.evaluate(()=>{
  const {result}=window.__speedUpperCutFiles.values().next().value;
  return {crop:result.edit,frames:result.buffer.length,rate:result.buffer.sampleRate};
 });
 expect(item.crop.start).toBeCloseTo(.250,3);
 expect(item.crop.end).toBeCloseTo(1.600,3);
 expect(item.frames).toBe(Math.ceil(1.60*item.rate)-Math.floor(.25*item.rate));
});

test('gain and peak normalization update the wave preview already playing',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.addInitScript(()=>{
  const createGain=AudioContext.prototype.createGain;
  window.waveformPreviewGains=[];
  AudioContext.prototype.createGain=function(){
   const node=createGain.call(this);
   window.waveformPreviewGains.push(node);
   return node;
  };
 });
 await page.goto('/');
 await page.locator('#auto-trim').uncheck();
 await page.locator('#audio-upload').setInputFiles({
  name:'preview-gain.wav',mimeType:'audio/wav',buffer:wav16Mono(46875,46875*6)
 });
 await expect(page.locator('#preview-window')).toBeVisible({timeout:15000});
 await page.locator('#preview-window .preview-close').click();
 await page.locator('.edit-waveform').click();
 await page.locator('[data-waveform-play]').click();
 const head=page.locator('[data-waveform-playhead]');
 await expect(head).not.toHaveText('00:00.000');
 const initial=await page.evaluate(()=>{
  const node=window.waveformPreviewGains.at(-1);
  window.playingWaveformGain=node;
  const buffer=window.__speedUpperCutFiles.values().next().value.result.buffer;
  let peak=0;
  for(let channel=0;channel<buffer.numberOfChannels;channel++){
   for(const sample of buffer.getChannelData(channel))peak=Math.max(peak,Math.abs(sample));
  }
  return {peak,count:window.waveformPreviewGains.length,gain:node.gain.value};
 });
 expect(initial.gain).toBeCloseTo(1,5);
 expect(initial.peak).toBeGreaterThan(0);
 await page.locator('[data-waveform-gain]').fill('-6');
 await expect(page.locator('[data-waveform-gain-label]')).toHaveText('-6 dB');
 expect(await page.evaluate(()=>window.playingWaveformGain.gain.value)).toBeCloseTo(10**(-6/20),5);
 await page.locator('[data-waveform-normalize]').check();
 expect(await page.evaluate(()=>window.playingWaveformGain.gain.value)).toBeCloseTo(1/initial.peak,5);
 await page.locator('[data-waveform-gain]').fill('-12');
 await expect(page.locator('[data-waveform-gain-label]')).toHaveText('-12 dB');
 expect(await page.evaluate(()=>window.playingWaveformGain.gain.value)).toBeCloseTo(1/initial.peak,5);
 await page.locator('[data-waveform-normalize]').uncheck();
 expect(await page.evaluate(()=>window.playingWaveformGain.gain.value)).toBeCloseTo(10**(-12/20),5);
 expect(await page.evaluate(()=>window.waveformPreviewGains.length)).toBe(initial.count);
 await page.locator('[data-waveform-stop]').click();
});

test('normalization uses the playing range even after trimming to a quiet tail',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.addInitScript(()=>{
  const createGain=AudioContext.prototype.createGain;
  AudioContext.prototype.createGain=function(){
   const node=createGain.call(this);
   window.scheduledPreviewGain=node;
   return node;
  };
  const start=AudioBufferSourceNode.prototype.start;
  window.scheduledPreviewSources=[];
  AudioBufferSourceNode.prototype.start=function(when,offset,duration){
   start.call(this,when,offset,duration);
   window.scheduledPreviewSources.push({node:this,offset,duration,at:this.context.currentTime});
  };
 });
 await page.goto('/');
 await page.locator('#auto-trim').uncheck();
 const wav=wav16Mono(46875,46875*8);
 for(let frame=46875*4;frame<46875*8;frame++){
  wav.writeInt16LE(Math.round(wav.readInt16LE(44+frame*2)/12),44+frame*2);
 }
 await page.locator('#audio-upload').setInputFiles({name:'loud-then-quiet.wav',mimeType:'audio/wav',buffer:wav});
 await expect(page.locator('#preview-window')).toBeVisible({timeout:15000});
 await page.locator('#preview-window .preview-close').click();
 await page.locator('.edit-waveform').click();
 await page.locator('[data-waveform-play]').click();
 await expect.poll(()=>page.evaluate(()=>window.scheduledPreviewSources.length)).toBe(1);
 const levels=await page.evaluate(()=>{
  const {node,offset,duration}=window.scheduledPreviewSources[0],{buffer}=node;
  const peak=(start,end)=>{
   let value=0;
   for(let channel=0;channel<buffer.numberOfChannels;channel++){
    const frames=buffer.getChannelData(channel);
    for(let i=Math.floor(start*buffer.sampleRate);i<Math.min(frames.length,Math.ceil(end*buffer.sampleRate));i++)
     value=Math.max(value,Math.abs(frames[i]));
   }
   return value;
  };
  return {full:peak(offset,offset+duration),tail:peak(2.5,offset+duration)};
 });
 expect(levels.full).toBeGreaterThan(5*levels.tail);
 expect(levels.tail).toBeGreaterThan(0);
 const start=page.locator('[data-waveform-start]');
 await start.fill('2.500');
 await start.press('Tab');
 await expect(start).toHaveValue('2.500');
 await page.locator('[data-waveform-normalize]').check();
 const first=await page.evaluate(()=>{
  const {node,offset,at}=window.scheduledPreviewSources[0];
  return {time:offset+node.context.currentTime-at,gain:window.scheduledPreviewGain.gain.value,count:window.scheduledPreviewSources.length};
 });
 expect(first.count).toBe(1);
 expect(first.time).toBeLessThan(2);
 expect(first.gain).toBeCloseTo(1/levels.full,5);
 await page.locator('[data-waveform-stop]').click();
 await page.locator('[data-waveform-play]').click();
 await expect.poll(()=>page.evaluate(()=>window.scheduledPreviewSources.length)).toBe(2);
 expect(await page.evaluate(()=>window.scheduledPreviewGain.gain.value)).toBeCloseTo(1/levels.tail,5);
});

test('a canvas resize preserves an uncommitted Chop count',async({page})=>{
  await page.goto('/');
  await page.locator('#audio-upload').setInputFiles({
    name:'resize.wav',mimeType:'audio/wav',buffer:wav16Mono(48000,6000)
  });
  await page.locator('#preview-window .preview-close').click();
  await page.locator('.edit-waveform').click();
  const count=page.locator('[data-chop-target]');
  await count.fill('4');
  const canvas=page.locator('[data-waveform-canvas]');
  const oldHeight=await canvas.evaluate(el=>el.height);
  await page.setViewportSize({width:540,height:720});
  await expect.poll(()=>canvas.evaluate(el=>el.height)).not.toBe(oldHeight);
  await expect(count).toHaveValue('4');
  await count.press('Tab');
  await page.locator('[data-chop-mode="even"]').click();
  await expect(page.locator('[data-chop-status]')).toHaveText('4 SLICES');
});

test('UX-01 waveform keeps keyboard actions inside and returns focus without clearing results',async({page})=>{
  await page.goto('/');
  await page.locator('#audio-upload').setInputFiles({name:'keys.wav',mimeType:'audio/wav',buffer:wav16Mono()});
  await page.locator('#preview-window .preview-close').click();
  const edit=page.locator('.edit-waveform');
  const editor=page.locator('#waveform-editor');
  const close=editor.locator('[data-waveform-close]');
  const cancel=editor.locator('[data-waveform-cancel]');
  await edit.click();
  await expect(editor).toBeVisible();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(page.locator('.result-item')).toHaveCount(1);
  await expect(edit).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  const normalize=editor.locator('[data-waveform-normalize]');
  await normalize.focus();
  await page.keyboard.press('Space');
  await expect(normalize).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect(edit).toBeFocused();
  await expect(page.locator('.result-item')).not.toHaveAttribute('data-edited','true');
});


test('chop export does not turn a backslash in the original sample name into a folder',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#audio-upload').setInputFiles({name:'Kick\\Take.wav',mimeType:'audio/wav',buffer:wav16Mono(48000,6000)});
 await expect(page.locator('#results-list .result-name')).toHaveText('Kick\\Take_x2.wav',{timeout:15000});
 await page.locator('#preview-window .preview-close').click();
 await page.locator('.edit-waveform').click();
 await page.locator('[data-chop-mode="even"]').click();
 await expect(page.locator('[data-chop-export]')).toBeEnabled();
 await page.evaluate(()=>{
  window.chopPickerCalls=0;
  window.showSaveFilePicker=async()=>{
   window.chopPickerCalls++;
   return {async createWritable(){return {async write(){},async close(){}};}};
  };
 });
 await page.locator('[data-chop-export]').click();
 await expect(page.locator('#error-message')).toContainText('unsafe ZIP path');
 expect(await page.evaluate(()=>window.chopPickerCalls)).toBe(0);
 await page.locator('#error-ok').click();
 await expect(page.locator('[data-chop-export]')).toBeEnabled();
});
