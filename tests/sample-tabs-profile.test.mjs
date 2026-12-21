import{createFeedbackController}from '../js/ep133/ui/feedback.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import{createSampleStore}from '../js/ep133/sampleStore.js';
import{createSampleLibrarySyncController}from '../js/ep133/ui/sampleLibrarySync.js';
import * as memory from '../js/ep133/sampleMemory.js';
import{getEpDeviceProfile}from '../js/ep133/deviceProfile.js';

for(const sku of ['TE032AS001','TE032AS005','TE032AS006','unknown']){
  test('missing, empty and malformed tabs fall back to the active profile: '+sku,()=>{
    const {fallbackTabs}=getEpDeviceProfile(sku);
    for(const value of [undefined,null,{},[],[null,{name:'bad',range:[999,1]}],[{name:' ',range:[1,2]}],[{name:'bad',range:'12'}]]){
      assert.deepEqual(memory.resolveSampleTabs(value,fallbackTabs),fallbackTabs);
    }
    assert.ok(fallbackTabs.every(tab=>!Object.hasOwn(tab,'color')));
  });
}
test('valid device ranges override profile, keep order and labels, ignore bad entries and color',()=>{
  const source=[{name:'SYNTH',range:[808,999],color:9},{name:'broken',range:[0,1000]},{name:'Vox',range:[1,41]}];
  const result=memory.resolveSampleTabs(source,getEpDeviceProfile('TE032AS006').fallbackTabs);
  assert.deepEqual(result,[{name:'SYNTH',range:[808,999]},{name:'Vox',range:[1,41]},{name:'042–807',range:[42,807]}]);
  assert.notEqual(result[0].range,source[0].range);
});


test('complete GET without tabs withdraws a custom bank; an event without tabs preserves it',()=>{
  const store=createSampleStore();
  const tabs=[{name:'VOCALS',range:[8,52]}];
  store.setSoundsMetadata({tabs,formats:['pcm']});
  store.mergeSoundsMetadata({free_space_in_bytes:123});
  assert.deepEqual(store.getSoundTabs(),tabs);
  store.mergeSoundsMetadata({free_space_in_bytes:121},{complete:true});
  assert.deepEqual(store.getSoundTabs(),[]);
  assert.deepEqual(store.getSoundFormats(),['pcm']);
});

test('sync paints EP-1320 ranges and hydrates the selected bank first when no supplied tab is valid',async t=>{
  let paints=0;
  const tabsEl={style:{setProperty(){paints++;}},querySelectorAll:()=>[]};
  const previous=globalThis.document;
  globalThis.document={addEventListener(){}};
  t.after(()=>{if(previous)globalThis.document=previous;else delete globalThis.document;});
  const realMemory=memory.createSampleMemory({tabsEl});
  const profile=getEpDeviceProfile('TE032AS005','1.5');
  const reads=[];
  const controller=createSampleLibrarySyncController({
    captureBatchSession:()=>1,assertBatchSession(){},getActiveDeviceProfile:()=>profile,
    getMemory:()=>({getSelected:()=>null,getActiveTab:()=>1,setTabs:(...args)=>realMemory.setTabs(...args)}),
    sampleStore:createSampleStore(),
    listDirectory:async id=>id===0?[{nodeId:1000,fileName:'/sounds',fileType:'folder'}]:
      [7,90].map(nodeId=>({nodeId,fileName:'/sounds/test'+nodeId,fileType:'file',fileSize:40})),
    getFileMetadata:async id=>{if(id===1000)return{tabs:[{name:'bad',range:[6,4]}]};reads.push(id);return{name:'ok'};},
    setSynchronized(){},setMetadataHydrating(){},updateMutationAvailability(){},closeProperties(){},
    setGlobalProgress(){},hideGlobalProgress(){},renderDeviceStats(){},setStatus(){},logTechnical(){},
    reportError:(message,error)=>{throw error;},scheduleHide(){}
  });
  await controller.readDevice();
  assert.match(tabsEl.innerHTML,/PHRASES/);
  assert.doesNotMatch(tabsEl.innerHTML,/SNARE/);
  assert.equal(realMemory.getActiveTab(),1);
  assert.deepEqual(reads,[90,7]);
  const before=paints;
  realMemory.setTabs(getEpDeviceProfile('TE032AS005','1.5').fallbackTabs);
  assert.equal(paints,before,'an identical full refresh keeps focused or dragged DOM nodes');
});

