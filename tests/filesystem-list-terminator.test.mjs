import test from 'node:test';
import assert from 'node:assert/strict';
import{createFakeEpMidi,importFilesystemPair}from './helpers/fake-ep-midi.mjs';
import{TE_SYSEX_FILE,TE_SYSEX_FILE_INIT,TE_SYSEX_FILE_LIST}from '../js/ep133/constants.js';
const be16=n=>[n>>8,n&255];
const entry=Uint8Array.from([0,7,1,0,0,0,0,4,120,0]); // file 7, size 4, name x

test('LIST cannot report completeness from truncated or wrong-page terminal replies',async t=>{
  let terminal=Uint8Array.from([0,1]);
  const fake=createFakeEpMidi({sku:'TE032AS001',onRequest:request=>{
    const r=request.rawData;
    if(request.command!==TE_SYSEX_FILE)return{};
    if(r[0]===TE_SYSEX_FILE_INIT)return{payload:Uint8Array.from([0,0,0,2,0])};
    if(r[0]===TE_SYSEX_FILE_LIST){const page=(r[1]<<8)|r[2];return{payload:page===0?Uint8Array.from([...be16(0),...entry]):terminal};}
    return{};
  }});
  fake.install();
  const{device,filesystem}=await importFilesystemPair();
  try{
    await device.connectEp133();
    for(const method of ['listDirectory','listDeviceFiles']){
      await t.test(method+' accepts an exact terminal on the requested page',async()=>{
        terminal=Uint8Array.from([0,1]);
        const result=await filesystem[method]();assert.equal(result.length,1);assert.equal(result[0].nodeId,7);
      });
      for(const [kind,bytes] of [['truncated',[0]],['replayed page',[0,0]],['empty',[]]]){
        await t.test(method+' rejects '+kind+' terminal',async()=>{
          terminal=Uint8Array.from(bytes);await assert.rejects(()=>filesystem[method](),/FILE_LIST.*(page|response)/i);
        });
      }
    }
  }finally{device.disconnectEp133();fake.restore();}
});
