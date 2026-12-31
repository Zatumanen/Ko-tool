import test from 'node:test';
import assert from 'node:assert/strict';
import{referenceModuleProvider}from './helpers/reference-audio-module.mjs';
import{writeWav}from '../js/audio/independent/wav.js';

class TestAudioBuffer{
  constructor({length,sampleRate,numberOfChannels}){
    this.length=length;
    this.sampleRate=sampleRate;
    this.numberOfChannels=numberOfChannels;
    this._channels=Array.from({length:numberOfChannels},()=>new Float32Array(length));
  }
  getChannelData(index){return this._channels[index];}
}
globalThis.AudioBuffer=TestAudioBuffer;

const {resolveOutputChannels,processAudioInputs,PRESETS,getPreset,EP_REPITCH_FACTOR,EP_REPITCH_COMPENSATION,EP_OUTPUT_BIT_DEPTH,EP_STORAGE_BYTES_PER_SAMPLE,EP_MAX_SAMPLE_RATE,estimateDirectEpStorage,measureEpStorage,convertChannels,speedAndResample,quantizeBuffer,normalizeBuffer,encodeWav,decodeAudio,processAudio}=await import('../js/audio/processor.js');
const {prepareEp133Sample,parseWavAudioMeta}=await import('../js/ep133/audio.js');

function buffer(length=8,channels=1,sampleRate=44100){
  const b=new TestAudioBuffer({length,sampleRate,numberOfChannels:channels});
  return b;
}

// The converter's input fixtures represent unprocessed PCM. encodeWav's
// legacy -12 default marks an ambiguous source, so do not use that output
// helper as the producer of these raw input fixtures. Preserve the same
// s16 values and requested playmode, without a prior REPITCH indication.
function unprocessedInputWav(source,playmode='oneshot'){
 const pcm=new Uint8Array(source.length*source.numberOfChannels*2);
 const view=new DataView(pcm.buffer);
 for(let i=0;i<source.length;i++)for(let c=0;c<source.numberOfChannels;c++){
  const x=Math.max(-1,Math.min(1,source.getChannelData(c)[i]));
  view.setInt16((i*source.numberOfChannels+c)*2,Math.round(x*(x<0?32768:32767)),true);
 }
 return writeWav({channels:source.numberOfChannels,sample_rate:source.sampleRate,
  format:'s16',extra:{json:JSON.stringify({'sound.pitch':0,'sound.playmode':playmode})}},pcm).buffer;
}

test('SpeedUpperCut quality presets are EP-oriented and always s16',()=>{
  assert.deepEqual(Object.keys(PRESETS),['hi','mid','lo']);
  assert.equal(PRESETS.hi.sampleRate,46875);
  assert.equal(PRESETS.mid.sampleRate,32000);
  assert.equal(PRESETS.lo.sampleRate,26250);
  for(const preset of Object.values(PRESETS)){
    assert.equal(preset.bitDepth,16);
    assert.equal(preset.wavBitDepth,16);
  }
  assert.deepEqual(getPreset('hi'),PRESETS.hi);
  assert.deepEqual(getPreset('cd'),PRESETS.hi);
  assert.equal(PRESETS.sp8,undefined);
  assert.equal(PRESETS.sk,undefined);
});

test('offline EP storage accounting uses s16 PCM and the direct-import rate ceiling',()=>{
  assert.equal(EP_STORAGE_BYTES_PER_SAMPLE,2);
  assert.equal(EP_MAX_SAMPLE_RATE,46875);

  const tenSecondStereo=estimateDirectEpStorage({frames:480000,sampleRate:48000,channels:2});
  assert.equal(tenSecondStereo.sampleRate,46875);
  assert.equal(tenSecondStereo.frames,468750);
  assert.equal(tenSecondStereo.bytes,1875000);

  const lowRateMono=estimateDirectEpStorage({frames:90000,sampleRate:9000,channels:1});
  assert.equal(lowRateMono.sampleRate,9000);
  assert.equal(lowRateMono.frames,90000);
  assert.equal(lowRateMono.bytes,180000);

  assert.equal(estimateDirectEpStorage({frames:480000,sampleRate:48000,channels:6}),null);

  const processed=buffer(160000,1,32000);
  assert.deepEqual(measureEpStorage(processed),{
    bytes:320000,
    frames:160000,
    sampleRate:32000,
    channels:1,
    duration:5
  });
});

