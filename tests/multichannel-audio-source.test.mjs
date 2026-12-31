import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {decodeAudio,convertChannels,processAudio,processAudioInputs,resolveOutputChannels} from '../js/audio/processor.js';
import {parseWavAudioMeta} from '../js/ep133/audio.js';
import {prepareMyEpRepitchSample} from '../js/ep133/myEpRepitch.js';
import {describeAudioImportFailure} from '../js/audio/importPolicy.js';

// Synthetic PCM only. The actual bundled SRC and WAV writer are used below;
// the AudioBuffer stand-in merely provides the native planar storage contract.
class FixtureBuffer{
  constructor({length,sampleRate,numberOfChannels}){
    Object.assign(this,{length,sampleRate,numberOfChannels,duration:length/sampleRate});
    this.data=Array.from({length:numberOfChannels},()=>new Float32Array(length));
  }
  getChannelData(channel){return this.data[channel];}
}
globalThis.AudioBuffer=FixtureBuffer;
globalThis.fetch=async url=>{
  assert.equal(new URL(url).protocol,'file:');
  assert.match(new URL(url).pathname,/\/audio\/independent\/src\.wasm$/);
  return new Response(await readFile(url));
};

const rate=48000;
function makeWav({channels,frames=4800,signalChannel=0,amplitude=16000}){
  const stride=channels*2,bytes=Buffer.alloc(44+frames*stride);
  bytes.write('RIFF',0);bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);
  bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(channels,22);
  bytes.writeUInt32LE(rate,24);bytes.writeUInt32LE(rate*stride,28);bytes.writeUInt16LE(stride,32);bytes.writeUInt16LE(16,34);
  bytes.write('data',36);bytes.writeUInt32LE(frames*stride,40);
  for(let n=0;n<frames;n++)bytes.writeInt16LE(n%100<50?amplitude:-amplitude,44+n*stride+signalChannel*2);
  return bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
}
const options={fidelity:'mid',channels:'mono',autoTrim:false};
async function readResult(result){
  const bytes=new Uint8Array(await result.blob.arrayBuffer()),fmt=parseWavAudioMeta(bytes);
  return{fmt,pcm:bytes.slice(fmt.dataOffset,fmt.dataOffset+fmt.dataSize)};
}

test('explicit Mono retains all 4 PCM WAV channels through the existing equal average and actual writer',async()=>{
  const source=makeWav({channels:4,signalChannel:2}),before=new Uint8Array(source).slice();
  const decoded=await decodeAudio(source,null,{outputMode:'mono'});
  assert.equal(decoded.numberOfChannels,4);
  assert.ok(decoded.getChannelData(2).some(x=>x!==0));
  assert.ok([0,1,3].every(c=>decoded.getChannelData(c).every(x=>x===0)));
  const mixed=await convertChannels(decoded,1);
  assert.equal(mixed.getChannelData(0)[0],decoded.getChannelData(2)[0]/4);
  const rendered=await readResult(await processAudio(source,options));
  const control=await readResult(await processAudio(makeWav({channels:1,amplitude:4000}),options));
  assert.equal(rendered.fmt.channels,1);
  assert.equal(rendered.fmt.rate,32000);
  assert.ok(rendered.pcm.some(x=>x!==0),'the only audible source channel must not vanish');
  assert.deepEqual(rendered.pcm,control.pcm,'the existing documented equal average must be the same as the mono control');
  assert.deepEqual(new Uint8Array(source),before,'the original input must be untouched');
});

for(const mode of ['stereo','original'])test('known 4-channel WAV is refused before allocation or conversion for '+mode,async t=>{
  const source=makeWav({channels:4,signalChannel:2}),before=new Uint8Array(source).slice(),stages=[];
  const Native=globalThis.AudioBuffer;
  let allocations=0;
  globalThis.AudioBuffer=class extends Native{constructor(args){super(args);allocations++;}};
  t.after(()=>{globalThis.AudioBuffer=Native;});
  await assert.rejects(processAudio(source,{...options,channels:mode},{stage:s=>stages.push(s)}),/mono or stereo.*4 channels.*Select Mono/i);
  assert.equal(allocations,0);
  assert.ok(!stages.includes('channels')&&!stages.includes('reference-wav'));
  assert.deepEqual(new Uint8Array(source),before);
});

