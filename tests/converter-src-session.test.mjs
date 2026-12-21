import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createConverterSrcSession} from '../js/audio/converter-src-session.js';
import {getReferenceAudioModule} from '../js/audio/audioEngine.js';

class WorkerProbe {
 static instances=[];
 constructor(url,options){
  this.url=url;this.options={type:options.type};this.messages=[];this.terminated=0;
  WorkerProbe.instances.push(this);
 }
 postMessage(data,transfer){
  this.messages.push({data:structuredClone(data,{transfer}),transferCount:transfer.length});
 }
 terminate(){this.terminated++;}
 reply(data){this.onmessage?.({data});}
}
const pcm=()=>Float32Array.of(.25,-.25).buffer;
const resample=(provider,input=pcm())=>provider.resampleAudioData(input,48000,32000,'pcm','pcm',16,1);

test('legacy provider remains selected when Worker is unavailable',()=>{
 const session=createConverterSrcSession({WorkerClass:null});
 assert.equal(session.moduleProvider,undefined);
 session.dispose();session.dispose();
});

test('lazy one-worker batch transfers owned PCM and uses the canonical WAV encoder',async()=>{
 const start=WorkerProbe.instances.length;
 const session=createConverterSrcSession({WorkerClass:WorkerProbe});
 const provider=await session.moduleProvider(), canonical=await getReferenceAudioModule();
 assert.equal(WorkerProbe.instances.length,start);
 const meta={channels:1,sample_rate:32000,format:'s16',extra:{}},sample=new Uint8Array([0,0,1,0]);
 assert.deepEqual(provider.createWav('a.wav',meta,sample),canonical.createWav('a.wav',meta,sample));
 assert.equal(WorkerProbe.instances.length,start);
 const input=pcm(),first=resample(provider,input);
 assert.equal(input.byteLength,0);
 const worker=WorkerProbe.instances[start];
 assert.match(worker.url.pathname,/\/audio\/converter-src-worker\.js$/);
 assert.equal(worker.options.type,'module');
 assert.equal(worker.messages[0].transferCount,1);
 const {id,args}=worker.messages[0].data;
 assert.deepEqual(Array.from(new Float32Array(args[0])),[.25,-.25]);
 assert.deepEqual(args.slice(1),[48000,32000,'pcm','pcm',16,1]);
 await assert.rejects(resample(provider),/in progress/i);
 worker.reply({id,pcm:sample});assert.deepEqual(await first,sample);
 const second=resample(provider);
 worker.reply({id:worker.messages[1].data.id,pcm:sample});assert.deepEqual(await second,sample);
 assert.equal(WorkerProbe.instances.length,start+1);
 session.dispose();session.dispose();
 assert.equal(worker.terminated,1);
 await assert.rejects(resample(provider),/closed/i);
});

test('an engine error rejects only that file and the same worker can process the next file',async()=>{
 const start=WorkerProbe.instances.length, session=createConverterSrcSession({WorkerClass:WorkerProbe});
 const provider=await session.moduleProvider();
 const pending=resample(provider),worker=WorkerProbe.instances[start];
 worker.reply({id:worker.messages[0].data.id,error:'Could not load the audio resampler.'});
 await assert.rejects(pending,/Could not load the audio resampler/);
 const next=resample(provider,Float32Array.of(.1,-.1,.2,-.2).buffer);
 assert.equal(worker.messages.length,2);
 worker.reply({id:worker.messages[1].data.id,pcm:new Uint8Array([1,2])});
 assert.deepEqual(await next,new Uint8Array([1,2]));
 assert.equal(WorkerProbe.instances.length,start+1);
 assert.equal(worker.terminated,0);
 session.dispose();
 assert.equal(worker.terminated,1);
});

