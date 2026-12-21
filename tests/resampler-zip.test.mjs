import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import {createZip} from '../js/zip.js';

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
