import test from 'node:test';
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {getTargetSampleRate,prepareEp133Sample} from '../js/ep133/audio.js';
import {writeWav} from '../js/audio/independent/wav.js';
import {PRESETS} from '../js/audio/processor.js';
import {prepareMyEpRepitchSample} from '../js/ep133/myEpRepitch.js';

const pcm=(...formats)=>[{type:'pcm',formats}];
const advert=(properties={})=>({format:'s16',channels:[1,2],...properties});
const source=(sample_rate,channels=1)=>({sample_rate,channels});
const range=advert({'samplerate.range':[8000,46875],'samplerate.native':44100});
// Only format facts from public captures, not captured PCM or implementation:
// EP-133 2.0.5 (~64 MB): icherniukh/ep133-krate@6f2a85b captures/sniffer-readmeta.jsonl:15–19.
// EP-133 2.5.1 (~128 MB): lexfrei/kokoko@4967ffb docs/protocol.md:256–267.
const observedRange=advert({'samplerate.range':[1,65535],'samplerate.native':46875,format:['s16']});
const scalarEquivalent={...observedRange,format:'s16'};

test('captured advertised range admits supported source rates without using native as an extra ceiling',()=>{
  for(const descriptor of [observedRange,scalarEquivalent]){
    const formats=pcm(descriptor);
    for(const [input,output] of [[3000,3000],[46000,46000],[48000,48000],[65535,65535],[96000,65535]]){
      assert.equal(getTargetSampleRate(source(input),formats),output);
      assert.equal(getTargetSampleRate(source(input,2),formats),output);
    }
  }
});

test('captured lower bound does not permit invalid application source or target rates',()=>{
  assert.throws(()=>getTargetSampleRate(source(2999),pcm(observedRange)),/sample rate/i);
  assert.throws(()=>getTargetSampleRate(source(768001),pcm(observedRange)),/sample rate/i);
  for(const bounds of [[0,65535],[-1,65535],[1.5,65535],['1',65535],[null,65535],[true,65535],
    [1,2999],[1,768001],[65535,3000],[1,0],[1,65535.5]])
    assert.throws(()=>getTargetSampleRate(source(46000),pcm({...observedRange,'samplerate.range':bounds})),/sample rate/i);
  assert.throws(()=>getTargetSampleRate(source(46000),pcm(advert({'samplerate.native':1}))),/sample rate/i);
});

test('46 kHz WAV retains every PCM byte with the captured device descriptor',async()=>{
  const bytes=Uint8Array.from({length:21958},(_,i)=>(i*31+17)&255);
  const wav=writeWav({channels:1,format:'s16',sample_rate:46000,
    extra:{midi_root_note:61,loop_start:460,loop_end:920}},bytes);
  const prepared=await prepareEp133Sample(new File([wav],'synthetic.wav'),{formats:pcm(observedRange)});
  assert.equal(prepared.samplerate,46000);
  assert.equal(prepared.channels,1);
  assert.equal(prepared.format,'s16');
  assert.deepEqual(prepared.data,bytes);
  assert.equal(prepared.preparationTiming.path,'direct');
  assert.equal(prepared.metadata['sound.rootnote'],61);
  assert.equal(prepared.metadata['sound.loopstart'],460);
  assert.equal(prepared.metadata['sound.loopend'],920);
});

test('PCM selector recognizes array-encoded s16 only with the requested channel and ignores valid unrelated entries',()=>{
  const formats=pcm(
    advert({format:['s24','f32'],'samplerate.range':[8000,16000]}),
    advert({format:['s16'],channels:[2],'samplerate.native':22050}),
    advert({format:['s24','s16'],channels:[1],'samplerate.range':[1,65535]}),
    advert({format:'s16',channels:[1],'samplerate.native':32000})
  );
  assert.equal(getTargetSampleRate(source(46000,1),formats),46000);
  assert.equal(getTargetSampleRate(source(46000,2),formats),22050);
  assert.equal(getTargetSampleRate(source(46000),pcm(advert({format:['f32']}))),46875);
  assert.equal(getTargetSampleRate(source(46000),pcm(advert({format:['s16'],channels:[2]}))),46875);
});

