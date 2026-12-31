import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import {createZip,crc32} from '../js/zip.js';
import {readZip,readStoredZipViews} from '../js/archive/zipReader.js';

test('standalone resampler WASM is pinned and has no dynamic imports',async()=>{
  const bytes=await fs.readFile(new URL('../js/audio/independent/src.wasm',import.meta.url));
  assert.equal(
    crypto.createHash('sha256').update(bytes).digest('hex'),
    '143a4ca25791ade2889643a0b03299553b5e35d1050530fdbb97f4be486654c3'
  );
  const module=new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module),[]);
  assert.deepEqual(WebAssembly.Module.exports(module).map(({name})=>name).sort(),
    ['free','malloc','memory','quantize','resample']);
});


test('shared AudioEngine owns the reference resampler ABI for SpeedUpperCut and My EP',async()=>{const [engine,epAudio,processor,waveform]=await Promise.all([fs.readFile(new URL('../js/audio/audioEngine.js',import.meta.url),'utf8'),fs.readFile(new URL('../js/ep133/audio.js',import.meta.url),'utf8'),fs.readFile(new URL('../js/audio/processor.js',import.meta.url),'utf8'),fs.readFile(new URL('../js/audio/waveform-editor.js',import.meta.url),'utf8')]);assert.match(engine,/independent\/engine\.js/);assert.match(engine,/reference\.resampleAudioData/);assert.match(engine,/reference\.createWav/);assert.match(epAudio,/from '\.\.\/audio\/audioEngine\.js\?v=/);assert.match(epAudio,/resampleReferenceAudioData/);assert.match(epAudio,/createReferenceWav/);assert.doesNotMatch(epAudio,/getLibSampleRateModule/);assert.doesNotMatch(epAudio,/\.resampleAudioData\(/);assert.match(processor,/resampleAudioBufferReference/);assert.match(processor,/encodeReferenceEpWav/);assert.doesNotMatch(processor,/const pos=i\*srcRate\*speed\/targetSampleRate/);assert.match(waveform,/encodeReferenceEpWav/);assert.match(waveform,/from '\.\/audioEngine\.js\?v=/);assert.doesNotMatch(waveform,/encodeWav\(/);});

test('ZIP local and central headers use the same UTF-8 flag',async()=>{
  const blob=await createZip([{path:'тест.wav',blob:new Blob([new Uint8Array([1,2,3])])}]);
  const bytes=new Uint8Array(await blob.arrayBuffer());
  const view=new DataView(bytes.buffer);
  assert.equal(view.getUint16(6,true),0x800);
  const central=bytes.findIndex((_,i)=>bytes[i]===0x50&&bytes[i+1]===0x4b&&bytes[i+2]===0x01&&bytes[i+3]===0x02);
  assert.ok(central>0);
  assert.equal(view.getUint16(central+8,true),0x800);
});

test('ZIP cancellation during a member read does not start another member',async()=>{
  const calls=[];
  let cancelled=false;
  const files=['one.wav','two.wav'].map(path=>({path,blob:{async arrayBuffer(){
    calls.push(path);
    cancelled=true;
    return new ArrayBuffer(4);
  }}}));
  await assert.rejects(createZip(files,{shouldCancel:()=>cancelled}),{name:'AbortError'});
  assert.deepEqual(calls,['one.wav']);
});

test('ZIP CRC-32 matches known reflected-polynomial vectors for byte buffers and views',()=>{
  assert.equal(crc32(Buffer.from('123456789')),0xcbf43926);
  assert.equal(crc32(new Uint8Array()),0);
  assert.equal(crc32(Uint8Array.from({length:256},(_,index)=>index)),0x29058c73);
  const bytes=Uint8Array.of(3,0,0,128,255,0,255,127,128,7);
  assert.equal(crc32(bytes.subarray(1,-1)),0x4a71dec9);
  assert.equal(crc32(new Uint8Array(17).fill(255)),0x025d4abc);
});

test('stored UTF-8 ZIP stays byte-identical and both readers reject a corrupted payload',async()=>{
  const payload=Uint8Array.of(0,128,255,0);
  const zip=await createZip([{path:'тест.wav',blob:new Blob([payload])}]);
  const bytes=Buffer.from(await zip.arrayBuffer());
  assert.equal(bytes.toString('hex'),
    '504b030414000008000000000000ee39555304000000040000000c000000d182d0b5d181d1822e7761760080ff00'+
    '504b0102140014000008000000000000ee39555304000000040000000c0000000000000000000000000000000000d182d0b5d181d1822e776176'+
    '504b050600000000010001003a0000002e0000000000');
  const options={checkPath:name=>{assert.equal(name,'тест.wav');return name;}};
  assert.deepEqual(Uint8Array.from((await readZip(bytes,options)).get('тест.wav')),payload);
  const payloadOffset=30+bytes.readUInt16LE(26)+bytes.readUInt16LE(28);
  bytes[payloadOffset+1]^=1;
  await assert.rejects(readZip(bytes,options),/ZIP CRC mismatch/);
  assert.throws(()=>readStoredZipViews(bytes,options),/ZIP CRC mismatch/);
});


test('safe ZIP export rejects backslashes in ordinary source names before reading WAV blobs',async()=>{
  let reads=0;
  const blob={async arrayBuffer(){reads++;return new ArrayBuffer(4);}};
  for(const path of ['Drums_x2/Kick\\Take.wav','Drums_x2/Room\\Takes/Kick.wav','Kick\\Take_x2_01.wav']){
    await assert.rejects(createZip([{path,blob}],{strictPaths:true}),/unsafe ZIP path/i);
  }
  assert.equal(reads,0);
});

test('safe ZIP export preserves unambiguous nested folders and names',async()=>{
  const files=['Kit_x2/Room Takes/001 Kick.wav','Kit_x2/Room Takes/001 Kick (2).wav','Kit_x2/Other/тест.wav'];
  const zip=await createZip(files.map(path=>({path,blob:new Blob([Uint8Array.of(1,2,3)])})),{strictPaths:true});
  const entries=await readZip(await zip.arrayBuffer(),{checkPath:name=>name});
  assert.deepEqual([...entries.keys()],files);
  for(const entry of entries.values())assert.deepEqual(entry,Uint8Array.of(1,2,3));
});

test('strict ZIP export refuses a file colliding with an implied directory in either order',async()=>{
  for(const [a,b] of [
    ['Kit_x2/Room/Kick.wav','Kit_x2/Room/Kick.wav/Snare.wav'],
    ['Kit_x2/Room/Kick.wav','Kit_x2/Room/kick.WAV/Snare.wav'],
    ['Kit_x2/Room/Café.wav','Kit_x2/Room/Cafe\u0301.wav/Snare.wav']
  ]){
    for(const paths of [[a,b],[b,a]]){
      let reads=0;
      const blob={async arrayBuffer(){reads++;return new ArrayBuffer(4);}};
      await assert.rejects(createZip(paths.map(path=>({path,blob})),{strictPaths:true}),/unsafe ZIP path.*collision/i);
      assert.equal(reads,0,'all archive paths must be checked before copying WAV blobs');
    }
  }
});

test('strict ZIP export refuses equivalent filename and directory aliases without merging them',async()=>{
  for(const paths of [
    ['Kit_x2/Snare.wav','Kit_x2/Snare.wav'],
    ['Kit_x2/Snare.wav','Kit_x2/snare.WAV'],
    ['Kit_x2/Café.wav','Kit_x2/Cafe\u0301.wav'],
    ['Kit_x2/Café/Kick.wav','Kit_x2/Cafe\u0301/Snare.wav'],
    ['Kit_x2/Takes/Kick.wav','Kit_x2/takes/Snare.wav']
  ]){
    let reads=0;
    const blob={async arrayBuffer(){reads++;return new ArrayBuffer(4);}};
    await assert.rejects(createZip(paths.map(path=>({path,blob})),{strictPaths:true}),/unsafe ZIP path.*collision/i);
    assert.equal(reads,0);
  }
});

test('strict ZIP export enforces the 16-bit UTF-8 filename length before reading any blob',async()=>{
  const atLimit='é'.repeat(32765)+'x.wav'; // 65,535 UTF-8 bytes.
  const overLimit='é'.repeat(32766)+'x.wav'; // 65,537 UTF-8 bytes.
  let reads=0;
  const blob={async arrayBuffer(){reads++;return new Uint8Array([1,2,3]).buffer;}};
  await assert.rejects(createZip([{path:'legitimate.wav',blob},{path:overLimit,blob}],{strictPaths:true}),/unsafe ZIP path.*65535/i);
  assert.equal(reads,0);
  const zip=await createZip([{path:atLimit,blob}],{strictPaths:true});
  const entries=await readZip(await zip.arrayBuffer(),{checkPath:name=>name});
  assert.deepEqual([...entries.keys()],[atLimit]);
  assert.deepEqual(entries.get(atLimit),Uint8Array.of(1,2,3));
  assert.equal(reads,1);
});
