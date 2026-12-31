import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {hashDeviceIdentity} from '../js/ep133/projectRecovery.js';
import {createRecoveryIdentityProof,readLiveRecoveryIdentityProof,classifyRecoveryDevice,RECOVERY_IDENTITY_PROOF_VERSION} from '../js/ep133/recoveryIdentityProof.js';

const info=(serial='UNIT-EXACT-001',sku='TE032AS006',firmware='2.5.1')=>({sku,metadata:{base_sku:sku,os_version:firmware,serial}});
const greet=device=>Object.entries(device.metadata).map(([key,value])=>`${key}:${value};`).join('');
const issue=async(device,options={})=>{
  const proof=await createRecoveryIdentityProof(device,{greetText:greet(device),assertOrigin:()=>{},...options});
  return {...device,recoveryIdentityProof:proof};
};
const persisted=device=>({sku:device.sku,firmware:device.metadata.os_version,identityProof:structuredClone(device.recoveryIdentityProof)});
const hex=value=>createHash('sha256').update(JSON.stringify(value),'utf8').digest('hex');

test('forward identity proof uses two exact domain-separated SHA-256 tuples and no raw serial',async()=>{
  const current=await issue(info());const proof=readLiveRecoveryIdentityProof(current);
  assert.equal(proof.version,RECOVERY_IDENTITY_PROOF_VERSION);
  assert.equal(proof.unitDigest,hex(['K.O. TOOL EP recovery unit',1,current.metadata.serial]));
  assert.equal(proof.bindingDigest,hex(['K.O. TOOL EP recovery binding',1,current.sku,current.metadata.os_version,current.metadata.serial]));
  assert.notEqual(proof.unitDigest,proof.bindingDigest);
  assert.deepEqual(Object.keys(proof).sort(),['bindingDigest','firmware','sku','unitDigest','version']);
  assert.equal(JSON.stringify(proof).includes(current.metadata.serial),false);
  assert.equal(Object.isFrozen(proof),true);
  assert.equal(classifyRecoveryDevice(persisted(current),current),'matched');
  const same=await issue(info());assert.equal(classifyRecoveryDevice(persisted(current),same),'matched');
});

test('same physical serial with another firmware or SKU remains distinguishable from a foreign unit',async()=>{
  const a=await issue(info()),newFirmware=await issue(info('UNIT-EXACT-001','TE032AS006','2.6.1')),
    newSku=await issue(info('UNIT-EXACT-001','TE032AS001','2.5.1'));
  for(const other of [newFirmware,newSku]){
    assert.equal(a.recoveryIdentityProof.unitDigest,other.recoveryIdentityProof.unitDigest);
    assert.notEqual(a.recoveryIdentityProof.bindingDigest,other.recoveryIdentityProof.bindingDigest);
    assert.equal(classifyRecoveryDevice(persisted(a),other),'same-unit-mismatch');
  }
  const b=await issue(info('UNIT-EXACT-002'));assert.equal(classifyRecoveryDevice(persisted(a),b),'foreign-unit');
  const short=await issue(info('MEDIEVAL-FIXTURE','TE032AS005','1.5')),long=await issue(info('MEDIEVAL-FIXTURE','TE032AS005','1.5.0'));
  assert.equal(classifyRecoveryDevice(persisted(short),long),'same-unit-mismatch','firmware spelling is preserved, not normalized');
});

test('legacy FNV collision no longer establishes durable proof of unit equality',async()=>{
  const a=await issue(info('COLLISION-GVFSTXICO5XN')),b=await issue(info('COLLISION-ESOIAIZ7L8PK'));
  assert.equal(hashDeviceIdentity(a),hashDeviceIdentity(b));
  assert.notEqual(a.recoveryIdentityProof.unitDigest,b.recoveryIdentityProof.unitDigest);
  assert.notEqual(a.recoveryIdentityProof.bindingDigest,b.recoveryIdentityProof.bindingDigest);
  assert.equal(classifyRecoveryDevice(persisted(a),b),'foreign-unit');
  assert.equal(classifyRecoveryDevice({sku:a.sku,firmware:'2.5.1',identityHash:hashDeviceIdentity(a)},b),'legacy-unproven');
});

