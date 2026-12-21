import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {buildMetadataSetPayload} from '../js/ep133/fileProtocol.js';
import {withFileTransportTransaction} from '../js/ep133/fileTransport.js';
import {TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_DELETE} from '../js/ep133/constants.js';

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const veto=/Copy rollback target changed before DELETE was sent/;
const fileOperations=midi=>midi.requests.filter(r=>r.command===TE_SYSEX_FILE).map(r=>r.rawData[0]);

// The passive MIDI output records frames and supplies ACKs only: it has no
// sample filesystem and cannot delete or change any sample.
test('COPY rollback checks at first DELETE after delayed FILE_INIT and keeps normal DELETE unchanged',async t=>{
  const entered=deferred(),release=deferred();
  let hold=true,stillOwned=true,called=0;
  const midi=createFakeEpMidi({onRequest:async({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INIT){
      if(hold){hold=false;entered.resolve();await release.promise;}
      return{payload:Uint8Array.of(0,0,0,0,64)};
    }
    return{};
  }});
  midi.install();
  const {device,filesystem}=await importFilesystemPair();
  t.after(()=>{device.disconnectEp133();midi.restore();});
  filesystem.resetFileSystemState();
  await device.connectEp133();
  const rollback=withFileTransportTransaction('COPY rollback dispatch fixture',ops=>
    ops.deleteFile(10,{canDispatchObservedCopyRollback:()=>{called++;return stillOwned;}}));
  await entered.promise;
  assert.equal(called,0);
  stillOwned=false;
  release.resolve();
  const result=await rollback.then(()=>null,error=>error);
  assert.deepEqual(fileOperations(midi),[TE_SYSEX_FILE_INIT]);
  assert.match(result?.message||'',veto);
  assert.equal(called,1);

  await assert.rejects(()=>device.requestObservedCopyRollbackDelete(
    buildMetadataSetPayload(10,{'sound.pitch':0}),2000,()=>true
  ),/requires an exact FILE_DELETE request/);
  await withFileTransportTransaction('ordinary delete fixture',ops=>ops.deleteFile(11));
  await withFileTransportTransaction('current copy rollback fixture',ops=>
    ops.deleteFile(12,{canDispatchObservedCopyRollback:()=>true}));
  assert.deepEqual(midi.requests.filter(r=>r.command===TE_SYSEX_FILE&&r.rawData[0]===TE_SYSEX_FILE_DELETE)
    .map(r=>Array.from(r.rawData)),[[TE_SYSEX_FILE_DELETE,0,11],[TE_SYSEX_FILE_DELETE,0,12]]);
});
