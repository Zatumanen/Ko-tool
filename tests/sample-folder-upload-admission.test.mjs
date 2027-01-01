import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleUploadController} from '../js/ep133/ui/sampleUploadController.js';
import {createSampleStore} from '../js/ep133/sampleStore.js';
const source=()=>new File([new Uint8Array(8)],'plain.wav',{type:'audio/wav'});

function setup(choice, {staleBeforeChoice=false, repitch=false}={}){
 const store=createSampleStore();
 const file=source(), stages=[], abort=new AbortController();
 let stale=staleBeforeChoice;
 const folderIngress={
  signal:abort.signal,assertCurrent(){stages.push('assert');if(stale)throw Error('STALE DROP');},
  consume(){stages.push('consume');if(stale)throw Error('STALE DROP');},
  invalidate(){stale=true;abort.abort();}
 };
 const controller=createSampleUploadController({
  sampleStore:store,isConnected:()=>true,isSynchronized:()=>true,getSoundsParentId:()=>1000,
  captureBatchSession:()=>9,assertBatchSession(){},getSoundsMetadata:()=>({}),getRepitchEnabled:()=>repitch,
  getDeviceSessionToken:()=>9,getDeviceConnectionEpoch:()=>1,
  setMutating(){stages.push('handoff');throw Error('TEST HANDOFF FENCE');},
  chooseUploadTargets:async opts=>{stages.push('choice');return choice(opts,folderIngress,stages);}
 });
 return {controller,store,file,stages,folderIngress,run:()=>controller.uploadFilesToSlot(store.getSlot(9),[file],{
  folderIngress,sourcePaths:new Map([[file,'kit/nested/plain.wav']]),excludedCount:2
 })};
}
test('single-folder sample must show exact relative source path and cancel without handoff',async()=>{
 const h=setup((opts,token)=>{assert.equal(opts.files.length,1);assert.equal(opts.sourcePaths.get(opts.files[0]),'kit/nested/plain.wav');assert.equal(opts.excludedCount,2);assert.equal(opts.signal,token.signal);return null;});
 assert.equal((await h.run()).cancelled,true);
 assert.ok(h.stages.includes('choice'));assert.ok(!h.stages.includes('handoff'));
});
test('folder rejects stale request before preview',async()=>{
 const h=setup(()=>assert.fail('stale preview'),{staleBeforeChoice:true});
 await assert.rejects(h.run(),/STALE DROP/);
 assert.ok(!h.stages.includes('handoff'));
});
test('folder rejects stale modal approval before consume or handoff',async()=>{
 const h=setup((_,token)=>{token.invalidate();return 'sequential';});
 await assert.rejects(h.run(),/STALE DROP/);
 assert.ok(!h.stages.includes('consume'));assert.ok(!h.stages.includes('handoff'));
});
test('valid folder approval consumes exactly once immediately before existing handoff, which test fences',async()=>{
 const h=setup(()=> 'sequential');
 await assert.rejects(h.run(),/TEST HANDOFF FENCE/);
 assert.equal(h.stages.filter(stage=>stage==='consume').length,1);
 assert.deepEqual(h.stages.slice(-2),['consume','handoff']);
 assert.ok(h.stages.indexOf('choice')<h.stages.indexOf('consume'));
});
