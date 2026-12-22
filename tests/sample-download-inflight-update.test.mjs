import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleStore} from '../js/ep133/sampleStore.js';
import {createSampleReadController} from '../js/ep133/ui/sampleReadController.js';
import {createFileEventController} from '../js/ep133/ui/fileEvents.js';
import {TE_SYSEX_FILE_EVENT_FILE_UPDATED,TE_SYSEX_FILE_EVENT_FILE_MOVED,TE_SYSEX_FILE_EVENT_METADATA_UPDATED} from '../js/ep133/constants.js';

test('FILE_UPDATED during selected sample GET must not save new PCM using old WAV metadata',async()=>{
  const store=createSampleStore(),id=7;
  const file=name=>({nodeId:id,fileName:'/sounds/'+name,fileType:'file',fileSize:4,isReadable:true});
  store.replaceFiles([file('old')]);
  store.setMetadata(id,{name:'old',channels:1,samplerate:46000,format:'s16'});
  const meta={name:'new',channels:2,samplerate:32000,format:'s16'};
  const events=createFileEventController({isConnected:()=>true,sampleStore:store,
    getFileInfo:async()=>file('new'),fileItemFromInfo:info=>info,getFileMetadata:async()=>meta});
  let began,deliver,observer; const reading=new Promise(resolve=>{began=resolve;});
  const transfers=[];
  const controller=createSampleReadController({sampleStore:store,isConnected:()=>true,
    onFileEvent:fn=>{observer=fn;return()=>{observer=null;};},
    getFile:async()=>{began();return new Promise(resolve=>{deliver=resolve;});},
    setGlobalProgress(){},hideGlobalProgress(){},getFileMetadata:async()=>meta,
    createWav:async(bytes,{metadata})=>{transfers.push({pcm:[...bytes],metadata});return new Blob([bytes]);},
    windowRef:{showSaveFilePicker:async()=>({createWritable:async()=>({write:async()=>{},close:async()=>{}})})}
  });
  const pending=controller.downloadOne(store.getSlot(id));
  await reading;
  const update={type:TE_SYSEX_FILE_EVENT_FILE_UPDATED,data:{nodeId:id,parentId:1000}};
  observer?.(update);
  await events.handleFileEvent(update);
  assert.equal(store.getSlot(id).meta.name,'new');
  deliver({name:'new',data:Uint8Array.of(1,2,3,4)});
  const outcome=await pending.then(result=>result.filename,error=>error.message);
  assert.deepEqual(transfers,[],'mixed PCM + metadata handed to WAV writer: '+JSON.stringify(transfers));
  assert.match(outcome,/changed/i);
  assert.equal(observer,null);
});

for(const scenario of ['move-source','move-target','wire-metadata','cache-metadata','identical-refresh','other-slot']){
  test('queued sample download guards identity: '+scenario,async()=>{
    const id=7,store=createSampleStore();
    const meta={name:'kick',channels:1,samplerate:46000,format:'s16',regions:[{start:1,end:3}]};
    store.replaceFiles([{nodeId:id,fileName:'/sounds/kick',fileType:'file',fileSize:4,isReadable:true}]);
    store.setMetadata(id,meta);
    let listener,admit,saves=0,reads=0,extra=0;
    const controller=createSampleReadController({sampleStore:store,isConnected:()=>true,
      onFileEvent:fn=>{listener=fn;return()=>{listener=null;};},
      withFileTransaction:async(_,op)=>{await new Promise(resolve=>{admit=resolve;});
        return op({getFile:async()=>{reads++;return{name:'kick',data:Uint8Array.of(0,0,1,0)};},
          getFileMetadata:async()=>{extra++;return meta;}});},
      setGlobalProgress(){},hideGlobalProgress(){},createWav:async()=>new Blob(),
      windowRef:{showSaveFilePicker:async()=>({createWritable:async()=>({write:async()=>{saves++;},close:async()=>{}})})}
    });
    const task=controller.downloadOne(store.getSlot(id));
    const notify=(type,data)=>listener?.({type,data});
    if(scenario==='move-source')notify(TE_SYSEX_FILE_EVENT_FILE_MOVED,{oldNodeId:id,nodeId:8});
    if(scenario==='move-target')notify(TE_SYSEX_FILE_EVENT_FILE_MOVED,{oldNodeId:8,nodeId:id});
    if(scenario==='wire-metadata')notify(TE_SYSEX_FILE_EVENT_METADATA_UPDATED,{nodeId:id,metadata:{samplerate:32000}});
    if(scenario==='cache-metadata')store.setMetadata(id,{...meta,channels:2});
    if(scenario==='other-slot')notify(TE_SYSEX_FILE_EVENT_FILE_UPDATED,{nodeId:8});
    if(scenario==='identical-refresh'){
      const reordered={...Object.fromEntries(Object.entries(meta).reverse()),regions:[{end:3,start:1}]};
      store.setMetadata(id,reordered);
      notify(TE_SYSEX_FILE_EVENT_METADATA_UPDATED,{nodeId:id,metadata:reordered});
    }
    admit();
    const allowed=['identical-refresh','other-slot'].includes(scenario);
    if(allowed)assert.equal((await task).filename,'kick.wav');else await assert.rejects(task,/changed/i);
    assert.equal(listener,null);assert.equal(reads,Number(allowed));assert.equal(saves,Number(allowed));assert.equal(extra,0);
  });
}
