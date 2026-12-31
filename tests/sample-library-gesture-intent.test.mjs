import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleMemory,createSampleSlots} from '../js/ep133/sampleMemory.js';

// Wire the real row/search listeners to a minimal rendered list; no device/FILE API.
function fixture(t){
  const noop=()=>{}, handlers={}, classList={add:noop,remove:noop,toggle:noop};
  const prev=globalThis.document;globalThis.document={activeElement:{},addEventListener:(k,fn)=>handlers[k]=fn};
  t.after(()=>{if(prev)globalThis.document=prev;else delete globalThis.document;});
  let rows=new Map(),session=1;const transfers=[],imports=[],deletes=[];
  const list={classList,querySelector:()=>null,querySelectorAll:s=>s==='[data-slot]'?[...rows.values()]:[],
    offsetParent:{},set innerHTML(html){
      rows=new Map([...html.matchAll(/data-slot="(\d+)"/g)].map(([,id])=>[Number(id),{
        dataset:{slot:id},classList,listener:{},querySelector:()=>null,addEventListener(k,fn){this.listener[k]=fn;}
      }]));
    }};
  const search={value:'',addEventListener:noop};
  const memory=createSampleMemory({listEl:list,searchEl:search,getDeviceSession:()=>session,
    onTransfer:(src,dst,{copy})=>{transfers.push({src:src.map(s=>s.id),dst:dst.id,copy});},
    onDrop:(slot,event)=>imports.push([slot.id,...event.dataTransfer.files]),
    onDelete:slots=>deletes.push(slots.map(s=>s.id))});
  const entries=[[1,'kick-one'],[2,'unrelated'],[3,'kick-two']].map(([nodeId,name])=>({
    nodeId,fileName:'/sounds/'+name,fileType:'file',fileSize:2,isReadable:true,isWritable:true,isDeletable:true
  }));
  function reset(){memory.projection.setSlots(createSampleSlots(entries));}
  reset();memory.setMutationsEnabled(true);
  const event=(opts={})=>({...opts,target:{closest:()=>false},preventDefault:noop,stopPropagation:noop});
  const fire=(id,key,opts)=>rows.get(id).listener[key](event(opts));
  const transfer=(data={},files=[])=>({types:Object.keys(data),files,
    setData:(k,v)=>{data[k]=v;},getData:k=>data[k]||''});
  return{memory,transfers,imports,deletes,fire,transfer,reset,entries,
    reconnect:()=>session++,filter:q=>{search.value=q;memory.refresh();},visible:()=>[...rows.keys()],
    del:()=>handlers.keydown(event({key:'Delete'}))};
}

test('filtered Shift range excludes unshown samples from bulk file actions',t=>{
  const f=fixture(t);f.filter('kick');assert.deepEqual(f.visible(),[1,3]);
  f.fire(1,'click');f.fire(3,'click',{shiftKey:true});f.del();
  assert.deepEqual(f.deletes,[[1,3]]);
  // An anchor hidden by a narrower filter cannot extend a new range outside it.
  f.filter('');f.fire(2,'click');f.filter('kick');f.fire(3,'click',{shiftKey:true});
  assert.deepEqual(f.memory.getSelectedSlots().map(s=>s.id),[3]);
});

for(const mime of ['text/plain','application/x-speeduppercut-slot'])
  test('foreign '+mime+' cannot initiate a device transfer',async t=>{
    const f=fixture(t);
    await f.fire(4,'drop',{dataTransfer:f.transfer({[mime]:'2'})});
    assert.deepEqual(f.transfers,[]);assert.deepEqual(f.imports,[]);
  });

for(const change of ['session','reset','replaced','busy','none'])
  test('an internal drag uses its start identity: '+change,async t=>{
    const f=fixture(t),dt=f.transfer();
    f.fire(1,'dragstart',{dataTransfer:dt,altKey:true});
    if(change==='session')f.reconnect();
    if(change==='reset')f.reset();
    if(change==='replaced')f.memory.projection.setSlot({...f.entries[0],fileName:'/sounds/other'});
    if(change==='busy'){f.memory.setMutationsEnabled(false);f.memory.setMutationsEnabled(true);}
    if(change==='none')f.memory.refresh(); // cosmetic render does not change the occupant
    await f.fire(4,'drop',{dataTransfer:dt});
    assert.deepEqual(f.transfers,change==='none'?[{src:[1],dst:4,copy:true}]:[]);
    if(change==='none'){await f.fire(5,'drop',{dataTransfer:dt});assert.equal(f.transfers.length,1);}
  });

test('an actual dropped WAV is still offered for import',async t=>{
  const f=fixture(t),file={name:'hat.wav'};
  await f.fire(5,'drop',{dataTransfer:f.transfer({'text/plain':'2'},[file])});
  assert.deepEqual(f.imports,[[5,file]]);assert.deepEqual(f.transfers,[]);
});

test('a newly started Option-copy survives the earlier dragend timer',async t=>{
  const f=fixture(t),a=f.transfer(),b=f.transfer();
  f.fire(1,'dragstart',{dataTransfer:a});
  f.fire(1,'dragend',{dataTransfer:a});
  f.fire(1,'dragstart',{dataTransfer:b,altKey:true});
  await new Promise(resolve=>setTimeout(resolve,10));
  await f.fire(4,'drop',{dataTransfer:b});
  assert.deepEqual(f.transfers,[{src:[1],dst:4,copy:true}]);
});

test('cleanup of the previous gesture cannot erase a newly captured Option-copy intent or click suppression',async t=>{
  const f=fixture(t),a=f.transfer(),b=f.transfer();
  f.fire(1,'dragstart',{dataTransfer:a});
  f.fire(1,'dragend',{dataTransfer:a});
  f.fire(1,'dragstart',{dataTransfer:b,altKey:true});
  await new Promise(resolve=>setTimeout(resolve,10));
  f.fire(2,'click');
  assert.deepEqual(f.memory.getSelectedSlots().map(s=>s.id),[1],'the old cleanup timer must not unsuppress clicks during a new drag');
  await f.fire(4,'drop',{dataTransfer:b});
  assert.deepEqual(f.transfers,[{src:[1],dst:4,copy:true}]);
});

test('a delayed dragend carrying an earlier token cannot consume the new drag',async t=>{
  const f=fixture(t),a=f.transfer(),b=f.transfer();
  f.fire(1,'dragstart',{dataTransfer:a});
  f.fire(1,'dragstart',{dataTransfer:b,altKey:true});
  f.fire(1,'dragend',{dataTransfer:a});
  await f.fire(4,'drop',{dataTransfer:b});
  assert.deepEqual(f.transfers,[{src:[1],dst:4,copy:true}]);
});
