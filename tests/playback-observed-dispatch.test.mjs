import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_PLAYBACK,TE_SYSEX_FILE_PLAYBACK_STOP} from '../js/ep133/constants.js';
import {buildFileInfoPayload} from '../js/ep133/fileProtocol.js';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};};
const flush=()=>new Promise(r=>setImmediate(r));
test('the exact native request queue checks START again at send, without changing STOP semantics',async t=>{
 const {device,filesystem}=await importFilesystemPair();const held=deferred(),entered=deferred(),checked=deferred();const sent=[];let allow=true;
 const fake=createFakeEpMidi({sku:'TE032AS001',onRequest:async({command,rawData})=>{
  if(command!==TE_SYSEX_FILE)return{};
  if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.of(0,0,0,0,64)};
  if(rawData[0]===TE_SYSEX_FILE_INFO){entered.resolve();await held.promise;return{};}
  if(rawData[0]===TE_SYSEX_FILE_PLAYBACK){sent.push(rawData[1]);return{};}
  throw Error('unexpected fixture FILE command '+rawData[0]);
 }});fake.install();t.after(()=>{device.disconnectEp133();fake.restore();});await device.connectEp133();await filesystem.initFileSystem();
 const read=device.requestRead(TE_SYSEX_FILE,buildFileInfoPayload(7));await entered.promise;
 const starting=filesystem.startPlayback(7,true,{canDispatchObservedPlayback:()=>{checked.resolve();return allow;}});const settled=starting.then(()=>null,e=>e);
 // The native request must be queued behind the independent raw read.
 await Promise.race([checked.promise,new Promise(r=>setTimeout(r,40))]);await flush();allow=false;held.resolve();await read;
 const error=await settled;assert.equal(error?.code,'EP_PLAYBACK_NOT_DISPATCHED');assert.deepEqual(sent,[]);
 await filesystem.stopPlayback(7);assert.deepEqual(sent,[TE_SYSEX_FILE_PLAYBACK_STOP]);
});

