import test from 'node:test';
import assert from 'node:assert/strict';
import{createEmulation,modulatedPreset,previewCoverage}from '../js/fxMic/emulation.js';
test('handle/shake/LFO affect only assigned rows and clamp preview ranges',()=>{
 const p={list:[{effect:'LOWPASS',cutoff:.2},{effect:'SAMPLE',speed:1}],handle:{row:0,param:'cutoff',depth:.5},shake:{row:1,param:'speed',depth:2},lfo:{row:0,param:'cutoff',depth:.1,shape:'sine',speed:1}};
 const result=modulatedPreset(p,{handle:1,shake:.5,time:.25});assert.ok(Math.abs(result.list[0].cutoff-.8)<1e-9);assert.equal(result.list[1].speed,2);assert.equal(p.list[0].cutoff,.2);
 assert.equal(modulatedPreset(p,{handle:20}).list[0].cutoff,1);
});
test('handle can modulate LFO speed; coverage declares missing simulation explicitly',()=>{
 const p={list:[{effect:'LOWPASS',cutoff:.5}],handle:{target:'lfo',param:'speed',depth:1},lfo:{row:0,param:'cutoff',depth:.1,speed:1,shape:'sine'}};
 assert.ok(Math.abs(modulatedPreset(p,{handle:1,time:.125}).list[0].cutoff-.6)<1e-9);
 assert.equal(previewCoverage({list:[{effect:'DIST',BUS:1}]}).playable,false);
 assert.ok(previewCoverage({list:[{effect:'SSB'}]}).notes.some(s=>s.includes('not simulated')));
});

function microphoneFixture({getPermission}={}){
 const calls={resume:0,close:0,permission:0,trackStop:0,source:0};
 let finishResume;
 const track={stop(){calls.trackStop++;}};
 const captured={getTracks:()=>[track]};
 const node=()=>({connect(){},gain:{value:0},frequency:{setTargetAtTime(){}}});
 class AudioContextFixture{
  currentTime=0;sampleRate=48000;destination={};
  resume(){calls.resume++;return new Promise(resolve=>{finishResume=resolve;});}
  close(){calls.close++;return Promise.resolve();}
  createMediaStreamSource(stream){assert.equal(stream,captured);calls.source++;return node();}
  createBiquadFilter(){return node();}
  createGain(){return node();}
 }
 const emulation=createEmulation({AudioContextClass:AudioContextFixture,getUserMedia:constraints=>{
  calls.permission++;
  assert.deepEqual(constraints,{audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false},video:false});
  return getPermission?getPermission(captured):Promise.resolve(captured);
 }});
 return{emulation,calls,finishResume:()=>finishResume(),preset:{list:[{effect:'LOWPASS',cutoff:.4}]}};
}

test('stopping an FX-MIC preview during AudioContext resume prevents a subsequent microphone request',async t=>{
 const h=microphoneFixture();t.after(()=>h.emulation.stop());
 const start=h.emulation.monitorMicrophone(h.preset);
 assert.equal(h.calls.resume,1);assert.equal(h.calls.permission,0);
 h.emulation.stop();h.finishResume();
 assert.equal(await start,false);
 assert.deepEqual(h.calls,{resume:1,close:1,permission:0,trackStop:0,source:0});
 assert.equal(h.emulation.active,false);
});

test('stopping an already-requested microphone preview releases late granted tracks without creating a source',async t=>{
 let grant;
 const h=microphoneFixture({getPermission:captured=>new Promise(resolve=>{grant=()=>resolve(captured);})});
 t.after(()=>h.emulation.stop());
 const start=h.emulation.monitorMicrophone(h.preset);h.finishResume();
 await Promise.resolve();assert.equal(h.calls.permission,1);
 h.emulation.stop();grant();assert.equal(await start,false);
 assert.deepEqual(h.calls,{resume:1,close:1,permission:1,trackStop:1,source:0});
 assert.equal(h.emulation.active,false);
});

test('an explicitly started current microphone preview keeps its normal start and stop lifecycle',async t=>{
 const h=microphoneFixture();t.after(()=>h.emulation.stop());
 const start=h.emulation.monitorMicrophone(h.preset);h.finishResume();
 assert.equal(await start,true);assert.equal(h.emulation.active,true);
 assert.deepEqual(h.calls,{resume:1,close:0,permission:1,trackStop:0,source:1});
 h.emulation.stop();h.emulation.stop();assert.equal(h.emulation.active,false);
 assert.deepEqual(h.calls,{resume:1,close:1,permission:1,trackStop:1,source:1});
});

test('a current FX-MIC microphone permission error is still surfaced and closes its context',async t=>{
 const h=microphoneFixture({getPermission:()=>Promise.reject(Error('permission denied'))});
 t.after(()=>h.emulation.stop());
 const start=h.emulation.monitorMicrophone(h.preset);h.finishResume();
 await assert.rejects(start,/permission denied/);
 assert.equal(h.emulation.active,false);
 assert.deepEqual(h.calls,{resume:1,close:1,permission:1,trackStop:0,source:0});
});