test('fixed x2 repitch contract stays paired with minus 12 semitone metadata compensation',()=>{
  assert.equal(EP_REPITCH_FACTOR,2);
  assert.equal(EP_REPITCH_COMPENSATION,-12);
  assert.equal(EP_OUTPUT_BIT_DEPTH,16);
  assert.equal(12*Math.log2(EP_REPITCH_FACTOR),-EP_REPITCH_COMPENSATION);
});

test('processAudio ignores legacy speed overrides and emits MID as 32 kHz 16-bit EP-ready WAV',async()=>{
  const src=buffer(120,1,48000);
  for(let i=0;i<src.length;i++)src.getChannelData(0)[i]=Math.sin(i*.17)*.5;
  const input=unprocessedInputWav(src,'oneshot');
  const result=await processAudio(input,{
    fidelity:'mid',
    channels:'mono',
    playmode:'loop',
    autoTrim:false,
    speed:4
  },{referenceModuleProvider});
  assert.equal(result.sampleRate,32000);
  assert.equal(result.bitDepth,16);
  assert.equal(result.repitchFactor,2);
  assert.equal(result.pitchCompensation,-12);
  assert.equal(result.metadata['sound.playmode'],'loop');
  assert.equal(result.metadata['sound.pitch'],-12);
  assert.equal(result.buffer.length,40);
  assert.equal(result.sourceEpStorage.sampleRate,46875);
  assert.equal(result.sourceEpStorage.bytes,234);
  assert.equal(result.epStorage.sampleRate,32000);
  assert.equal(result.epStorage.bytes,80);

  const bytes=new Uint8Array(await result.blob.arrayBuffer());
  const view=new DataView(bytes.buffer);
  assert.equal(view.getUint32(24,true),32000);
  assert.equal(view.getUint16(34,true),16);

  const ascii=(offset,length)=>String.fromCharCode(...bytes.slice(offset,offset+length));
  const tnge=bytes.findIndex((_,index)=>ascii(index,4)==='TNGE');
  assert.ok(tnge>0);
  const jsonLength=view.getUint32(tnge+4,true);
  const metadata=JSON.parse(new TextDecoder().decode(bytes.slice(tnge+8,tnge+8+jsonLength)));
  assert.equal(metadata['sound.pitch'],-12);
  assert.equal(metadata['sound.playmode'],'loop');
  assert.equal(metadata['time.mode'],'off');
});

test('SpeedUpperCut HI MID LO WAVs enter My EP through the byte-exact s16 fast path',async()=>{
  const formats=[{type:'pcm',formats:[{format:'s16',channels:[1,2],'samplerate.range':[3000,46875]}]}];
  const src=buffer(480,1,48000);
  for(let i=0;i<src.length;i++)src.getChannelData(0)[i]=Math.sin(i*.11)*.45;
  const input=unprocessedInputWav(src,'oneshot');

  for(const fidelity of ['hi','mid','lo']){
    const result=await processAudio(input,{
      fidelity,
      channels:'mono',
      playmode:'loop',
      autoTrim:false
    },{referenceModuleProvider});
    const wavBytes=new Uint8Array(await result.blob.arrayBuffer());
    const wav=parseWavAudioMeta(wavBytes);
    assert.ok(wav);
    const expectedPcm=wavBytes.slice(wav.dataOffset,wav.dataOffset+wav.dataSize);
    const progress=[];
    const file={
      name:fidelity+'.wav',
      type:'audio/wav',
      arrayBuffer:async()=>wavBytes.buffer.slice(wavBytes.byteOffset,wavBytes.byteOffset+wavBytes.byteLength)
    };
    const prepared=await prepareEp133Sample(file,{
      formats,
      onProgress:(value,info)=>progress.push({value,info})
    });

    assert.equal(prepared.samplerate,PRESETS[fidelity].sampleRate);
    assert.equal(prepared.format,'s16');
    assert.equal(prepared.channels,1);
    assert.deepEqual([...prepared.data],[...expectedPcm]);
    assert.equal(prepared.metadata['sound.pitch'],-12);
    assert.equal(prepared.metadata['sound.playmode'],'loop');
    assert.equal(prepared.metadata['time.mode'],'off');
    assert.equal(progress.at(-1)?.value,100);
    assert.equal(progress.at(-1)?.info?.fastPath,true);
    assert.equal(progress.some(entry=>entry.info?.status==='resampling'),false);
  }
});

