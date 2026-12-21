import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {withFileTransportTransaction} from '../js/ep133/fileTransport.js';
import {
  TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_SET
} from '../js/ep133/constants.js';

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const veto=/Sample in this slot changed before the property write was sent/;

// The simulated output only records packet counters and supplies transport ACKs;
// it has no FILE/sample store or state that the writes could alter.
test('guarded property SET veto runs after FILE_INIT and emits no metadata frame',async t=>{
  const entered=deferred(),release=deferred();
  let current=true,checks=0;
  const midi=createFakeEpMidi({onRequest:async({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INIT){
      entered.resolve();
      await release.promise;
      return{payload:Uint8Array.of(0,0,0,0,64)};
    }
    return{};
  }});
  midi.install();
  const {device,filesystem}=await importFilesystemPair();
  t.after(()=>{device.disconnectEp133();midi.restore();});
  filesystem.resetFileSystemState();
  await device.connectEp133();
  const attempt=withFileTransportTransaction('property dispatch fixture',ops=>
    ops.setFileMetadata(7,{'sound.pitch':5},{canDispatchObservedProperty:()=>{checks++;return current;}}));
  await entered.promise;
  current=false;
  release.resolve();
  await assert.rejects(attempt,veto);
  assert.equal(checks,1);
  assert.deepEqual(midi.requests.filter(r=>r.command===TE_SYSEX_FILE).map(r=>r.rawData[0]),[TE_SYSEX_FILE_INIT]);
  await withFileTransportTransaction('normal metadata fixture',ops=>ops.setFileMetadata(8,{'sound.pitch':1}));
  assert.deepEqual(midi.requests.filter(r=>r.rawData[0]===TE_SYSEX_FILE_METADATA).map(r=>r.rawData[1]),[TE_SYSEX_FILE_METADATA_SET]);
});