test('decoder defaults and explicit Stereo mixing cannot silently take only two lanes of a multichannel input',async()=>{
  await assert.rejects(decodeAudio(makeWav({channels:4,signalChannel:2})),/mono or stereo.*4 channels/i);
  const source=new FixtureBuffer({length:1,sampleRate:rate,numberOfChannels:4});
  await assert.rejects(convertChannels(source,2),/mono or stereo.*4 channels/i);
  assert.throws(()=>resolveOutputChannels(4,'stereo'),/mono or stereo.*4 channels/i);
});

// FLAC STREAMINFO channel count is known before browser allocation. The
// mocked decoder result deliberately disagrees with that recognized header.
function flacHeader(channels,frames=4800){
  const b=new Uint8Array(42);b.set(new TextEncoder().encode('fLaC'));b[4]=128;b[7]=34;
  const v=new DataView(b.buffer);v.setUint32(18,(rate<<12)|((channels-1)<<9)|(15<<4));v.setUint32(22,frames);
  return b.buffer;
}

test('known compressed layout may not silently lose a channel inside the browser decoder',async()=>{
  let decodes=0;
  const context={sampleRate:rate,decodeAudioData:async()=>{decodes++;return new FixtureBuffer({length:4800,sampleRate:rate,numberOfChannels:2});}};
  await assert.rejects(decodeAudio(flacHeader(4),context,{outputMode:'stereo'}),/mono or stereo.*4 channels/i);
  assert.equal(decodes,0);
  await assert.rejects(decodeAudio(flacHeader(4),context,{outputMode:'mono'}),/channel count.*4.*2/i);
  assert.equal(decodes,1);
});

test('large source channel count and full channel PCM budget are rejected before allocation or Web Audio',async t=>{
  const Native=globalThis.AudioBuffer;let allocations=0;
  globalThis.AudioBuffer=class extends Native{constructor(args){super(args);allocations++;}};
  t.after(()=>{globalThis.AudioBuffer=Native;});
  await assert.rejects(decodeAudio(makeWav({channels:33,frames:1,signalChannel:2}),null,{outputMode:'mono'}),/33 channels.*32/i);
  assert.equal(allocations,0);
  const context={sampleRate:rate,decodeAudioData:async()=>assert.fail('oversized declared source reached Web Audio')};
  await assert.rejects(decodeAudio(flacHeader(4,17_000_000),context,{outputMode:'mono'}),/Float32 limit/);
});

test('browser-decoded multichannel PCM only enters explicit Mono and averages every exposed lane',async()=>{
  const source=new FixtureBuffer({length:4800,sampleRate:rate,numberOfChannels:4});
  for(let n=0;n<source.length;n++)source.getChannelData(2)[n]=(n%100<50?.5:-.5);
  const context={sampleRate:rate,decodeAudioData:async()=>source};
  const unknown=new Uint8Array([0x50,0x43,0x4d]).buffer;
  await assert.rejects(processAudio(unknown,{...options,channels:'stereo',context}),/mono or stereo.*4 channels.*Select Mono/i);
  const rendered=await readResult(await processAudio(unknown,{...options,context}));
  assert.equal(rendered.fmt.channels,1);
  assert.ok(rendered.pcm.some(x=>x!==0));
  assert.equal(source.getChannelData(2)[0],.5);
});

test('best-effort Original batch keeps other files and reports unsupported layout instead of exporting silence',async()=>{
  const sources=[new File([makeWav({channels:1})],'before.wav'),new File([makeWav({channels:4,signalChannel:2})],'four.wav'),new File([makeWav({channels:2})],'after.wav')];
  const output=[],errors=[];
  for await(const entry of processAudioInputs(sources,{...options,channels:'original'},{onFileError:(error,file)=>errors.push(describeAudioImportFailure(error,file))}))output.push([entry.file.name,entry.result.channels]);
  assert.deepEqual(output,[['before.wav',1],['after.wav',2]]);
  assert.equal(errors.length,1);
  assert.match(errors[0],/four\.wav.*4 channels.*Select Mono/i);
});

test('My EP raw REPITCH Original refuses a multichannel source before direct upload preparation',async()=>{
  const file=new File([makeWav({channels:4,signalChannel:2})],'four.wav');
  let prepares=0;
  await assert.rejects(prepareMyEpRepitchSample(file,{prepareDirect:async()=>{prepares++;throw Error('unexpected upload preparation');}}),/mono or stereo.*4 channels/i);
  assert.equal(prepares,0);
});