test('malformed applicable formats or channel declarations fail closed instead of silently falling back',()=>{
  for(const format of [[],['s16',1],['s16',null],['s16',{}],['s16',''],null,42])
    assert.throws(()=>getTargetSampleRate(source(46000),pcm({...observedRange,format})),/EP sample rate/i);
  for(const channels of [[],null,1,[0,1],[-1,1],[1,'2'],[1,2.5]])
    assert.throws(()=>getTargetSampleRate(source(46000),pcm({...observedRange,channels})),/EP sample rate/i);
  const bad={...observedRange,'samplerate.range':[1,0]};
  assert.throws(()=>getTargetSampleRate(source(46000),pcm(bad,scalarEquivalent)),/EP sample rate/i);
});

test('EP selects the first matching PCM s16 descriptor and keeps rate precedence',()=>{
  const formats=[{type:'other',formats:[advert({'samplerate.native':9000})]},...pcm(
    {...range,format:'not-s16','samplerate.range':[8000,16000]}, {...range,channels:[2]}, range,
    advert({'samplerate.native':22050})
  )];
  assert.equal(getTargetSampleRate(source(96000),formats),46875);
  assert.equal(getTargetSampleRate(source(32000),formats),32000);
  assert.equal(getTargetSampleRate(source(96000,2),pcm(advert({'samplerate.native':44100}))),44100);
  assert.equal(getTargetSampleRate(source(32000,2),pcm(advert({'samplerate.native':44100}))),32000);
  assert.equal(getTargetSampleRate(source(32000),[]),46875);
  assert.equal(getTargetSampleRate(source(32000),pcm(advert())),46875);
});

test('raw WAV REPITCH rejects malformed rate metadata before x2 processing',async()=>{
  const wav=writeWav({channels:1,format:'s16',sample_rate:32000},Uint8Array.of(0,0,1,1));
  await assert.rejects(prepareMyEpRepitchSample(new File([wav],'sample.wav'),{
    formats:pcm(advert({'samplerate.native':'bad'})),
    convert:()=>assert.fail('entered x2 PCM processing')
  }),/sample rate/i);
});

test('raw non-WAV REPITCH validates the decoded channel layout before accessing PCM',async t=>{
  const previousWindow=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:{AudioContext:class{
    async decodeAudioData(){
      return{
        length:64,sampleRate:44100,numberOfChannels:2,
        getChannelData:()=>assert.fail('entered PCM processing')
      };
    }
    async close(){}
  }}});
  t.after(()=>{
    if(previousWindow)Object.defineProperty(globalThis,'window',previousWindow);
    else delete globalThis.window;
  });
  const file=new File([Uint8Array.of(1,2,3,4)],'sample.mp3');
  await assert.rejects(prepareMyEpRepitchSample(file,{
    formats:pcm(advert({channels:[1],'samplerate.native':46875}),
      advert({channels:[2],'samplerate.native':'bad'}))
  }),/sample rate/i);
});

test('invalid applicable descriptors never return a rate or fall back silently',()=>{
  for(const entry of [
    ...[[8000,-1],[8000,44100.5],[8000,'bad'],[8000],[48000,8000],null]
      .map(value=>advert({'samplerate.range':value,'samplerate.native':46875})),
    advert({'samplerate.native':Infinity}),advert({samplerate:{native:46875}})
  ])assert.throws(()=>getTargetSampleRate(source(32000),pcm(entry)),/sample rate/i);
  assert.throws(()=>getTargetSampleRate(source(4000),pcm(range)),/sample rate/i);
  assert.throws(()=>getTargetSampleRate(source(0),[]),/sample rate/i);
  assert.throws(()=>getTargetSampleRate(source(32000),[],44100.5),/sample rate/i);
});

test('compatible WAV keeps its original PCM and invalid targets fail before conversion',async()=>{
  for(const {sampleRate} of Object.values(PRESETS)){
    const data=Uint8Array.of(255,1,7,128);
    const bytes=writeWav({channels:1,format:'s16',sample_rate:sampleRate},data);
    const file=new File([bytes],'sample.wav');
    const prepared=await prepareEp133Sample(file,{formats:pcm(range)});
    assert.equal(prepared.samplerate,sampleRate);
    assert.deepEqual(prepared.data,data);
    const onProgress=()=>assert.fail('entered PCM processing for an invalid target');
    await assert.rejects(prepareEp133Sample(file,{
      formats:pcm(advert({'samplerate.range':[8000,-1]})),onProgress
    }),/sample rate/i);
    await assert.rejects(prepareEp133Sample(file,{targetSampleRate:44100.5,onProgress}),/sample rate/i);
  }
});