test('dispose rejects active work and removes worker handlers',async()=>{
 const start=WorkerProbe.instances.length,session=createConverterSrcSession({WorkerClass:WorkerProbe});
 const provider=await session.moduleProvider(),pending=resample(provider),worker=WorkerProbe.instances[start];
 session.dispose();
 await assert.rejects(pending,/closed/i);
 assert.equal(worker.terminated,1);
 assert.equal(worker.onmessage,null);
 assert.equal(worker.onerror,null);
 assert.equal(worker.onmessageerror,null);
});

test('malformed replies, construction errors and transport errors reject without a second worker',async()=>{
 const failure=new Error('constructor failed');
 const bad=createConverterSrcSession({WorkerClass:class{constructor(){throw failure;}}});
 const p=await bad.moduleProvider();await assert.rejects(resample(p),failure);await assert.rejects(resample(p),failure);
 for(const trigger of ['malformed','load','message']){
  const session=createConverterSrcSession({WorkerClass:WorkerProbe});
  const provider=await session.moduleProvider(),pending=resample(provider),worker=WorkerProbe.instances.at(-1);
  if(trigger==='malformed')worker.reply({id:worker.messages[0].data.id,pcm:{}});
  if(trigger==='load')worker.onerror({message:'worker load failed'});
  if(trigger==='message')worker.onmessageerror({});
  await assert.rejects(pending,/worker/i);
  const launched=WorkerProbe.instances.length;
  await assert.rejects(resample(provider),/worker/i);
  assert.equal(WorkerProbe.instances.length,launched);
  assert.equal(worker.terminated,1);
  session.dispose();
 }
});

test('classic-only Worker and explicit module NotSupportedError keep exact canonical PCM without dispatch',async()=>{
 const oldFetch=globalThis.fetch;
 globalThis.fetch=async url=>{
  assert.equal(url.protocol,'file:');
  assert.match(url.pathname,/\/independent\/src\.wasm$/);
  return new Response(await readFile(url));
 };
 try{
  const canonical=await getReferenceAudioModule();
  const input=()=>Float32Array.from({length:4800},(_,i)=>Math.sin(i*.1)*.4).buffer;
  const expected=await canonical.resampleAudioData(input(),48000,32000,'pcm','pcm',16,1);
  assert.ok(expected.length>0);
  let boots=0,terminations=0,dispatches=0;
  const legacy=createConverterSrcSession({WorkerClass:class{
   constructor(){boots++;}
   postMessage(){dispatches++;throw Error('Legacy worker must not receive PCM');}
   terminate(){terminations++;}
  }});
  const provider=await legacy.moduleProvider();
  assert.equal(boots,0);
  for(let i=0;i<2;i++){
   const raw=input(),len=raw.byteLength;
   assert.deepEqual(await resample(provider,raw),expected);
   assert.equal(raw.byteLength,len);
  }
  legacy.dispose();
  assert.deepEqual({boots,terminations,dispatches},{boots:1,terminations:1,dispatches:0});

  let unsupportedBoots=0;
  const unsupported=createConverterSrcSession({WorkerClass:class{
   constructor(_url,options){
    assert.equal(options.type,'module');unsupportedBoots++;
    throw new DOMException('Module workers are not supported','NotSupportedError');
   }
  }});
  const alt=await unsupported.moduleProvider();
  assert.deepEqual(await resample(alt,input()),expected);
  assert.deepEqual(await resample(alt,input()),expected);
  assert.equal(unsupportedBoots,1);
  unsupported.dispose();

  const denied=createConverterSrcSession({WorkerClass:class{
   constructor(_url,options){
    assert.equal(options.type,'module');
    throw new DOMException('Worker blocked by security policy','SecurityError');
   }
  }});
  const blocked=await denied.moduleProvider();
  const raw=input(),len=raw.byteLength;
  await assert.rejects(resample(blocked,raw),{name:'SecurityError'});
  assert.equal(raw.byteLength,len);
  denied.dispose();
 }finally{globalThis.fetch=oldFetch;}
});