test('missing, conflicting, duplicate or untrusted GREET identity cannot issue a proof',async()=>{
  const valid=info();
  const cases=[
    [info(''),greet(info(''))],
    [{...valid,metadata:{...valid.metadata,serialNumber:'OTHER'}},greet({...valid,metadata:{...valid.metadata,serialNumber:'OTHER'}})],
    [{...valid,metadata:{...valid.metadata,serialNumber:''}},greet({...valid,metadata:{...valid.metadata,serialNumber:''}})],
    [valid,greet(valid)+'serial:OTHER;'],
    [valid,greet(valid)+'os_version:2.6.1;'],
    [valid,greet(valid)+'base_sku:TE032AS001;'],
    [valid,greet(info('OTHER'))],
    [valid,''],
    [info(' UNIT-EXACT-001'),greet(info(' UNIT-EXACT-001'))],
    [info('UNIT-EXACT-001','TE032AS006',''),greet(info('UNIT-EXACT-001','TE032AS006',''))]
  ];
  for(const [device,greetText] of cases)
    await assert.rejects(createRecoveryIdentityProof(device,{greetText,assertOrigin:()=>{}}),/identity|GREET|serial|firmware/i);
  const consistent={...valid,metadata:{...valid.metadata,serialNumber:valid.metadata.serial}};
  const proof=await issue(consistent);assert.ok(readLiveRecoveryIdentityProof(proof));
});

test('missing or malformed authenticated WebCrypto digest cannot issue fallback identity',async()=>{
  const valid=info();
  await assert.rejects(issue(valid,{cryptoRef:null}),/SHA-256|secure/i);
  await assert.rejects(issue(valid,{cryptoRef:{subtle:{digest:async()=>new ArrayBuffer(16)}}}),/SHA-256|secure/i);
  await assert.rejects(issue(valid,{cryptoRef:{subtle:{digest:async()=>{throw Error('unavailable');}}}}),/SHA-256|secure/i);
});

for(const changed of ['epoch','owner','lease'])for(const boundary of ['unit','binding'])test('late '+boundary+' digest cannot issue identity after '+changed+' authority changes',async()=>{
  let release,entered,authority=1,calls=0;
  const started=new Promise(resolve=>entered=resolve);
  const fakeCrypto={subtle:{async digest(...args){
    calls++;
    if(calls===(boundary==='unit'?1:2)){
      entered();await new Promise(resolve=>release=resolve);
    }
    return globalThis.crypto.subtle.digest(...args);
  }}};
  const pending=issue(info(),{cryptoRef:fakeCrypto,assertOrigin:()=>{if(authority!==1)throw Error('Recovery identity '+changed+' changed');}});
  pending.catch(()=>{});await started;authority++;release();
  await assert.rejects(pending,/changed/i);
  assert.equal(calls,boundary==='unit'?1:2);
});

test('a persisted clone or substituted tuple cannot become a live issued proof',async()=>{
  const a=await issue(info()),b=info('UNIT-EXACT-002');
  assert.equal(readLiveRecoveryIdentityProof({...b,recoveryIdentityProof:a.recoveryIdentityProof}),null);
  assert.equal(readLiveRecoveryIdentityProof({...a,recoveryIdentityProof:structuredClone(a.recoveryIdentityProof)}),null);
  assert.equal(classifyRecoveryDevice(persisted(a),{...b,recoveryIdentityProof:a.recoveryIdentityProof}),'current-unproven');
  const record=persisted(a);record.identityProof.version='future';
  assert.equal(classifyRecoveryDevice(record,a),'invalid-proof');
  const malformed=persisted(a);malformed.identityProof.serial='not allowed';
  assert.equal(classifyRecoveryDevice(malformed,a),'invalid-proof');
});
