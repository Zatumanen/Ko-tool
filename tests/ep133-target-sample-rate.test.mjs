import test from 'node:test';
import assert from 'node:assert/strict';
import {getTargetSampleRate,prepareEp133Sample} from '../js/ep133/audio.js';
import {writeWav} from '../js/audio/independent/wav.js';
import {PRESETS} from '../js/audio/processor.js';
import {prepareMyEpRepitchSample} from '../js/ep133/myEpRepitch.js';

const pcm=(...formats)=>[{type:'pcm',formats}];
const advert=(properties={})=>({format:'s16',channels:[1,2],...properties});
const source=(sample_rate,channels=1)=>({sample_rate,channels});
const range=advert({'samplerate.range':[8000,46875],'samplerate.native':44100});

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
