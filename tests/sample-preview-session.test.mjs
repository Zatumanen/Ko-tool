import test from 'node:test';
import assert from 'node:assert/strict';
import{createSampleReadController}from '../js/ep133/ui/sampleReadController.js';
const slot=id=>({id,file:{}});
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture({failStop=false}={}){
  let token='A',firstAck,first=new Promise(resolve=>{firstAck=resolve;});
  const ops=[],timers=[];
  const controller=createSampleReadController({
    isConnected:()=>!!token,getDeviceSessionToken:()=>token,getMemory:()=>null,
    startPlayback:id=>{ops.push(['start',token,id]);return id===1?first:Promise.resolve();},
    stopPlayback:async id=>{ops.push(['stop',token,id]);if(failStop)throw new Error('Stop not acknowledged');},
    setTimeoutFn:cb=>{timers.push(cb);return timers.length;},clearTimeoutFn:()=>{},
    reportError:()=>{},consoleRef:{warn:()=>{}}
  });
  return{controller,ops,firstAck,reconnect:()=>{token='B';},timers};
}
test('only the latest pending preview starts, after the original confirmed stop',async()=>{
  const f=fixture(),c=f.controller;
  const first=c.audition(slot(1));
  await flush();
  const stale=c.audition(slot(2)),latest=c.audition(slot(3));
  f.firstAck();
  await Promise.all([first,stale,latest]);
  assert.deepEqual(f.ops,[['start','A',1],['stop','A',1],['start','A',3]]);
  f.timers[0]?.();
  assert.equal(c.getPlayingNodeId(),3);
});
test('explicit stop waits for pending start and never leaks a replacement-session command',async()=>{
  const f=fixture(),c=f.controller;
  const first=c.audition(slot(1));await flush();
  const second=c.audition(slot(2));
  let stopped=false;
  const stop=c.stopPreview().then(()=>{stopped=true;});
  await flush();
  assert.equal(stopped,false);
  f.reconnect();f.firstAck();
  await Promise.all([first,second,stop]);
  assert.deepEqual(f.ops,[['start','A',1]]);
  assert.equal(c.getPlayingNodeId(),null);
});
test('undetermined STOP blocks dependent operations, without repeated commands',async()=>{
  const f=fixture({failStop:true}),c=f.controller;
  const first=c.audition(slot(1));await flush();f.firstAck();await first;
  await assert.rejects(c.stopPreview(),/Stop not acknowledged/);
  await c.audition(slot(2));
  await assert.rejects(c.stopPreview(),/Stop not acknowledged/);
  assert.deepEqual(f.ops,[['start','A',1],['stop','A',1]]);
  f.reconnect();await c.audition(slot(3));
  assert.deepEqual(f.ops.at(-1),['start','B',3]);
});
const unsent=()=>Object.assign(new Error('preflight denied'),{code:'EP_PLAYBACK_NOT_DISPATCHED'});
test('unsent start does not block an independent action',async()=>{
  let starts=0;
  const c=createSampleReadController({isConnected:()=>true,getMemory:()=>null,
    startPlayback:async()=>{if(++starts===1)throw unsent();},stopPlayback:async()=>{},
    setTimeoutFn:()=>1,clearTimeoutFn:()=>{}});
  await c.audition(slot(1));await c.stopPreview();await c.audition(slot(2));
  assert.equal(c.getPlayingNodeId(),2);assert.equal(starts,2);
});
test('unsent stop aborts its dependent action but leaves acknowledged preview and original expiry intact',async()=>{
  let expiry,armed=0,cleared=0,deleted=false,stops=0;
  const c=createSampleReadController({isConnected:()=>true,getMemory:()=>null,startPlayback:async()=>{},
    stopPlayback:async()=>{++stops;throw unsent();},
    setTimeoutFn:(cb,ms)=>{assert.equal(ms,1050);++armed;expiry=cb;return 1;},clearTimeoutFn:()=>{++cleared;}});
  await c.audition(slot(1));
  await assert.rejects(c.stopPreview().then(()=>{deleted=true;}),{code:'EP_PLAYBACK_NOT_DISPATCHED'});
  assert.equal(deleted,false);assert.equal(c.getPlayingNodeId(),1);
  assert.equal(armed,1);assert.equal(cleared,0);expiry();
  assert.equal(c.getPlayingNodeId(),null);await c.stopPreview();assert.equal(stops,1);
});