test('Riddim fallback is neutral slot navigation, not a factory category map',()=>{
  const expected=Array.from({length:10},(_,i)=>{
    const start=i===0?1:i*100,end=i*100+99;
    return{name:String(start).padStart(3,'0')+'–'+String(end).padStart(3,'0'),range:[start,end]};
  });
  for(const os of ['2.5.1','2.6.1','unverified']){
    const profile=getEpDeviceProfile('TE032AS006',os);
    assert.deepEqual(profile.fallbackTabs,expected);
    assert.deepEqual(memory.resolveSampleTabs([{name:'Device bank',range:[850,999]}],profile.fallbackTabs),
      [{name:'Device bank',range:[850,999]},{name:'001–849',range:[1,849]}]);
  }
  assert.deepEqual(getEpDeviceProfile('unknown','2.6.1').fallbackTabs,[{name:'SAMPLES',range:[1,999]}]);
});

test('K.O. II fallback preserves all ten navigation intervals without asserting unverified firmware names',()=>{
  const ranges=[[1,99],[100,199],[200,299],[300,399],[400,499],[500,599],[600,699],[700,799],[800,899],[900,999]];
  const names=['001–099','100–199','200–299','300–399','400–499','500–599','600–699','700–799','800–899','900–999'];
  for(const os of ['', '2.0.5','2.5.1','2.6.1','unverified']){
    const profile=getEpDeviceProfile('TE032AS001',os);
    assert.equal(profile.name,'K.O. II');
    assert.deepEqual(profile.fallbackTabs.map(tab=>tab.range),ranges);
    assert.deepEqual(profile.fallbackTabs.map(tab=>tab.name),names);
    assert.deepEqual(memory.resolveSampleTabs([{name:'Device bank',range:[1,99]}],profile.fallbackTabs),[
      {name:'Device bank',range:[1,99]},{name:'100–999',range:[100,999]}
    ]);
  }
});

test('overlapping device ranges retain order and only uncovered spans get neutral tabs',()=>{
  const source=[{name:'Late',range:[700,900]},{name:'Early',range:[7,40]},{name:'Middle',range:[35,699]}];
  assert.deepEqual(memory.resolveSampleTabs(source,[]),[
    ...source,{name:'001–006',range:[1,6]},{name:'901–999',range:[901,999]}
  ]);
});

test('sample sync delayed hide respects shared progress and session ownership',async()=>{
  const globalProgress={hidden:true},globalProgressLabel={textContent:''},scheduled=[];
  const feedback=createFeedbackController({globalProgress,globalProgressLabel});
  const noop=()=>{};
  let session=1;
  const controller=createSampleLibrarySyncController({
    captureBatchSession:()=>session,assertBatchSession:expected=>{if(expected!==session)throw new Error('session changed');},
    getActiveDeviceProfile:()=>getEpDeviceProfile('TE032AS001'),
    getMemory:()=>({getSelected:()=>null,getActiveTab:()=>0,setTabs:noop,selectSlots:noop}),
    sampleStore:createSampleStore(),
    listDirectory:async id=>id===0?[{nodeId:1000,fileName:'/sounds',fileType:'folder'}]:[],
    getFileMetadata:async()=>({}),
    setSynchronized:noop,setMetadataHydrating:noop,updateMutationAvailability:noop,closeProperties:noop,
    ...feedback,renderDeviceStats:noop,setStatus:noop,logTechnical:noop,reportError:(message,error)=>{throw error;},
    scheduleHide:(callback,delay)=>{assert.equal(delay,180);scheduled.push(callback);}
  });
  await controller.readDevice();
  feedback.setGlobalProgress('READING PROJECT LIST',20);
  scheduled.shift()();
  assert.equal(globalProgress.hidden,false,'same session Projects progress survives old SYNC timer');
  assert.equal(globalProgressLabel.textContent,'READING PROJECT LIST');

  await controller.readDevice();
  await controller.readDevice();
  scheduled.shift()();
  assert.equal(globalProgress.hidden,false,'new SYNC progress survives old SYNC timer');
  scheduled.shift()();
  assert.equal(globalProgress.hidden,true,'current SYNC still hides after its own delay');

  await controller.readDevice();
  session++;
  scheduled.shift()();
  assert.equal(globalProgress.hidden,false,'stale session timer does not hide progress');
});

test('Medieval named navigation is scoped to documented OS 1.5; device groups retain priority',()=>{
  const exact=getEpDeviceProfile('TE032AS005','1.5');
  assert.deepEqual(exact.fallbackTabs.map(tab=>tab.range),[[1,69],[70,114],[115,127],[128,155],[156,220],[221,999]]);
  for(const firmware of ['0.2.13','1.0.2','1.0.3','1.5.0','2.5.1','']){
    const other=getEpDeviceProfile('TE032AS005',firmware);
    assert.deepEqual(other.fallbackTabs,getEpDeviceProfile('TE032AS006',firmware).fallbackTabs,firmware);
    const device=[{name:'Device caption',range:[1,999]}];
    assert.deepEqual(memory.resolveSampleTabs(device,other.fallbackTabs),device);
    assert.equal(other.advancedSampleMetadataWrites,false);
    assert.equal(other.sampleTransfers,false);
  }
});
