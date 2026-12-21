import test from 'node:test';
import assert from 'node:assert/strict';
import{createFakeEpMidi,importFilesystemPair}from './helpers/fake-ep-midi.mjs';
import{TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_PLAYBACK}from '../js/ep133/constants.js';
test('PLAYBACK distinguishes preflight and initialization denial from an attempted playback',async t=>{
  let mode='init-fail';const frames=[];
  const fake=createFakeEpMidi({onRequest:({command,rawData})=>{
    if(command!==TE_SYSEX_FILE)return{};
    frames.push(rawData[0]);
    if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:mode==='init-fail'?new Uint8Array():Uint8Array.of(0,0,0,0,48)};
    return mode==='ack-fail'?{drop:true}:{};
  }});
  fake.install();const{device,filesystem}=await importFilesystemPair();
  t.after(()=>{device.disconnectEp133();fake.restore();});filesystem.resetFileSystemState();
  const unsent=error=>error.code==='EP_PLAYBACK_NOT_DISPATCHED'&&error.cause instanceof Error;
  await assert.rejects(filesystem.startPlayback(1),unsent);assert.deepEqual(frames,[]);
  await device.connectEp133();frames.length=0;
  await assert.rejects(filesystem.stopPlayback(1),unsent);assert.deepEqual(frames,[TE_SYSEX_FILE_INIT]);
  mode='ack-fail';frames.length=0;
  await assert.rejects(filesystem.startPlayback(1),error=>error.code!=='EP_PLAYBACK_NOT_DISPATCHED'&&/timeout/i.test(error.name+' '+error.message));
  assert.deepEqual(frames,[TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_PLAYBACK]);
});