test('46 kHz mono import preserves advertised PCM, otherwise uses native fallback',async t=>{
  const samples=Int16Array.from({length:10979},(_,i)=>((i*997)%32000)-16000);
  const pcmBytes=new Uint8Array(samples.length*2);
  const view=new DataView(pcmBytes.buffer);
  samples.forEach((v,i)=>view.setInt16(i*2,v,true));
  const wav=writeWav({channels:1,format:'s16',sample_rate:46000,
    extra:{midi_root_note:61,loop_start:460,loop_end:920}},pcmBytes);
  const file=new File([wav],'synthetic.wav');
  const direct=await prepareEp133Sample(file,{formats:pcm(range)});
  assert.deepEqual([direct.samplerate,direct.channels,direct.format],[46000,1,'s16']);
  assert.deepEqual(direct.data,pcmBytes);
  assert.equal(direct.metadata['sound.rootnote'],61);
  assert.equal(direct.metadata['sound.loopstart'],460);
  assert.equal(direct.metadata['sound.loopend'],920);
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url.protocol,'file:');
    assert.match(url.pathname,/\/js\/audio\/independent\/src\.wasm$/);
    return new Response(await readFile(url));
  });
  const previousWindow=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:{AudioContext:class{
    async decodeAudioData(){
      return {length:samples.length,sampleRate:46000,numberOfChannels:1,
        getChannelData:()=>Float32Array.from(samples,v=>v/32768)};
    }
    async close(){}
  }}});
  t.after(()=>{
    if(previousWindow)Object.defineProperty(globalThis,'window',previousWindow);
    else delete globalThis.window;
  });
  let tick=0;
  const fallback=await prepareEp133Sample(file,{formats:[],now:()=>tick+=5});
  assert.deepEqual(fallback.preparationTiming,{path:'conversion',sourceHz:46000,targetHz:46875,readMs:5,inspectMs:5,decodeMs:5,resampleMs:5});
  assert.deepEqual([fallback.samplerate,fallback.channels,fallback.format],[46875,1,'s16']);
  assert.equal(fallback.data.length,11187*2);
  assert.notDeepEqual(fallback.data.subarray(0,pcmBytes.length),pcmBytes);
  assert.equal(fallback.metadata['sound.rootnote'],61);
  assert.equal(fallback.metadata['sound.loopstart'],468);
  assert.equal(fallback.metadata['sound.loopend'],937);
});

test('same-rate direct WAV keeps TNGE authority over conflicting standard sampler chunks',async()=>{
  const bytes=Uint8Array.of(0,0,1,0,2,0,3,0,4,0,5,0);
  const embedded={'sound.rootnote':65,'sound.loopstart':2,'sound.loopend':5,'sound.bpm':115};
  const wav=writeWav({channels:1,format:'s16',sample_rate:46000,extra:{
    midi_root_note:61,loop_start:1,loop_end:4,bpm:101,json:JSON.stringify(embedded)
  }},bytes);
  const direct=await prepareEp133Sample(new File([wav],'tagged.wav'),{formats:pcm(range)});
  assert.equal(direct.samplerate,46000);
  assert.deepEqual(direct.data,bytes);
  for(const [key,value] of Object.entries(embedded))assert.equal(direct.metadata[key],value);
});

test('same-rate standard WAV does not forward a sampler loop beyond its PCM frames',async()=>{
  const bytes=Uint8Array.of(0,0,1,0,2,0,3,0,4,0,5,0);
  for(const loop_end of [5,6,30000]){
    const wav=writeWav({channels:1,format:'s16',sample_rate:46000,
      extra:{midi_root_note:61,loop_start:2,loop_end}},bytes);
    const direct=await prepareEp133Sample(new File([wav],'loop.wav'),{formats:pcm(range)});
    assert.deepEqual(direct.data,bytes);
    assert.equal(direct.metadata['sound.rootnote'],61);
    assert.equal(direct.metadata['sound.loopstart'],loop_end===5?2:undefined);
    assert.equal(direct.metadata['sound.loopend'],loop_end===5?5:undefined);
  }
});

test('direct WAV timing distinguishes file read and direct inspection without private data',async()=>{
  let clock=0;
  const wav=writeWav({channels:1,format:'s16',sample_rate:46000},new Uint8Array(21958));
  const result=await prepareEp133Sample(new File([wav],'private.wav'),{formats:pcm(range),now:()=>clock+=5});
  assert.deepEqual(result.preparationTiming,{path:'direct',sourceHz:46000,targetHz:46000,readMs:5,inspectMs:5,decodeMs:0,resampleMs:0});
});