test('My EP rejects damaged RIFF before direct preparation or decoder fallback',async()=>{
  const blob=await encodeWav(buffer(8,1,46875));
  const valid=new Uint8Array(await blob.arrayBuffer());
  const {dataOffset,dataSize}=parseWavAudioMeta(valid);
  const resizeRiff=bytes=>new DataView(bytes.buffer).setUint32(4,bytes.length-8,true);
  const truncated=valid.slice(0,-2);
  resizeRiff(truncated); // Keep the outer RIFF size consistent; data itself is truncated.
  const oddFrame=valid.slice();
  new DataView(oddFrame.buffer).setUint32(dataOffset-4,dataSize-1,true);
  const badRoot=valid.slice();
  new DataView(badRoot.buffer).setUint32(4,badRoot.length-10,true);
  const trailing=new Uint8Array(valid.length+4);
  trailing.set(valid);
  resizeRiff(trailing);
  const wrongAlignment=valid.slice();
  new DataView(wrongAlignment.buffer).setUint16(32,1,true);

  for(const [name,bytes,reason] of [
    ['truncated-data',truncated,/truncated.*chunk/i],
    ['partial-PCM-frame',oddFrame,/PCM.*frame/i],
    ['wrong-RIFF-size',badRoot,/RIFF.*length/i],
    ['short-trailing-header',trailing,/truncated.*header/i],
    ['wrong-block-alignment',wrongAlignment,/PCM.*frame/i]
  ]){
    const stages=[];
    await assert.rejects(prepareEp133Sample(new File([bytes],name+'.wav'),{
      onProgress:(_percent,state)=>stages.push(state.status)
    }),reason,name);
    assert.deepEqual(stages,[],name);
  }
});

test('WAV decoder uses only a complete extensible PCM GUID and preserves fallback for padded PCM20',async()=>{
  const wav=new Uint8Array(78);
  const view=new DataView(wav.buffer);
  const text=(offset,value)=>wav.set(new TextEncoder().encode(value),offset);
  text(0,'RIFF');view.setUint32(4,wav.length-8,true);text(8,'WAVEfmt ');
  view.setUint32(16,40,true);view.setUint16(20,0xfffe,true);view.setUint16(22,1,true);
  view.setUint32(24,32000,true);view.setUint32(28,64000,true);view.setUint16(32,2,true);
  view.setUint16(34,16,true);view.setUint16(36,22,true);view.setUint16(38,16,true);
  view.setUint32(44,1,true);view.setUint32(48,0x00100000,true);
  view.setUint32(52,0xaa000080,true);view.setUint32(56,0x719b3800,true);
  text(60,'data');view.setUint32(64,10,true);
  assert.equal((await decodeAudio(wav.buffer)).length,5);

  const unsupported=wav.slice();
  unsupported[59]^=1;
  const unsupportedView=new DataView(unsupported.buffer);
  unsupportedView.setUint32(64,9,true);
  let fallbackCalls=0;
  await assert.rejects(decodeAudio(unsupported.buffer,{decodeAudioData(){fallbackCalls++;throw Error('unsupported format GUID');}}),/unsupported format GUID/);

  const ambisonic=unsupported.slice();
  const ambisonicView=new DataView(ambisonic.buffer);
  ambisonicView.setUint32(48,0x11d30721,true);
  ambisonicView.setUint32(52,0xc1c84486,true);
  ambisonicView.setUint32(56,0x000000ca,true);
  await assert.rejects(decodeAudio(ambisonic.buffer,{decodeAudioData(){fallbackCalls++;}}),/Incomplete WAV PCM frame/);

  const padded=wav.slice(0,74);
  const paddedView=new DataView(padded.buffer);
  paddedView.setUint32(4,padded.length-8,true);paddedView.setUint32(64,6,true);
  paddedView.setUint32(28,96000,true);paddedView.setUint16(32,3,true);
  paddedView.setUint16(34,20,true);paddedView.setUint16(38,20,true);
  const decoded=buffer(2,1,32000);
  assert.equal(await decodeAudio(padded.buffer,{decodeAudioData(){fallbackCalls++;return decoded;}}),decoded);
  assert.equal(fallbackCalls,2);
});

