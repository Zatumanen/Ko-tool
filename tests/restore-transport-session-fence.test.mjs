import test from 'node:test';
import assert from 'node:assert/strict';
import {createFakeEpMidi,importFilesystemPair} from './helpers/fake-ep-midi.mjs';
import {withFileTransportTransaction} from '../js/ep133/fileTransport.js?v=20261001-1';
import {BACKUP_SAMPLE_RESTORE_LABEL} from '../js/ep133/sampleTransactionContract.js?v=20261008-1';
import {dispatchDeviceRuntimeEvent} from '../js/ep133/deviceRuntime.js';
import {TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_PUT,TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_GET,TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE_LIST} from '../js/ep133/constants.js';

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};

test('restore FILE operations keep the authority granted to the admitted lease',async t=>{
  const entered=deferred(),release=deferred();
  let boundary='queue',putPages=0,metaPages=0,changed=false,device,filesystem;
  const change=()=>{
    if(changed)return;changed=true;
    dispatchDeviceRuntimeEvent({type:'OWNERSHIP_LOST'});
    dispatchDeviceRuntimeEvent({type:'OWNERSHIP_ACQUIRED'});
  };
  const midi=createFakeEpMidi({onRequest:async({rawData})=>{
    if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.of(0,0,0,0,64)};
    if(rawData[0]===TE_SYSEX_FILE_INFO){entered.resolve();await release.promise;}
    if(rawData[0]===TE_SYSEX_FILE_PUT){
      putPages++;
      if((putPages===1&&boundary==='INIT reply')||(putPages===2&&boundary==='DATA reply'))change();
      if(putPages===2&&boundary==='new epoch'){
        // Native response will not complete the old page after its transport session is replaced.
        device.disconnectEp133();
        return{drop:true};
      }
      return{payload:Uint8Array.of(0,8)};
    }
    if(rawData[0]===TE_SYSEX_FILE_METADATA){
      metaPages++;
      if((metaPages===1&&boundary==='paged metadata INIT')||(metaPages===2&&boundary==='paged metadata DATA'))change();
    }
    return{};
  }});
  midi.install();
  ({device,filesystem}=await importFilesystemPair());
  t.after(()=>{device.disconnectEp133();midi.restore();});
  filesystem.resetFileSystemState();
  await device.connectEp133();
  await t.test('exact Restore label cannot turn a read lease into mutation authority',async()=>{
    await assert.rejects(async()=>withFileTransportTransaction(BACKUP_SAMPLE_RESTORE_LABEL,ops=>
      ops.putFile({data:Uint8Array.of(1,2),filename:'restore',parentId:1000,destinationId:8})),/strict|mutation/i);
    assert.equal(putPages,0);
  });
  await t.test('scoped native upload guard cannot dispatch a different raw command',async()=>{
    let checks=0;
    for(const payload of [Uint8Array.of(TE_SYSEX_FILE_DELETE,0,8),Uint8Array.of(TE_SYSEX_FILE_METADATA,TE_SYSEX_FILE_METADATA_GET,0,8),Uint8Array.of(TE_SYSEX_FILE_LIST,0,0)]){
      // These subcommands aren't INIT, PUT, or metadata SET; no native callback should run.
      await assert.rejects(device.requestSessionBoundRestoreFile(payload,2000,()=>{checks++;}),/upload frame/);
    }
    assert.equal(checks,0);
  });
  await t.test('queued PUT cannot send after ownership loss and reacquisition',async()=>{
    let blocker;
    const restoration=withFileTransportTransaction(BACKUP_SAMPLE_RESTORE_LABEL,async ops=>{
      await ops.initFileSystem();
      blocker=device.requestRead(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_INFO,0,8));
      return ops.putFile({data:Uint8Array.of(1,2),filename:'restore',parentId:1000,destinationId:8});
    },{strict:true});
    await entered.promise;
    change();
    release.resolve();
    await blocker;
    await assert.rejects(restoration,/session|authority|ownership|lease/i);
    assert.equal(putPages,0);
  });
  for(const nextBoundary of ['INIT reply','DATA reply','before metadata','paged metadata INIT','paged metadata DATA','unchanged lease']){
    await t.test(nextBoundary,async()=>{
      boundary=nextBoundary;putPages=0;metaPages=0;changed=false;
      const operation=withFileTransportTransaction(BACKUP_SAMPLE_RESTORE_LABEL,async ops=>{
        const id=await ops.putFile({data:new Uint8Array(144),filename:'restore',parentId:1000,destinationId:8});
        if(boundary==='before metadata')change();
        await ops.setFileMetadata(id,{name:'s'.repeat(120)});
      },{strict:true});
      if(boundary==='unchanged lease'){
        await operation;
        assert.equal(putPages,6);
        assert.ok(metaPages>2);
      }else{
        await assert.rejects(operation,/session|authority|ownership|lease/i);
        const putExpected=boundary==='INIT reply'?1:boundary==='DATA reply'?2:6;
        const metaExpected=boundary==='paged metadata INIT'?1:boundary==='paged metadata DATA'?2:0;
        assert.equal(putPages,putExpected,'no further PUT DATA or EOF after stale authority');
        assert.equal(metaPages,metaExpected,'no metadata dispatch after stale authority');
        assert.equal(device.isDeviceUnsafe(),false,'stale lease must not lock a newly acquired session');
      }
    });
  }
  await t.test('disconnected PUT DATA cannot mark the replacement session unsafe',async()=>{
    boundary='new epoch';putPages=0;metaPages=0;changed=false;
    const operation=withFileTransportTransaction(BACKUP_SAMPLE_RESTORE_LABEL,ops=>
      ops.putFile({data:new Uint8Array(144),filename:'restore',parentId:1000,destinationId:8}),{strict:true});
    await assert.rejects(operation,/disconnect|session|authority/i);
    assert.equal(putPages,2,'no later page or EOF');
    assert.equal(metaPages,0);
    assert.equal(device.isDeviceUnsafe(),false);
    await device.connectEp133();
    assert.equal(device.isDeviceUnsafe(),false);
    assert.equal(putPages,2);
  });
});
