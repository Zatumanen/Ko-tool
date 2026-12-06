import test from 'node:test';
import assert from 'node:assert/strict';
import {readAiff,readCompressedRate} from '../js/audio/independent/containers.js';
import {writeWav,readWavSamplerMetadata} from '../js/audio/independent/wav.js';
import {parseWavAudioMeta,parseKo2Metadata,prepareEp133Sample} from '../js/ep133/audio.js';
import {convertChannels,decodeAudio,processAudioInputs} from '../js/audio/processor.js';
import {preflightRepitchBatch} from '../js/ep133/myEpRepitch.js';

function aifc(codec,bits,payload,frames=payload.length,{offset=0,blockSize=0}={}){
  const dataSize=offset+payload.length;
  const bytes=new Uint8Array(60+dataSize+(dataSize&1));
  const view=new DataView(bytes.buffer);
  const text=(offset,s)=>bytes.set(new TextEncoder().encode(s),offset);
  text(0,'FORM');view.setUint32(4,bytes.length-8);text(8,'AIFC');
  text(12,'COMM');view.setUint32(16,24);view.setUint16(20,1);
  view.setUint32(22,frames);view.setUint16(26,bits);
  view.setUint16(28,0x400e);view.setBigUint64(30,48000n<<48n);text(38,codec);
  text(44,'SSND');view.setUint32(48,8+dataSize);
  view.setUint32(52,offset);view.setUint32(56,blockSize);bytes.set(payload,60+offset);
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

test('AIFC accepts aligned SSND and PCM stored in whole bytes',()=>{
  const aligned=aifc('NONE',12,[0x80,0,0x40,0],2,{offset:4,blockSize:4});
  const twentyBit=aifc('NONE',20,[0x80,0,0,0x40,0,0],2);
  for(const file of [aligned,twentyBit]){
    assert.deepEqual(Array.from(readAiff(file,{decode:true}).output),[-1,.5]);
  }
  new DataView(aligned.buffer).setUint32(52,100);
  assert.throws(()=>readAiff(aligned),/SSND layout/);
});

test('MP3 rate lookup recognizes consecutive frames after leading padding',()=>{
  const header=[0xff,0xfb,0x90,0];
  // MPEG-1 Layer III at 128 kbps and 44.1 kHz. A frame is 417 bytes without padding.
  const first=16,frameLength=417;
  const bytes=new Uint8Array(first+2*frameLength);
  bytes.set(header,first);
  assert.equal(readCompressedRate(bytes),null);
  bytes.set(header,first+frameLength);
  assert.equal(readCompressedRate(bytes),44100);
  bytes[first+frameLength+2]=0x94;
  assert.equal(readCompressedRate(bytes),null);
});

test('compressed rate lookup handles an ID3-prefixed FLAC and M4A with a leading free box',()=>{
  const flac=new Uint8Array(52);
  flac.set([0x49,0x44,0x33,3],0);
  flac.set([0x66,0x4c,0x61,0x43,128,0,0,34],10);
  new DataView(flac.buffer).setUint32(28,44100<<12);
  assert.equal(readCompressedRate(flac),44100);

  const box=(kind,...content)=>{
    const result=new Uint8Array(8+content.reduce((sum,bytes)=>sum+bytes.length,0));
    new DataView(result.buffer).setUint32(0,result.length);
    result.set(new TextEncoder().encode(kind),4);
    let offset=8;
    for(const bytes of content){result.set(bytes,offset);offset+=bytes.length;}
    return result;
  };
  const entry=new Uint8Array(28);
  new DataView(entry.buffer).setUint32(24,48000*65536);
  const formats=box('stsd',new Uint8Array(8),box('mp4a',entry));
  const movie=['stbl','minf','mdia','trak','moov'].reduce((value,id)=>box(id,value),formats);
  const media=Uint8Array.of(...box('free'),...box('ftyp',new Uint8Array(8)),...movie);
  assert.equal(readCompressedRate(media),48000);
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

test('TNGE checks UTF-8, the parent LIST boundary and the outer padding',()=>{
  const tag={'sound.playmode':'loop',label:'яркий'};
  const wav=writeWav({channels:1,sample_rate:46875,format:'s16',extra:{json:JSON.stringify(tag)}},
    new Uint8Array(32));
  const entry=Buffer.from(wav).indexOf('TNGE');
  const wrongUtf8=wav.slice();
  wrongUtf8[entry+8]=0xff;
  assert.deepEqual(parseKo2Metadata(wav),tag);
  assert.throws(()=>parseKo2Metadata(wrongUtf8),/metadata JSON/);
  const crossing=wav.slice();
  const view=new DataView(crossing.buffer);
  view.setUint32(entry+4,view.getUint32(entry+4,true)+1,true);
  assert.throws(()=>parseKo2Metadata(crossing),/past its LIST/);
  assert.throws(()=>parseKo2Metadata(wav.subarray(0,-1)),/RIFF\/WAVE length/);
});

test('oversized file is rejected before reading or running the decoder',async()=>{
  const oversized={name:'large.wav',size:256*1024*1024+1,arrayBuffer:async()=>assert.fail('read oversized file')};
  await assert.rejects(prepareEp133Sample(oversized),/per-file limit/);
  await assert.rejects(preflightRepitchBatch([oversized]),/per-file limit/);
  await assert.rejects(processAudioInputs([oversized]).next(),/per-file limit/);
  const context={decodeAudioData:async()=>assert.fail('called decoder for oversized input')};
  await assert.rejects(decodeAudio(new ArrayBuffer(64*1024*1024+1),context),/64 MiB per-file limit/);
  await assert.rejects(convertChannels({length:33_554_433,sampleRate:48000,numberOfChannels:1},2),/Float32 limit/);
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
  new DataView(bytes.buffer).setUint32(22,40*rate+1);
  await assert.rejects(prepareEp133Sample(new File([bytes],'declared-long.flac')),/40 seconds/);
  assert.equal(closed,1,'declared duration is rejected before Web Audio is opened');
  new DataView(bytes.buffer).setUint32(22,67_108_865);
  await assert.rejects(decodeAudio(bytes.buffer,{
    sampleRate:rate,decodeAudioData:async()=>assert.fail('Called Web Audio for oversized FLAC')
  }),/Float32 limit/);
});