test('WAV decoding keeps one destination channel view per output channel at all supported widths',async()=>{
  const fixtures=[
    {width:8,channels:1,values:[0,128,255,64],expected:[-1,0,127/128,-.5]},
    {width:16,channels:2,values:[-32768,32767,0,-16384,32767,0,-32768,32767],expected:[-1,1,0,-.5,1,0,-1,1]},
    {width:24,channels:2,values:[-8388608,8388607,0,-4194304,8388607,0,-8388608,8388607],expected:[-1,1,0,-.5,1,0,-1,1]},
    {width:32,channels:1,values:[-2147483648,0,2147483647,-1073741824],expected:[-1,0,1,-.5]},
    {width:32,channels:2,float:true,values:[-1.25,1.25,-0,0,.5,NaN,-.5,1],expected:[-1,1,-0,0,.5,NaN,-.5,1]}
  ];
  class CountingAudioBuffer extends TestAudioBuffer{
    calls=[];
    getChannelData(index){this.calls.push(index);return super.getChannelData(index);}
  }
  const original=globalThis.AudioBuffer;
  globalThis.AudioBuffer=CountingAudioBuffer;
  try{
    for(const {width,channels,values,expected,float=false} of fixtures){
      const stride=width/8,bytes=new Uint8Array(44+values.length*stride),v=new DataView(bytes.buffer);
      const text=(at,value)=>bytes.set(new TextEncoder().encode(value),at);
      text(0,'RIFF');v.setUint32(4,bytes.length-8,true);text(8,'WAVEfmt ');v.setUint32(16,16,true);
      v.setUint16(20,float?3:1,true);v.setUint16(22,channels,true);v.setUint32(24,48000,true);
      v.setUint32(28,48000*channels*stride,true);v.setUint16(32,channels*stride,true);v.setUint16(34,width,true);
      text(36,'data');v.setUint32(40,bytes.length-44,true);
      values.forEach((value,i)=>{
        const at=44+i*stride;
        if(float)v.setFloat32(at,value,true);
        else if(width===8)v.setUint8(at,value);
        else if(width===16)v.setInt16(at,value,true);
        else if(width===24){v.setUint8(at,value&255);v.setUint8(at+1,(value>>8)&255);v.setUint8(at+2,(value>>16)&255);}
        else v.setInt32(at,value,true);
      });
      const decoded=await decodeAudio(bytes.buffer);
      assert.equal(decoded.sampleRate,48000);
      assert.equal(decoded.numberOfChannels,channels);
      const actual=Array.from({length:values.length},(_,i)=>decoded._channels[i%channels][Math.floor(i/channels)]);
      assert.deepEqual(actual,expected,`WAV ${width} / ${channels} channel(s)`);
      assert.deepEqual(decoded.calls,Array.from({length:channels},(_,i)=>i));
    }
  }finally{globalThis.AudioBuffer=original;}
});

test('mono conversion averages source channels',async()=>{
  const b=buffer(2,2);
  b.getChannelData(0).set([1,0]);
  b.getChannelData(1).set([0,1]);
  const out=await convertChannels(b,1);
  assert.equal(out.numberOfChannels,1);
  assert.ok(Math.abs(out.getChannelData(0)[0]-.5)<1e-6);
  assert.ok(Math.abs(out.getChannelData(0)[1]-.5)<1e-6);
});

test('stereo conversion duplicates mono',async()=>{
  const b=buffer(2,1);
  b.getChannelData(0).set([-.25,.75]);
  const out=await convertChannels(b,2);
  assert.deepEqual([...out.getChannelData(0)],[...out.getChannelData(1)]);
});

test('2x resampling produces half the duration',async()=>{
  const b=buffer(100,1,1000);
  const out=await speedAndResample(b,2,1000,{referenceModuleProvider});
  assert.equal(out.length,50);
  assert.equal(out.sampleRate,1000);
});

test('12-bit quantization remains available for SP-1200 processing',async()=>{
  const b=buffer(3,1,26040);
  b.getChannelData(0).set([-1,-0.123456,1]);
  const out=await quantizeBuffer(b,12);
  assert.ok(out.getChannelData(0)[1]!==b.getChannelData(0)[1]);
  assert.ok(out.getChannelData(0)[0]>=-1&&out.getChannelData(0)[2]<=1);
});

