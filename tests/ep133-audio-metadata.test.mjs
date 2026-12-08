import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEp133DownloadAudioMeta,
  createEp133Wav,
  inspectEpReadyWav,
  parseKo2Metadata,
  prepareTeenageMetadata
} from '../js/ep133/audio.js';

const importTag=(tag,extra={})=>prepareTeenageMetadata({
  sample_rate:24000,extra:{json:JSON.stringify(tag),...extra}
},48000);

test('import keeps unknown own metadata and ignores prototype-control keys',()=>{
  const tag=JSON.parse('{"toString":"title","vendor.field":{"level":3},"__proto__":{"bad":true},"constructor":4,"prototype":2}');
  const metadata=importTag(tag);
  assert.deepEqual(metadata,{toString:'title','vendor.field':{level:3}});
  assert.equal(Object.getPrototypeOf(metadata),Object.prototype);
});

test('numeric metadata admits bounded decimal strings and excludes implicit conversions',()=>{
  const metadata=importTag({
    'sound.pitch':'-12','sound.bpm':'120.5','sound.rootnote':'60','sound.pan':false,
    'sound.amplitude':[],'envelope.attack':' ','envelope.release':256,
    'sample.start':-1,'sample.end':32,'sample.mode':'multi',
    regions:[{'sample.start':0,'sample.end':32}]
  });
  assert.deepEqual(metadata,{
    'sound.pitch':'-12','sound.bpm':'120.5','sound.rootnote':'60',
    'sample.start':-1,'sample.end':32,'sample.mode':'multi',
    regions:[{'sample.start':0,'sample.end':32}]
  });
  assert.deepEqual(importTag({'sound.playmode':true,'time.mode':[]}),{});
  assert.deepEqual(importTag({'sound.playmode':0,'time.mode':'free'}),{'sound.playmode':0,'time.mode':'free'});
  assert.deepEqual(importTag({}, {midi_root_note:Infinity,bpm:NaN}),{});
  assert.deepEqual(importTag({}, {midi_root_note:'60',bpm:'120.5'}),
    {'sound.rootnote':'60','sound.bpm':'120.5'});
});

test('bounded fractional envelope values and positive Float32 ACID tempo preserve WAV compatibility',()=>{
  const metadata=importTag({'envelope.attack':3.5,'envelope.release':'20.5'});
  assert.deepEqual(metadata,{'envelope.attack':3.5,'envelope.release':'20.5'});
  const options={channels:1,samplerate:46875,format:'s16'};
  assert.equal(buildEp133DownloadAudioMeta({...options,'sound.bpm':220}).extra.bpm,220);
  assert.equal(buildEp133DownloadAudioMeta({...options,'sound.bpm':1e100}).extra.bpm,undefined);
});

test('valid WAV markers override tagged markers and invalid pairs leave the tagged pair intact',()=>{
  const tag={'sound.loopstart':'3','sound.loopend':'9','sound.rootnote':'61','sound.bpm':'121'};
  assert.deepEqual(importTag(tag,{loop_start:'4',loop_end:'12',midi_root_note:60,bpm:120}),{
    'sound.loopstart':8,'sound.loopend':24,'sound.rootnote':60,'sound.bpm':120
  });
  for(const extra of [
    {loop_start:9,loop_end:4},{loop_start:2,loop_end:2},{loop_start:1,loop_end:Infinity},
    {loop_start:1,loop_end:0x40000000},{loop_start:1,loop_end:undefined},
    {loop_start:-1,loop_end:-1}
  ])assert.deepEqual(importTag(tag,extra),tag);
  for(const bad of [
    {'sound.loopstart':2},{'sound.loopstart':2,'sound.loopend':2},
    {'sound.loopstart':3.5,'sound.loopend':8},{'sound.loopstart':0,'sound.loopend':0x80000000}
  ])assert.deepEqual(importTag(bad),{});
});

test('download drops inherited metadata and exports validated numeric chunk fields',()=>{
  const metadata=Object.assign(Object.create({'sound.rootnote':64}),{
    channels:'1',samplerate:'46875',format:'s16','sound.bpm':'200',
    'sound.loopstart':'2','sound.loopend':'9','sound.pitch':-12,ignored:'opaque'
  });
  const download=buildEp133DownloadAudioMeta(metadata);
  assert.equal(download.channels,1);
  assert.equal(download.sample_rate,46875);
  assert.equal(download.extra.midi_root_note,undefined);
  assert.equal(download.extra.bpm,200);
  assert.equal(download.extra.loop_start,2);
  assert.equal(download.extra.loop_end,9);
  assert.deepEqual(JSON.parse(download.extra.json),{
    'sound.loopstart':'2','sound.loopend':'9','sound.pitch':-12
  });
  assert.throws(()=>buildEp133DownloadAudioMeta({...metadata,channels:true}),/sample metadata/);
  assert.throws(()=>buildEp133DownloadAudioMeta({...metadata,samplerate:46875.5}),/sample metadata/);
});

test('download and direct WAV import preserve PCM, TNGE and safe numeric strings',async()=>{
  const pcm=Uint8Array.from({length:24},(_,index)=>index);
  const blob=await createEp133Wav(pcm,{metadata:{
    channels:1,samplerate:46875,format:'s16','sound.rootnote':'60','sound.bpm':'120',
    'sound.loopstart':'2','sound.loopend':'9','sound.pitch':-12,'sound.playmode':'loop','envelope.release':20
  }});
  const wav=new Uint8Array(await blob.arrayBuffer());
  const ascii=new TextDecoder().decode(wav);
  assert.ok(ascii.includes('smpl'));
  assert.ok(ascii.includes('acid'));
  assert.equal(parseKo2Metadata(wav)['sound.rootnote'],'60');
  const prepared=inspectEpReadyWav(wav);
  assert.deepEqual(prepared.data,pcm);
  assert.equal(prepared.metadata['sound.loopend'],'9');
  assert.equal(prepared.metadata['sound.pitch'],-12);
});
