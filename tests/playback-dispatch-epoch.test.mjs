import test from 'node:test';
import assert from 'node:assert/strict';
import{createFakeEpMidi,importFilesystemPair}from './helpers/fake-ep-midi.mjs';
import{TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_PLAYBACK}from '../js/ep133/constants.js';
test('an epoch change during FILE_INIT cannot dispatch playback to the replacement',async t=>{
  const {deviceRuntime}=await import('../js/ep133/deviceRuntime.js');
  const frames=[];
  const fake=createFakeEpMidi({onRequest:({command,rawData})=>{
    if(command!==TE_SYSEX_FILE)return{};
    frames.push(rawData[0]);
    if(rawData[0]===TE_SYSEX_FILE_INIT){
      const {connection}=deviceRuntime.getSnapshot();
      deviceRuntime.dispatch({type:'DEVICE_CONNECTED',connectionEpoch:connection.epoch+1,device:connection.device});
      return{payload:Uint8Array.of(0,0,0,0,48)};
    }
    return{};
  }});
  fake.install();const{device,filesystem}=await importFilesystemPair();
  t.after(()=>{device.disconnectEp133();fake.restore();});filesystem.resetFileSystemState();
  await device.connectEp133();frames.length=0;
  await assert.rejects(filesystem.startPlayback(4),{code:'EP_PLAYBACK_NOT_DISPATCHED'});
  assert.deepEqual(frames,[TE_SYSEX_FILE_INIT]);
});
