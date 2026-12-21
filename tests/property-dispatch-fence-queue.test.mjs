import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {buildMetadataSetPayload} from '../js/ep133/fileProtocol.js';
import {
  TE_SYSEX_FILE,TE_SYSEX_FILE_INFO
} from '../js/ep133/constants.js';

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const veto=/Sample in this slot changed before the property write was sent/;

test('guarded property SET veto checks only when its queued send is ready',async t=>{
  const entered=deferred(),release=deferred();
  let current=true,checks=0;
  const midi=createFakeEpMidi({onRequest:async({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INFO){entered.resolve();await release.promise;}
    return{};
  }});
  midi.install();
  const {device,filesystem}=await importFilesystemPair();
  t.after(()=>{device.disconnectEp133();midi.restore();});
  filesystem.resetFileSystemState();
  await device.connectEp133();
  const blocker=device.requestRead(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_INFO,0,8));
  await entered.promise;
  const activity=[];
  t.after(device.onMidiActivity(event=>activity.push(event.direction)));
  const payload=buildMetadataSetPayload(7,{'sound.pitch':5});
  // The fallback exercises the old native queue on the RED preimage.
  const request=device.requestObservedPropertyMetadata??((p,timeout)=>device.requestFile(TE_SYSEX_FILE,p,timeout));
  const waiting=request(payload,2000,()=>{checks++;return current;});
  assert.equal(checks,0);
  current=false;
  release.resolve();
  await blocker;
  await assert.rejects(waiting,veto);
  assert.equal(checks,1);
  assert.equal(activity.filter(direction=>direction==='tx').length,0,'guarded veto must not claim TX');
  assert.deepEqual(midi.requests.filter(r=>r.command===TE_SYSEX_FILE).map(r=>r.rawData[0]),[TE_SYSEX_FILE_INFO]);
});