test('WAV encoder writes valid PCM headers for 16-bit container output',async()=>{
  const b=buffer(4,1,26040);
  b.getChannelData(0).set([0,-1,1,.5]);
  const blob=await encodeWav(b,16,{},'loop');
  const bytes=new Uint8Array(await blob.arrayBuffer());
  const view=new DataView(bytes.buffer);
  const ascii=(o,n)=>String.fromCharCode(...bytes.slice(o,o+n));
  assert.equal(ascii(0,4),'RIFF');
  assert.equal(ascii(8,4),'WAVE');
  assert.equal(view.getUint16(34,true),16);
  assert.equal(view.getUint32(24,true),26040);
  const dataOffset=bytes.findIndex((_,i)=>ascii(i,4)==='data');
  assert.ok(dataOffset>0);
});

test('WAV encoder supports 8-bit output',async()=>{
  const b=buffer(2,1,9387);
  b.getChannelData(0).set([-1,1]);
  const blob=await encodeWav(b,8);
  const bytes=new Uint8Array(await blob.arrayBuffer());
  const view=new DataView(bytes.buffer);
  assert.equal(view.getUint16(34,true),8);
  const dataOffset=bytes.findIndex((_,i)=>String.fromCharCode(...bytes.slice(i,i+4))==='data')+8;
  assert.equal(bytes[dataOffset],0);
  assert.equal(bytes[dataOffset+1],255);
});


test('16-bit quantization is actually applied',async()=>{
  const b=buffer(2,1,44100);
  b.getChannelData(0).set([0.1234567,-0.654321]);
  const out=await quantizeBuffer(b,16);
  assert.notEqual(out.getChannelData(0)[0],b.getChannelData(0)[0]);
});

test('normalize reaches digital full scale without changing silence',async()=>{
  const b=buffer(3,1,44100);
  b.getChannelData(0).set([-.25,.5,.125]);
  const out=await normalizeBuffer(b);
  assert.ok(Math.abs(out.getChannelData(0)[1]-1)<1e-6);
  const z=buffer(2,1,44100);
  const silent=await normalizeBuffer(z);
  assert.deepEqual([...silent.getChannelData(0)],[0,0]);
});


test('SpeedUpperCut production resampling delegates to the shared reference AudioEngine',async()=>{const fs=await import('node:fs/promises');const source=await fs.readFile(new URL('../js/audio/processor.js',import.meta.url),'utf8');assert.match(source,/resampleAudioBufferReference/);assert.match(source,/encodeReferenceEpWav/);assert.doesNotMatch(source,/const pos=i\*srcRate\*speed\/targetSampleRate/);assert.doesNotMatch(source,/mode==='linear'/);});

test('Original channels keeps mono WAV mono and stereo WAV stereo all the way to EP-ready output',async()=>{
 for(const channels of [1,2]){
  const src=buffer(4800,channels,48000);
  for(let i=0;i<src.length;i++){
   src.getChannelData(0)[i]=Math.sin(i*.06)*.4;
   if(channels===2)src.getChannelData(1)[i]=Math.cos(i*.09)*.22;
  }
  const input=unprocessedInputWav(src,'oneshot');
  const result=await processAudio(input,{
   fidelity:'mid',channels:'original',playmode:'oneshot',autoTrim:false
  },{referenceModuleProvider});
  assert.equal(result.channels,channels);
  assert.equal(result.buffer.numberOfChannels,channels);
  assert.equal(result.epStorage.channels,channels);
  const bytes=new DataView(await result.blob.arrayBuffer());
  assert.equal(bytes.getUint16(22,true),channels);
  assert.equal(bytes.getUint16(34,true),16);
  assert.equal(bytes.getUint32(24,true),32000);
  assert.equal(result.metadata['sound.pitch'],-12);
  assert.ok(result.buffer.length>0);
  if(channels===2)
   assert.notDeepEqual([...result.buffer.getChannelData(0)],[...result.buffer.getChannelData(1)]);
 }
});

