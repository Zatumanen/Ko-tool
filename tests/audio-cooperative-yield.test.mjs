import test from 'node:test';
import assert from 'node:assert/strict';
import {convertChannels,normalizeBuffer,quantizeBuffer,trimSilence} from '../js/audio/processor.js';

class BufferFixture {
  constructor({length,sampleRate,numberOfChannels}) {
    Object.assign(this,{length,sampleRate,numberOfChannels,duration:length/sampleRate});
    this.data=Array.from({length:numberOfChannels},()=>new Float32Array(length));
  }
  getChannelData(index){return this.data[index];}
}
globalThis.AudioBuffer=BufferFixture;
function input(length=240000,channels=2){
  return new BufferFixture({length,sampleRate:48000,numberOfChannels:channels});
}

// Model fast sample checkpoints with a frozen monotonic clock. Running a
// new timer for every small chunk, even without elapsed work, is the bug.
function fakeTasks(t,{elapsedPerRead=0,onTask=()=>{}}={}){
  let reads=0,count=0;
  t.mock.method(performance,'now',()=>++reads*elapsedPerRead);
  t.mock.method(globalThis,'setTimeout',(callback,delay)=>{
    assert.equal(delay,0);
    queueMicrotask(()=>{onTask(++count);callback();});
  });
  return ()=>count;
}

test('normalization avoids a timer per chunk when its work budget is not elapsed',async t=>{
  const count=fakeTasks(t),source=input();
  source.getChannelData(0).fill(.25);
  source.getChannelData(1).fill(-.125);
  const out=await normalizeBuffer(source);
  assert.deepEqual(out.getChannelData(0),new Float32Array(source.length).fill(1));
  assert.deepEqual(out.getChannelData(1),new Float32Array(source.length).fill(-.5));
  assert.equal(source.getChannelData(0)[0],.25);
  assert.equal(count(),1);
});

test('quantization keeps exact s16 samples without a timer per fast chunk',async t=>{
  const count=fakeTasks(t),source=input();
  source.getChannelData(0).fill(.125);
  source.getChannelData(1).fill(-.125);
  const out=await quantizeBuffer(source,16);
  assert.deepEqual(out.getChannelData(0),new Float32Array(source.length).fill(Math.round(.125*32767)/32767));
  assert.deepEqual(out.getChannelData(1),new Float32Array(source.length).fill(-.125));
  assert.equal(count(),1);
});

test('channel averaging keeps exact samples without a timer per fast chunk',async t=>{
  const count=fakeTasks(t),source=input();
  source.getChannelData(0).fill(.5);
  source.getChannelData(1).fill(-.25);
  const out=await convertChannels(source,1);
  assert.deepEqual(out.getChannelData(0),new Float32Array(source.length).fill(.125));
  assert.equal(out.numberOfChannels,1);
  assert.equal(count(),1);
});

test('trim retains the exact sample boundaries without a timer per fast chunk',async t=>{
  const count=fakeTasks(t),source=input(360000);
  source.getChannelData(0).fill(.5,100000,250000);
  source.getChannelData(1).fill(-.25,100000,250000);
  const out=await trimSilence(source);
  assert.equal(out.length,150000);
  assert.deepEqual(out.getChannelData(0),new Float32Array(out.length).fill(.5));
  assert.deepEqual(out.getChannelData(1),new Float32Array(out.length).fill(-.25));
  assert.equal(count(),1);
});

test('slow checkpoints still yield tasks and stop when cancellation is delivered during a yield',async t=>{
  let cancelled=false;
  const count=fakeTasks(t,{elapsedPerRead:16,onTask:n=>{if(n===2)cancelled=true;}});
  const source=input();
  source.getChannelData(0).fill(.125);
  await assert.rejects(normalizeBuffer(source,{shouldCancel:()=>cancelled}),{name:'AbortError'});
  assert.equal(count(),2);
});

test('quantization still checks cancellation at sample checkpoints even with no elapsed time',async t=>{
  fakeTasks(t);
  let checks=0;
  await assert.rejects(quantizeBuffer(input(),16,{shouldCancel:()=>++checks>=5}),{name:'AbortError'});
});

test('quantization stops after its final task yield when cancellation arrives inside that timer',async t=>{
  let cancelled=false;
  const count=fakeTasks(t,{onTask:()=>{cancelled=true;}});
  await assert.rejects(quantizeBuffer(input(1,1),16,{shouldCancel:()=>cancelled}),{name:'AbortError'});
  assert.equal(count(),1);
});
