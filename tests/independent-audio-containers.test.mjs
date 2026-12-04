import test from 'node:test';
import assert from 'node:assert/strict';
import {readAiff} from '../js/audio/independent/containers.js';
import {writeWav,readWavSamplerMetadata} from '../js/audio/independent/wav.js';
import {parseWavAudioMeta,parseKo2Metadata,prepareEp133Sample} from '../js/ep133/audio.js';

function aifc(codec,bits,payload,frames=payload.length){
  const bytes=new Uint8Array(60+payload.length+(payload.length&1));
  const view=new DataView(bytes.buffer);
  const text=(offset,s)=>bytes.set(new TextEncoder().encode(s),offset);
  text(0,'FORM');view.setUint32(4,bytes.length-8);text(8,'AIFC');
  text(12,'COMM');view.setUint32(16,24);view.setUint16(20,1);
  view.setUint32(22,frames);view.setUint16(26,bits);
  view.setUint16(28,0x400e);view.setBigUint64(30,48000n<<48n);text(38,codec);
  text(44,'SSND');view.setUint32(48,8+payload.length);bytes.set(payload,60);
  return bytes;
}

test('AIFC independently decodes signed, unsigned, companded and IMA packet PCM',()=>{
  for(const [codec,bits,raw,expected] of [
    ['sowt',16,[0x00,0x80,0x00,0x40],[-1,.5]],
    ['raw ',8,[0,128,192],[-1,0,.5]],
    ['ulaw',8,[255,0,128],[0,-32124/32768,32124/32768]],
    ['alaw',8,[0x55,0xd5,0xd4],[-8/32768,8/32768,24/32768]],
  ]){
    const decoded=readAiff(aifc(codec,bits,raw,expected.length),{decode:true});
    assert.equal(decoded.rate,48000);
    assert.deepEqual(Array.from(decoded.output),expected);
  }
  const packets=new Uint8Array(68);
  packets.set([0x08,0,0x70],34);
  const ima=readAiff(aifc('ima4',4,packets,2),{decode:true});
  assert.equal(ima.frames,128);
  assert.equal(ima.output[63],0);
  assert.deepEqual(Array.from(ima.output.slice(64,66)),[2048/32768,2059/32768]);
});

test('AIFF rejects truncated payloads, unsupported encoding and invalid IMA indices',()=>{
  assert.throws(()=>readAiff(aifc('sowt',16,[0,1],2)),/frame count/);
  assert.throws(()=>readAiff(aifc('bogu',8,[0])),/Unsupported AIFF encoding/);
  const packet=new Uint8Array(34);
  packet[1]=127;
  assert.throws(()=>readAiff(aifc('ima4',4,packet,1),{decode:true}),/step index/);
});

test('WAV chunks preserve Unicode, sample loop, root, and tempo alongside byte-identical PCM',()=>{
  const pcm=new Uint8Array([1,0,2,0,3,0,4,0]);
  const tag={'sound.playmode':'loop','sound.pitch':-12,'time.mode':'off',name:'Я'};
  const options={channels:1,sample_rate:46875,format:'s16'};
  const wav=writeWav({...options,extra:{midi_root_note:61,loop_start:1,loop_end:3,bpm:121.5,
    json:JSON.stringify(tag)}},pcm);
  const {dataOffset,dataSize}=parseWavAudioMeta(wav);
  assert.deepEqual(wav.slice(dataOffset,dataOffset+dataSize),pcm);
  assert.deepEqual(parseKo2Metadata(wav),tag);
  assert.deepEqual(readWavSamplerMetadata(wav,tag),{
    midi_root_note:61,loop_start:1,loop_end:3,bpm:121.5,json:JSON.stringify(tag)
  });
  const rootZero=writeWav({...options,extra:{midi_root_note:0}},pcm);
  assert.equal(parseWavAudioMeta(rootZero).dataOffset,44);
});

test('My EP checks exact frame count before fast playback or slow decoding',async()=>{
  const makeFile=(frames,rate)=>new File([writeWav({channels:1,sample_rate:rate,format:'s16'},
    new Uint8Array(frames*2))],'boundary.wav',{type:'audio/wav'});
  const rate=8000;
  const exact=await prepareEp133Sample(makeFile(40*rate,rate),{targetSampleRate:rate});
  assert.equal(exact.data.length,40*rate*2);
  for(const targetSampleRate of [rate,46875]){
    await assert.rejects(prepareEp133Sample(makeFile(40*rate+1,rate),{targetSampleRate}),/40 seconds/);
  }
});

test('My EP rejects a compressed file by decoded duration and closes the decoder',async t=>{
  const rate=44100;
  const bytes=new Uint8Array(42);
  bytes.set(new TextEncoder().encode('fLaC'));
  bytes[4]=128;
  bytes[7]=34;
  new DataView(bytes.buffer).setUint32(18,rate<<12);
  let closed=0;
  globalThis.window={AudioContext:class{
    constructor(options){assert.equal(options.sampleRate,rate);}
    async decodeAudioData(){return{length:40*rate+1,sampleRate:rate};}
    async close(){closed++;}
  }};
  t.after(()=>{delete globalThis.window;});
  const file=new File([bytes],'long.flac',{type:'audio/flac'});
  await assert.rejects(prepareEp133Sample(file),/40 seconds/);
  assert.equal(closed,1);
});