test('Original resolves per file in a mixed batch and does not change existing force-mono/stereo modes',async()=>{
 const mono=buffer(480,1,48000),stereo=buffer(480,2,48000);
 for(let i=0;i<480;i++){
  mono.getChannelData(0)[i]=Math.sin(i*.08)*.3;
  stereo.getChannelData(0)[i]=Math.sin(i*.1)*.3;
  stereo.getChannelData(1)[i]=Math.cos(i*.2)*.25;
 }
 const a=unprocessedInputWav(mono);
 const b=unprocessedInputWav(stereo);
 const files=[{name:'mono.wav',arrayBuffer:async()=>a.slice(0)},{name:'stereo.wav',arrayBuffer:async()=>b.slice(0)}];
 const result=[];
 for await(const output of processAudioInputs(files,{channels:'original',autoTrim:false},{referenceModuleProvider}))
  result.push({name:output.file.name,channels:output.result.channels,bytes:output.result.epStorage.bytes});
 assert.deepEqual(result.map(x=>[x.name,x.channels]),[['mono.wav',1],['stereo.wav',2]]);
 assert.equal(result[1].bytes,2*result[0].bytes);
 assert.equal(resolveOutputChannels(1,'stereo'),2);
 assert.equal(resolveOutputChannels(2,'mono'),1);
 assert.equal(resolveOutputChannels(1,'original'),1);
 assert.equal(resolveOutputChannels(2,'original'),2);
 assert.throws(()=>resolveOutputChannels(3,'original'),/mono or stereo/);
 assert.throws(()=>resolveOutputChannels(1,'unrecognized'),/Unsupported output channels/);
});

test('Original playmode preserves embedded oneshot, loop, key and legato through the exported WAV',async()=>{
 const source=buffer(480,1,48000);
 for(let i=0;i<source.length;i++)source.getChannelData(0)[i]=Math.sin(i*.1)*.3;
 for(const mode of ['oneshot','loop','key','legato']){
  const input=unprocessedInputWav(source,mode);
  const result=await processAudio(input,{fidelity:'mid',playmode:'original',autoTrim:false},{referenceModuleProvider});
  assert.equal(result.playmode,mode);
  assert.equal(result.sourcePlaymodeDetected,true);
  assert.equal(result.metadata['sound.playmode'],mode);
  const output=parseWavAudioMeta(new Uint8Array(await result.blob.arrayBuffer()));
  assert.equal(output.rate,32000);
  const wav=new Uint8Array(await result.blob.arrayBuffer());
  const {inspectEpReadyWav}=await import('../js/ep133/audio.js');
  const prepared=inspectEpReadyWav(wav,{targetSampleRate:32000});
  assert.equal(prepared.metadata['sound.playmode'],mode);
  assert.equal(prepared.metadata['sound.pitch'],-12);
 }
});

test('Original playmode uses One Shot when source WAV has no embedded playmode',async()=>{
 const samples=480,source=new ArrayBuffer(44+samples*2),view=new DataView(source);
 const ascii=(offset,text)=>{for(let i=0;i<text.length;i++)view.setUint8(offset+i,text.charCodeAt(i));};
 ascii(0,'RIFF');view.setUint32(4,source.byteLength-8,true);ascii(8,'WAVEfmt ');
 view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);
 view.setUint32(24,48000,true);view.setUint32(28,96000,true);
 view.setUint16(32,2,true);view.setUint16(34,16,true);
 ascii(36,'data');view.setUint32(40,samples*2,true);
 const result=await processAudio(source,{playmode:'original',autoTrim:false},{referenceModuleProvider});
 assert.equal(result.playmode,'oneshot');
 assert.equal(result.sourcePlaymodeDetected,false);
 assert.equal(result.metadata['sound.playmode'],'oneshot');
});

test('Original playmode is resolved for each batch file, while explicit selection overrides source',async()=>{
 const source=buffer(480,1,48000);
 for(let i=0;i<source.length;i++)source.getChannelData(0)[i]=Math.cos(i*.1)*.2;
 const loop=unprocessedInputWav(source,'loop');
 const key=unprocessedInputWav(source,'key');
 const files=[{name:'loop.wav',arrayBuffer:async()=>loop.slice(0)},{name:'key.wav',arrayBuffer:async()=>key.slice(0)}];
 const modes=[];
 for await(const item of processAudioInputs(files,{playmode:'original',autoTrim:false},{referenceModuleProvider}))
  modes.push(item.result.playmode);
 assert.deepEqual(modes,['loop','key']);
 const forced=await processAudio(loop,{playmode:'oneshot',autoTrim:false},{referenceModuleProvider});
 assert.equal(forced.playmode,'oneshot');
 assert.equal(forced.metadata['sound.playmode'],'oneshot');
});
