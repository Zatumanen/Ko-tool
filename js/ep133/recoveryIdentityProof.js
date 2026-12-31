// Forward-only recovery permission binding. A digest is collision-resistant
// evidence of the exact GREET-reported tuple, not device attestation. Never
// use the historical 32-bit identity hash as recovery authority.
export const RECOVERY_IDENTITY_PROOF_VERSION='ko-ep-recovery-sha256-v1';
const HEX=/^[0-9a-f]{64}$/;
const SKU=/^TE\d{3}AS\d{3}$/;
const FIRMWARE=/^\d+(?:\.\d+)*$/;
const ID_FIELDS=['serial','serialNumber','os_version','base_sku'];
const PROOF_FIELDS=['version','sku','firmware','unitDigest','bindingDigest'];
const issuedProofs=new WeakMap(); // Private raw tuples; never persisted, returned or logged.
const owns=(value,key)=>Object.prototype.hasOwnProperty.call(value,key);
const identityError=()=>new Error('Verified EP recovery identity is unavailable or ambiguous. Keep recovery journals; write authority is unavailable.');
const proofError=()=>new Error('Secure SHA-256 is unavailable for EP recovery identity. Write authority is unavailable.');

function readTuple(deviceInfo,greetText){
  const metadata=deviceInfo?.metadata;
  if(!metadata||typeof metadata!=='object'||Array.isArray(metadata))throw identityError();
  const sku=deviceInfo?.sku,firmware=metadata.os_version;
  if(typeof sku!=='string'||!SKU.test(sku)||typeof firmware!=='string'||firmware.length>64||!FIRMWARE.test(firmware))throw identityError();
  const serials=['serial','serialNumber'].filter(key=>owns(metadata,key)).map(key=>metadata[key]);
  if(!serials.length||serials.some(value=>typeof value!=='string'||!value||value.length>128||
    value!==value.trim()||/[\x00-\x1f\x7f;]/.test(value))||serials.some(value=>value!==serials[0]))throw identityError();
  if(owns(metadata,'base_sku')&&metadata.base_sku&&String(metadata.base_sku).toUpperCase()!==sku)throw identityError();
  if(greetText!==undefined){
    if(typeof greetText!=='string'||!greetText)throw identityError();
    const fields=new Map();
    for(const entry of greetText.split(';')){
      const split=entry.indexOf(':');if(split<1)continue;
      const key=entry.slice(0,split);if(!ID_FIELDS.includes(key))continue;
      if(fields.has(key))throw identityError();
      fields.set(key,entry.slice(split+1));
    }
    for(const key of ID_FIELDS){
      if(fields.has(key)!==owns(metadata,key)||fields.has(key)&&fields.get(key)!==metadata[key])throw identityError();
    }
  }
  return Object.freeze({serial:serials[0],sku,firmware});
}
const sameTuple=(a,b)=>a.serial===b.serial&&a.sku===b.sku&&a.firmware===b.firmware;
async function digest(tuple,cryptoRef){
  const subtle=cryptoRef?.subtle;
  if(typeof subtle?.digest!=='function')throw proofError();
  let bytes=new TextEncoder().encode(JSON.stringify(tuple));
  try{
    const result=new Uint8Array(await subtle.digest('SHA-256',bytes));
    if(result.byteLength!==32)throw proofError();
    return Array.from(result,n=>n.toString(16).padStart(2,'0')).join('');
  }catch{throw proofError();}
  finally{bytes.fill(0);bytes=null;}
}

