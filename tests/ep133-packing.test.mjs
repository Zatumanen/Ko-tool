import test from 'node:test';
import assert from 'node:assert/strict';
import{packToBuffer,packedLength,unpackInPlace}from '../js/ep133/packing.js';
import{parseTeSysex}from '../js/ep133/sysex.js';
import{decodeFixtureFrame,loadGoldenFixture}from './helpers/ep-file-golden-fixtures.mjs';

test('Packed7 represents and decodes every byte in each group position',()=>{
  for(let position=0;position<7;position++){
    for(let value=0;value<256;value++){
      const input=new Uint8Array(7);
      input[position]=value;
      const wire=new Uint8Array(8);
      const expected=new Uint8Array(8);
      expected[0]=value<128?0:1<<position;
      expected[position+1]=value%128;
      packToBuffer(input,wire);
      assert.deepEqual(wire,expected,'value '+value+' at '+position);
      assert.deepEqual(unpackInPlace(wire),input);
    }
  }
});

test('Packed7 follows the pinned protocol vectors and group order',()=>{
  const cases=[
    // G02 worked example and G03 FILE METADATA GET wire example.
    [[0x07,0xd0,0x00,0x2c],[0x02,0x07,0x50,0x00,0x2c]],
    [[0x07,0x02,0x03,0xe8,0x00,0x00],[0x08,0x07,0x02,0x03,0x68,0x00,0x00]],
    [[0x80,0,0,0,0,0,0xff,0x81],[0x41,0,0,0,0,0,0,0x7f,0x01,0x01]]
  ];
  for(const [input,expected] of cases){
    const wire=new Uint8Array(packedLength(input.length));
    packToBuffer(Uint8Array.from(input),wire);
    assert.deepEqual([...wire],expected);
    assert.deepEqual([...unpackInPlace(wire)],input);
  }
});

test('Packed7 replaces stale header bits and writes only the packed prefix of a reused view',()=>{
  const storage=new Uint8Array(24).fill(0x65);
  const output=storage.subarray(2,20);
  packToBuffer(new Uint8Array(15).fill(0xff),output);
  const tail=output.slice(packedLength(8));
  packToBuffer(new Uint8Array(8),output);
  assert.deepEqual(output.slice(0,packedLength(8)),new Uint8Array(10));
  assert.deepEqual(output.slice(packedLength(8)),tail);
  assert.deepEqual([...storage.subarray(0,2),...storage.subarray(20)],Array(6).fill(0x65));

  const before=storage.slice();
  packToBuffer(new Uint8Array(),output);
  assert.deepEqual(storage,before);
});

test('Packed7 decodes empty and boundary groups in place with the original buffer and offset',()=>{
  for(const length of [0,1,6,7,8,13,14,15,255,256,257]){
    const input=Uint8Array.from({length},(_,index)=>(91+index*53)%256);
    const size=packedLength(length);
    const storage=new Uint8Array(size+4).fill(0xa5);
    const wire=storage.subarray(2,2+size);
    wire.fill(0);
    packToBuffer(input,wire);
    const result=unpackInPlace(wire);
    assert.equal(result.buffer,storage.buffer);
    assert.equal(result.byteOffset,wire.byteOffset);
    assert.deepEqual(result,input);
    assert.deepEqual([...storage.subarray(0,2),...storage.subarray(2+size)],Array(4).fill(0xa5));
  }
});

test('real-device FILE captures match canonical packing, including known unused flag padding',async()=>{
  const root=new URL('./fixtures/ep-series/file-traces/v1/real/',import.meta.url);
  for(const operation of ['delete','init-list','metadata','put']){
    const fixture=await loadGoldenFixture(new URL('ep133-official-'+operation+'-001.json',root),{requireReal:true});
    for(const row of fixture.frames){
      const wire=decodeFixtureFrame(row);
      const original=wire.slice();
      const parsed=parseTeSysex(wire);
      assert.equal(parsed?.command,5,operation+' frame '+row.index);
      const expected=wire.slice(parsed.isRequest?9:10,-1);
      if(operation==='metadata'&&row.index===8){
        // This captured flag has bit 6 set for a nonexistent seventh byte.
        // The baseline decoder ignores it and the baseline encoder emits zero.
        const lastFlag=expected.length-7;
        assert.equal(parsed.rawData.length%7,6);
        assert.equal(expected[lastFlag],0x65);
        expected[lastFlag]=0x25;
      }
      const repacked=new Uint8Array(packedLength(parsed.rawData.length));
      packToBuffer(parsed.rawData,repacked);
      assert.deepEqual(repacked,expected,operation+' frame '+row.index);
      assert.deepEqual(wire,original);
    }
  }
});
