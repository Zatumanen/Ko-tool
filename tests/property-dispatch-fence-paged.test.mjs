import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {withFileTransportTransaction} from '../js/ep133/fileTransport.js';
import {buildMetadataPagedDataPayload} from '../js/ep133/fileProtocol.js';
import {
  TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_METADATA,
  TE_SYSEX_FILE_METADATA_SET_PAGED,TE_SYSEX_FILE_METADATA_SET_PAGED_TYPE_INIT
} from '../js/ep133/constants.js';

const veto=/Sample in this slot changed before the property write was sent/;

test('guarded paging checks only first INIT and drains a started stream normally',async t=>{
  let current=true,checks=0;
  const midi=createFakeEpMidi({onRequest:({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.of(0,0,0,0,32)};
    if(rawData[0]===TE_SYSEX_FILE_METADATA&&rawData[1]===TE_SYSEX_FILE_METADATA_SET_PAGED&&
      rawData[2]===TE_SYSEX_FILE_METADATA_SET_PAGED_TYPE_INIT)current=false;
    return{};
  }});
  midi.install();
  const {device,filesystem}=await importFilesystemPair();
  t.after(()=>{device.disconnectEp133();midi.restore();});
  filesystem.resetFileSystemState();
  await device.connectEp133();
  const metadata={name:'a'.repeat(80)};
  const operation=()=>withFileTransportTransaction('property paged fixture',ops=>
    ops.setFileMetadata(7,metadata,{canDispatchObservedProperty:()=>{checks++;return current;}}));
  await operation();
  const writes=()=>midi.requests.filter(r=>r.command===TE_SYSEX_FILE&&r.rawData[0]===TE_SYSEX_FILE_METADATA);
  const started=writes();
  assert.ok(started.length>=3);
  assert.equal(started[0].rawData[2],TE_SYSEX_FILE_METADATA_SET_PAGED_TYPE_INIT);
  await assert.rejects(operation(),veto);
  assert.equal(checks,2);
  assert.equal(writes().length,started.length);
  await assert.rejects(device.requestObservedPropertyMetadata(buildMetadataPagedDataPayload(0,Uint8Array.of(1)),2000,()=>true),
    /requires a first metadata SET request/);
  assert.equal(writes().length,started.length);
});
