import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleMemory,createSampleSlots} from '../js/ep133/sampleMemory.js';

function setup(t){
  const previous=globalThis.document,noop=()=>{};
  globalThis.document={addEventListener:noop};
  t.after(()=>{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;});
  let renders=0,html='';
  const listEl={classList:{toggle:noop},querySelectorAll:()=>[],querySelector:()=>null,
    set innerHTML(next){html=next;renders++;}};
  const searchEl={value:'',addEventListener:noop};
  const memory=createSampleMemory({listEl,searchEl});
  const entries=[1,700].map(id=>({nodeId:id,fileName:'/sounds/item'+id,fileSize:4,isReadable:true}));
  memory.projection.setSlots(createSampleSlots(entries));
  return {memory,searchEl,html:()=>html,renders:()=>renders};
}

test('repeated availability notifications preserve rows; actual enable/disable updates draggable',t=>{
  const {memory,html,renders}=setup(t);
  const old=renders();
  memory.setMutationsEnabled(false);
  assert.equal(renders(),old);
  memory.setMutationsEnabled(true);
  assert.match(html(),/data-slot="1"[^>]+draggable="true"/);
  const enabled=renders();
  memory.setMutationsEnabled(true);
  assert.equal(renders(),enabled);
  memory.setMutationsEnabled(false);
  assert.doesNotMatch(html(),/draggable="true"/);
});

test('hydration outside current bank preserves visible rows but fresh metadata is available on navigation',t=>{
  const {memory,html,renders}=setup(t);
  const old=renders();
  memory.projection.setMetadata(700,{name:'uploaded sample'});
  assert.equal(renders(),old);
  memory.selectSlots([700],{preview:false});
  assert.match(html(),/value="uploaded sample"/);
  memory.projection.setMetadata(700,{name:'new name'});
  assert.match(html(),/value="new name"/);
});

test('global search adds and removes off-bank matches as metadata arrives',t=>{
  const {memory,searchEl,html}=setup(t);
  searchEl.value='needle';
  memory.refresh();
  assert.match(html(),/NO MATCHES/);
  memory.projection.setMetadata(700,{name:'needle'});
  assert.match(html(),/data-slot="700"/);
  memory.projection.setMetadata(700,{name:'replacement'});
  assert.match(html(),/NO MATCHES/);
});
