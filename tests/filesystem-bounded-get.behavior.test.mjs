import test from 'node:test';
import assert from 'node:assert/strict';
import{createSampleWaveformController}from '../js/ep133/ui/sampleWaveformController.js';
import{createFakeEpMidi,importFilesystemPair}from './helpers/fake-ep-midi.mjs';
import{
  TE_SYSEX_FILE,
  TE_SYSEX_FILE_INIT,
  TE_SYSEX_FILE_GET,
  TE_SYSEX_FILE_GET_TYPE_INIT,
  TE_SYSEX_FILE_GET_TYPE_DATA,
  TE_SYSEX_FILE_CAPABILITY_READ
}from '../js/ep133/constants.js';

const u16=(data,offset)=>(data[offset]<<8)|data[offset+1];
const initResponse=chunkSize=>{
  const data=new Uint8Array(5);
  new DataView(data.buffer).setUint32(1,chunkSize);
  return data;
};

test('bounded GET drains oversize read and leaves next read intact',async()=>{
  const fileData=Uint8Array.from([10,20,30,40]);
  const pages=[];
  let fileRequests=0,malformed=false;
  const fake=createFakeEpMidi({
    onRequest:request=>{
      if(request.command!==TE_SYSEX_FILE)return{};
      fileRequests+=1;
      const raw=request.rawData;
      const subcommand=raw[0];

      if(subcommand===TE_SYSEX_FILE_INIT){
        return{payload:initResponse(48)};
      }

      if(subcommand===TE_SYSEX_FILE_GET&&raw[1]===TE_SYSEX_FILE_GET_TYPE_INIT){
        const nodeId=u16(raw,2);
        const name=new TextEncoder().encode('bounded-read');
        const payload=new Uint8Array(8+name.length);
        const view=new DataView(payload.buffer);
        view.setUint16(0,nodeId);
        payload[2]=TE_SYSEX_FILE_CAPABILITY_READ;
        view.setUint32(3,fileData.length);
        payload.set(name,7);
        payload[7+name.length]=0;
        return{payload};
      }

      if(subcommand===TE_SYSEX_FILE_GET&&raw[1]===TE_SYSEX_FILE_GET_TYPE_DATA){
        const page=u16(raw,2);
        pages.push(page);
        if(malformed&&page===1)return{payload:Uint8Array.of(0,page)};
        const payload=new Uint8Array(4);
        payload.set(fileData.subarray(page*2,page*2+2),2);
        new DataView(payload.buffer).setUint16(0,page);
        return{payload};
      }

      return{};
    }
  });

  fake.install();
  const{device,filesystem}=await importFilesystemPair();
  filesystem.resetFileSystemState();
  await device.connectEp133();

  try{
    const countBefore=fileRequests;
    for(const limit of [-1,1.5,Infinity,NaN,'4',Number.MAX_SAFE_INTEGER+1]){
      await assert.rejects(filesystem.getFile(7,null,{maxRetainedBytes:limit}),/Invalid FILE_GET retention limit/);
    }
    assert.equal(fileRequests,countBefore);
    await assert.rejects(filesystem.getFile(7,null,{maxRetainedBytes:3}),/retention limit/i);
    assert.deepEqual(pages,[0,1]);
    assert.equal(device.isDeviceUnsafe(),false);
    assert.deepEqual((await filesystem.getFile(7)).data,fileData);
    const exact=await filesystem.getFile(7,null,{maxRetainedBytes:fileData.length});
    assert.deepEqual(exact,{name:'bounded-read',size:fileData.length,data:fileData});

    const errors=[];
    const waveform=createSampleWaveformController({
      withFileTransaction:filesystem.withFileTransaction,maxRetainedBytes:3,
      pcmToBuffer:()=>assert.fail('Oversize data must not be decoded'),
      openEditor:()=>assert.fail('Oversize data must not open the editor'),
      reportError:(label,error)=>errors.push([label,error.cause?.code??error.code])
    });
    const previousPages=pages.length;
    assert.equal(await waveform.open({id:7,file:{name:'test'},meta:{channels:1,samplerate:46875}}),null);
    assert.deepEqual(errors,[['SAMPLE TOO LARGE FOR WAVEFORM.','FILE_GET_RETENTION_LIMIT']]);
    assert.deepEqual(pages.slice(previousPages),[0,1]);
    assert.equal(device.isDeviceUnsafe(),false);
    assert.deepEqual((await filesystem.getFile(7)).data,fileData);

    malformed=true;
    await assert.rejects(filesystem.getFile(7,null,{maxRetainedBytes:3}),/Empty FILE_GET response for page 1/);
    assert.equal(device.isDeviceUnsafe(),true);
    await assert.rejects(filesystem.getFile(7),/FILE safety lock is active/);
  }finally{device.disconnectEp133();fake.restore();}
});