// Called only after the actual verified GREET. The asynchronous calculation
// must not survive the caller's connection/ownership/epoch authority change.
export async function createRecoveryIdentityProof(deviceInfo,{greetText,assertOrigin,cryptoRef=globalThis.crypto}={}){
  if(typeof assertOrigin!=='function'||typeof greetText!=='string')throw identityError();
  assertOrigin();
  const tuple=readTuple(deviceInfo,greetText);
  const unitDigest=await digest(['K.O. TOOL EP recovery unit',1,tuple.serial],cryptoRef);
  assertOrigin();
  const bindingDigest=await digest(['K.O. TOOL EP recovery binding',1,tuple.sku,tuple.firmware,tuple.serial],cryptoRef);
  assertOrigin();
  if(!sameTuple(tuple,readTuple(deviceInfo,greetText)))throw identityError();
  const proof=Object.freeze({version:RECOVERY_IDENTITY_PROOF_VERSION,sku:tuple.sku,firmware:tuple.firmware,unitDigest,bindingDigest});
  issuedProofs.set(proof,tuple);
  return proof;
}

const validProof=proof=>!!proof&&typeof proof==='object'&&!Array.isArray(proof)&&
  Object.keys(proof).length===PROOF_FIELDS.length&&PROOF_FIELDS.every(key=>owns(proof,key))&&
  proof.version===RECOVERY_IDENTITY_PROOF_VERSION&&typeof proof.sku==='string'&&SKU.test(proof.sku)&&
  typeof proof.firmware==='string'&&proof.firmware.length<=64&&FIRMWARE.test(proof.firmware)&&
  typeof proof.unitDigest==='string'&&HEX.test(proof.unitDigest)&&
  typeof proof.bindingDigest==='string'&&HEX.test(proof.bindingDigest)&&proof.unitDigest!==proof.bindingDigest;

// A cloned persisted proof is never issued live authority. The caller must
// hold the immutable proof produced for this page's currently reported tuple.
export function readLiveRecoveryIdentityProof(deviceInfo){
  const proof=deviceInfo?.recoveryIdentityProof;
  if(!validProof(proof)||!issuedProofs.has(proof))return null;
  try{return sameTuple(issuedProofs.get(proof),readTuple(deviceInfo))?proof:null;}
  catch{return null;}
}
export function requireLiveRecoveryIdentityProof(deviceInfo){
  const proof=readLiveRecoveryIdentityProof(deviceInfo);
  if(!proof)throw identityError();
  return proof;
}
export function copyRecoveryIdentityProof(deviceInfo){
  const proof=readLiveRecoveryIdentityProof(deviceInfo);
  return proof?Object.freeze({...proof}):null;
}

// A different strong unit proof is proof of non-matching reported serials.
// A changed SKU/OS on the same unit remains a blocker, not a foreign record.
export function classifyRecoveryDevice(recordDevice,currentInfo){
  const stored=recordDevice?.identityProof;
  if(!owns(recordDevice||{},'identityProof'))return 'legacy-unproven';
  if(!validProof(stored)||recordDevice.sku!==stored.sku||recordDevice.firmware!==stored.firmware)return 'invalid-proof';
  const current=readLiveRecoveryIdentityProof(currentInfo);
  if(!current)return 'current-unproven';
  if(stored.unitDigest!==current.unitDigest)
    return stored.bindingDigest===current.bindingDigest?'invalid-proof':'foreign-unit';
  return stored.bindingDigest===current.bindingDigest&&stored.sku===current.sku&&stored.firmware===current.firmware
    ?'matched':'same-unit-mismatch';
}
export function assertRecoveryIdentityMatch(recordDevice,currentInfo,label='Recovery journal'){
  const result=classifyRecoveryDevice(recordDevice,currentInfo);
  if(result==='matched')return requireLiveRecoveryIdentityProof(currentInfo);
  if(result==='legacy-unproven')throw Error(label+' device identity is missing or legacy-only; ownership cannot be proven. Keep the journal and request manual recovery review.');
  if(result==='foreign-unit')throw Error(label+' belongs to a different EP-series device.');
  if(result==='same-unit-mismatch')throw Error(label+' SKU or firmware does not match the connected EP-series device. Keep the journal.');
  if(result==='invalid-proof')throw Error(label+' has an invalid recovery identity proof. Keep the journal and request review.');
  throw identityError();
}
