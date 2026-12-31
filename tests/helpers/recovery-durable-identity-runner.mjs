// Each run owns a fresh synthetic page's single deviceRuntime instance.
import assert from 'node:assert/strict';
import {createFakeEpMidi} from './fake-ep-midi.mjs';
import {proofDevice} from './recovery-proof.mjs';
import {createMemorySampleRecoveryStore,createSampleRecoveryTransaction} from '../../js/ep133/sampleRecovery.js';
import {createSampleTransactionRuntime} from '../../js/ep133/sampleTransactionRuntime.js';
import {syncDeviceRuntimeRecovery,publishSampleRecoveryEvent,setDeviceRecoveryRescanHandler} from '../../js/ep133/deviceRecoveryRuntimeBridge.js';
import {hashDeviceIdentity} from '../../js/ep133/projectRecovery.js';
import {deviceRuntime} from '../../js/ep133/deviceRuntime.js';
import {TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_LIST,TE_SYSEX_FILE_INFO,TE_SYSEX_FILE_DELETE,TE_SYSEX_FILE} from '../../js/ep133/constants.js';
import * as device from '../../js/ep133/device.js?v=20261001-1';
import {withSampleRecoveryRead} from '../../js/ep133/fileTransport.js?v=20261001-1';

const mode=process.argv[2];
const legacyMode=['collision','missing','ambiguous','distinct'].includes(mode);
const noProofMode=['missing-proof','ambiguous-proof','unavailable-proof','malformed-utf8-a','malformed-utf8-b'].includes(mode);
const staleMode=['digest-epoch','digest-owner'].includes(mode);
const sku='TE032AS006',os_version='2.5.1';
const oldSerial=mode==='collision'||mode==='strong-foreign-collision'?'COLLISION-GVFSTXICO5XN':mode==='missing'?'':'LEGACY-UNIT-A';
const serial=mode==='collision'||mode==='strong-foreign-collision'?'COLLISION-ESOIAIZ7L8PK':mode==='missing'||mode==='missing-proof'?'':mode==='ambiguous'||mode==='ambiguous-proof'?'DISTINCT-UNIT-B;serialNumber:LEGACY-UNIT-A':mode==='unicode-strong'?'UNIT-Ж-é':'DISTINCT-UNIT-B';
const legacyInfo={sku,metadata:{serial:oldSerial,os_version}};
const rootPage=Uint8Array.of(0,0,3,232,6,0,0,0,0,...new TextEncoder().encode('sounds'),0);
let holdInfo=null;
const malformed=mode==='malformed-utf8-a'?[0xc0,0xaf]:mode==='malformed-utf8-b'?[0xc1,0xae]:null;
const greetRawBytes=malformed?Uint8Array.of(...new TextEncoder().encode(`base_sku:${sku};os_version:${os_version};serial:`),...malformed,59):null;
const midi=createFakeEpMidi({sku,serial,greetRawBytes,onRequest:async({rawData})=>{
  if(rawData[0]===TE_SYSEX_FILE_INFO&&holdInfo){holdInfo.entered();await holdInfo.wait;return{};}
  if(rawData[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.of(0,0,0,2,0)};
  if(rawData[0]===TE_SYSEX_FILE_LIST){const page=(rawData[1]<<8)|rawData[2],parent=(rawData[3]<<8)|rawData[4];return{payload:page===0&&parent===0?rootPage:Uint8Array.of(page>>8,page&255)};}
  return{}; // Passive fake records attempted frames only; it has no writable filesystem.
}});midi.install();
const store=createMemorySampleRecoveryStore();
const scan=()=>syncDeviceRuntimeRecovery({runtime:deviceRuntime,deviceInfo:device.getConnectedDeviceInfo(),listSampleTransactions:()=>store.listTransactions(),listProjectCheckpoints:async()=>[]});
let rescan;
setDeviceRecoveryRescanHandler(()=>{rescan=scan();return rescan});
const sampleRuntime=createSampleTransactionRuntime({getConnectedDeviceInfo:device.getConnectedDeviceInfo,recoveryStore:store,onRecoveryEvent:publishSampleRecoveryEvent});
async function pendingRecord(info){
  const tx=createSampleRecoveryTransaction({device:info,operation:'delete',slots:[7]});
  await store.saveTransaction(tx);
  return store.updateTransaction(tx.id,{status:'requires-recovery',transactionStatus:'requires-recovery',recoveryDetail:{requiresRecovery:true},journal:[{phase:'MUTATE',status:'started',detail:{action:'delete',slotId:7}}]});
}
const cryptoDescriptor=Object.getOwnPropertyDescriptor(globalThis,'crypto');
const nativeCrypto=globalThis.crypto;
try{
  assert.equal(deviceRuntime.getSnapshot().connection.status,'disconnected');
  assert.equal(deviceRuntime.getSnapshot().recovery.transaction,null);
  let legacy=null;
  if(legacyMode||mode==='legacy-resolved'){
    legacy=await pendingRecord(legacyInfo);
    if(mode==='legacy-resolved')legacy=await store.updateTransaction(legacy.id,{status:'succeeded',transactionStatus:'succeeded'});
  }
  if(mode==='strong-foreign-collision')legacy=await pendingRecord(await proofDevice(legacyInfo));
  if(mode==='strong-firmware-drift')legacy=await pendingRecord(await proofDevice({sku,metadata:{serial,os_version:'2.0.5'}}));
  if(mode==='unavailable-proof')Object.defineProperty(globalThis,'crypto',{configurable:true,value:{subtle:null}});
  deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});
  if(staleMode){
    let entered,release;
    const started=new Promise(resolve=>entered=resolve);
    Object.defineProperty(globalThis,'crypto',{configurable:true,value:{subtle:{async digest(...args){
      entered();await new Promise(resolve=>release=resolve);return nativeCrypto.subtle.digest(...args);
    }}}});
    const connecting=device.connectEp133();connecting.catch(()=>{});
    await started;
    await assert.rejects(device.requestFile(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_DELETE,0,7)),/not connected/);
    if(mode==='digest-epoch')device.disconnectEp133();
    else{deviceRuntime.dispatch({type:'OWNERSHIP_LOST'});deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});}
    release();
    await assert.rejects(connecting,/connection or ownership changed/);
    assert.equal(device.isConnected(),false);
    assert.equal(device.getConnectedDeviceInfo(),null);
    assert.deepEqual(midi.requests.map(request=>request.command),[1]);
  }else{
    await device.connectEp133();
    const current=device.getConnectedDeviceInfo();
    if(noProofMode){
      assert.equal(current.recoveryIdentityProof,null);
      await scan();
      assert.equal(deviceRuntime.getSnapshot().connection.device.recoveryProofAvailable,false);
      assert.doesNotThrow(()=>deviceRuntime.assertCanStartFileOperation({mode:'read'}));
      assert.throws(()=>deviceRuntime.assertCanStartFileOperation({mode:'mutation'}),/identity/);
      const before=midi.requests.length;
      await assert.rejects(device.requestFile(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_DELETE,0,7)),/identity/);
      assert.equal(midi.requests.length,before);
      await device.requestRead(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_LIST,0,0,0,0));
      assert.equal(midi.requests.at(-1).rawData[0],TE_SYSEX_FILE_LIST);
    }else if(mode==='strong-foreign-collision'){
      assert.equal(hashDeviceIdentity(legacyInfo),hashDeviceIdentity(current));
      assert.notEqual(legacy.device.identityProof.unitDigest,current.recoveryIdentityProof.unitDigest);
      await scan();
      assert.equal(deviceRuntime.getSnapshot().recovery.transaction,null);
      assert.equal(deviceRuntime.getSnapshot().status,'ready');
      const before=midi.requests.length;
      await assert.rejects(withSampleRecoveryRead(legacy.id,ops=>sampleRuntime.verifyTransaction(legacy.id,ops)),/different EP-series device/);
      assert.equal(midi.requests.length,before);
      assert.deepEqual(await store.getTransaction(legacy.id),legacy);
    }else if(mode==='strong-firmware-drift'){
      assert.equal(legacy.device.identityProof.unitDigest,current.recoveryIdentityProof.unitDigest);
      await assert.rejects(scan(),/firmware differs/);
      assert.equal(deviceRuntime.getSnapshot().recovery.hydrated,false);
      assert.throws(()=>deviceRuntime.assertCanStartFileOperation({mode:'mutation'}));
      assert.deepEqual(await store.getTransaction(legacy.id),legacy);
    }else if(mode==='legacy-resolved'){
      await scan();
      assert.equal(deviceRuntime.getSnapshot().status,'ready');
      assert.doesNotThrow(()=>deviceRuntime.assertCanStartFileOperation({mode:'mutation'}));
      assert.deepEqual(await store.getTransaction(legacy.id),legacy);
    }else if(mode==='native-owner-queue'){
      await scan();
      let entered,release;
      const started=new Promise(resolve=>entered=resolve),wait=new Promise(resolve=>release=resolve);
      holdInfo={entered,wait};
      const read=device.requestRead(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_INFO,0,7));
      await started;
      const waiting=device.requestFile(TE_SYSEX_FILE,Uint8Array.of(TE_SYSEX_FILE_DELETE,0,7));
      waiting.catch(()=>{});
      deviceRuntime.dispatch({type:'OWNERSHIP_LOST'});
      deviceRuntime.dispatch({type:'OWNERSHIP_ACQUIRED'});
      release();await read;
      await assert.rejects(waiting,/authority changed/);
      assert.deepEqual(midi.requests.filter(r=>r.command===TE_SYSEX_FILE).map(r=>r.rawData[0]),[TE_SYSEX_FILE_INFO]);
    }else if(mode==='strong'||mode==='unicode-strong'){
    const proof=current.recoveryIdentityProof;
    assert.ok(proof,'verified GREET must issue a forward-only recovery proof');
    assert.match(proof.unitDigest,/^[0-9a-f]{64}$/);
    assert.match(proof.bindingDigest,/^[0-9a-f]{64}$/);
    const tx=await pendingRecord(current);
    assert.deepEqual(tx.device.identityProof,proof);
    assert.equal(JSON.stringify(tx).includes(serial),false);
    const scanResult=await scan();assert.equal(scanResult.blocker.id,tx.id);
    const before=midi.requests.length;
    const verified=await withSampleRecoveryRead(tx.id,ops=>sampleRuntime.verifyTransaction(tx.id,ops));
    assert.equal(verified.recoveryDetail.verification.classification,'destructive-state-visible');
    assert.equal(verified.status,'requires-recovery');
    assert.equal(deviceRuntime.getSnapshot().status,'recovery-required');
    const ack=await withSampleRecoveryRead(tx.id,ops=>sampleRuntime.acknowledgeTransaction(tx.id,ops));
    await rescan;
    assert.equal(ack.status,'acknowledged');assert.equal(deviceRuntime.getSnapshot().status,'ready');
    assert.ok(midi.requests.length>before);
  }else{
    if(mode==='distinct')assert.notEqual(hashDeviceIdentity(legacyInfo),hashDeviceIdentity(current));
    else assert.equal(hashDeviceIdentity(legacyInfo),hashDeviceIdentity(current));
    const before=midi.requests.length;
    // Not even a matching legacy FNV hash may grant read/ACK for an unresolved record.
    await assert.rejects(scan(),/legacy|identity proof|device binding|ownership|unproven/i);
    assert.equal(deviceRuntime.getSnapshot().recovery.hydrated,false);
    assert.notEqual(deviceRuntime.getSnapshot().status,'ready');
    assert.equal(deviceRuntime.getSnapshot().recovery.transaction?.id===legacy.id,false,'cannot expose an unproven record as current-device authority');
    for(const action of ['verifyTransaction','acknowledgeTransaction']){
      await assert.rejects(withSampleRecoveryRead(legacy.id,ops=>sampleRuntime[action](legacy.id,ops)));
      let reads=0;
      await assert.rejects(()=>sampleRuntime[action](legacy.id,{listDirectory(){reads++;return[];},getFileMetadata(){reads++;return{};}}),/legacy|identity proof|device binding|unproven|authority/i);
      assert.equal(reads,0);
    }
    await assert.rejects(device.requestFile(5,Uint8Array.of(6,0,7)),/identity|blocked|authority/i);
    assert.equal(midi.requests.length,before);
    assert.deepEqual(await store.getTransaction(legacy.id),legacy);
    assert.throws(()=>deviceRuntime.assertCanStartFileOperation({mode:'mutation'}));
    }
  }
}finally{
  if(cryptoDescriptor)Object.defineProperty(globalThis,'crypto',cryptoDescriptor);
  else delete globalThis.crypto;
  setDeviceRecoveryRescanHandler(null);device.disconnectEp133();midi.restore();
}
