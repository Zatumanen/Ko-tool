import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resampleS16} from '../js/audio/independent/src.js';

test('real WASM frees partial allocations and can process again after allocator refusal',async t=>{
  const bytes=await readFile(new URL('../js/audio/independent/src.wasm',import.meta.url));
  const instantiate=WebAssembly.instantiate;
  let failAt=0,allocation=0;
  const live=new Set();
  const fetch=t.mock.method(globalThis,'fetch',()=>({
    ok:true,arrayBuffer:async()=>Uint8Array.from(bytes).buffer
  }));
  t.mock.method(WebAssembly,'instantiate',async(...args)=>{
    const {instance,module}=await instantiate(...args);
    const wasm=instance.exports;
    return {module,instance:{exports:{
      ...wasm,
      malloc(size){
        if(++allocation===failAt)return 0;
        const pointer=wasm.malloc(size);
        assert.ok(pointer);
        live.add(pointer);
        return pointer;
      },
      free(pointer){
        if(pointer)assert.ok(live.delete(pointer),'allocated pointer was freed exactly once');
        wasm.free(pointer);
      }
    }}};
  });
  const convert=()=>resampleS16(new Float32Array(65).fill(.25),1,48000,32000);
  const expected=await convert();
  assert.equal(expected.length,86);
  assert.equal(live.size,0);
  for(const position of [1,2,3]){
    allocation=0;
    failAt=position;
    await assert.rejects(convert(),/Could not allocate audio memory/);
    assert.equal(live.size,0);
    failAt=0;
    assert.deepEqual(await convert(),expected);
    assert.equal(live.size,0);
  }
  assert.equal(fetch.mock.callCount(),1);
});
