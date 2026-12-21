import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {buildFileDeletePayload} from '../js/ep133/fileProtocol.js';
import {TE_SYSEX_FILE,TE_SYSEX_FILE_INFO} from '../js/ep133/constants.js';

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const veto=/Copy rollback target changed before DELETE was sent/;
const fileOperations=midi=>midi.requests.filter(r=>r.command===TE_SYSEX_FILE).map(r=>r.rawData[0]);

// The passive MIDI output records frames and supplies ACKs only: it has no
// sample filesystem and cannot delete or change any sample.
test('COPY rollback veto issued while an earlier request waits sends no queued DELETE or TX',async t=>{
  const entered=deferred(),release=deferred();
  const midi=createFakeEpMidi({onRequest:async({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INFO){entered.resolve();await release.promise;}
    return{};
  }});
  midi.install();
  const {device,filesystem}=await importFilesystemPair();
  t.after(()=>{device.disconnectEp133();midi.restore();});
  filesystem.resetFileSystemState();
  await device.connectEp133();
  const blocker=device.requestRead(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_INFO,0,10));
  await entered.promise;
  let stillOwned=true,called=0;
  const activity=[];
  t.after(device.onMidiActivity(event=>activity.push(event.direction)));
  const request=device.requestObservedCopyRollbackDelete??((payload,timeout)=>device.requestFile(TE_SYSEX_FILE,payload,timeout));
  const rollback=request(buildFileDeletePayload(10),2000,()=>{called++;return stillOwned;});
  assert.equal(called,0);
  stillOwned=false;
  release.resolve();
  await blocker;
  const result=await rollback.then(()=>null,error=>error);
  assert.deepEqual(fileOperations(midi),[TE_SYSEX_FILE_INFO]);
  assert.match(result?.message||'',veto);
  assert.equal(called,1);
  assert.equal(activity.filter(direction=>direction==='tx').length,0);
});

