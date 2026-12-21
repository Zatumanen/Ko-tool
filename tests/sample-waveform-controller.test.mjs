import test from 'node:test';
import assert from 'node:assert/strict';
import{
  createSampleWaveformController,validateEditableEpSample
}from '../js/ep133/ui/sampleWaveformController.js';

const bytes=new Uint8Array([0,0,1,0,2,0,3,0]);

test('My EP waveform validation accepts EP s16 PCM and rejects unsupported metadata',()=>{
  assert.deepEqual(validateEditableEpSample({channels:1,samplerate:46875,format:'s16'},bytes),{
    channels:1,sampleRate:46875,data:bytes
  });
  assert.throws(()=>validateEditableEpSample({channels:3,samplerate:46875,format:'s16'},bytes),/mono or stereo/);
  assert.throws(()=>validateEditableEpSample({channels:1,samplerate:0,format:'s16'},bytes),/sample rate/);
  assert.throws(()=>validateEditableEpSample({channels:1,samplerate:46875,format:'float'},bytes),/s16 PCM/);
});

test('My EP waveform controller reads with FILE GET/METADATA only and opens the shared editor',async()=>{
  const calls=[];
  let opened=null;
  const controller=createSampleWaveformController({
    withFileTransaction:async(label,operation)=>{
      calls.push(label);
      return operation({
        getFile:async id=>{calls.push(['getFile',id]);return{name:'kick',data:bytes};},
        getFileMetadata:async id=>{calls.push(['getFileMetadata',id]);return{name:'kick',channels:1,samplerate:46875,format:'s16','sound.playmode':'loop','sound.pitch':3};},
        putFile:()=>{throw new Error('mutation must not be reachable');},
        deleteFile:()=>{throw new Error('mutation must not be reachable');}
      });
    },
    pcmToBuffer:(data,meta)=>({data,meta,getChannelData(){return new Float32Array(4);},length:4,sampleRate:meta.sampleRate,numberOfChannels:meta.channels,duration:4/meta.sampleRate}),
    openEditor:(source,options)=>{opened={source,options};return{close(){}};},
    createZipFn:async()=>new Blob(),
    saveBlob:()=>{},
    reportError:()=>{}
  });
  await controller.open({id:7,nodeId:7,file:{name:'kick'}});
  assert.equal(calls[0],'sample waveform read');
  assert.deepEqual(calls.slice(1),[['getFile',7],['getFileMetadata',7]]);
  assert.equal(opened.source.playmode,'loop');
  assert.equal(opened.source.metadata['sound.pitch'],3);
  assert.equal(opened.options.title,'MY EP · WAVEFORM / CHOP');
  assert.equal(opened.options.applyLabel,'DOWNLOAD EDIT');
  assert.equal(opened.options.exportLabel,'DOWNLOAD CHOPS');
});

test('My EP waveform candidate callbacks save WAV and ZIP locally without device writes',async()=>{
  const saved=[];
  let callbacks=null;
  const controller=createSampleWaveformController({
    withFileTransaction:async(label,operation)=>operation({
      getFile:async()=>({name:'snare.v2',data:bytes}),
      getFileMetadata:async()=>({name:'snare.v2',channels:1,samplerate:46875,format:'s16','sound.playmode':'oneshot'})
    }),
    pcmToBuffer:(data,meta)=>({data,meta,getChannelData(){return new Float32Array(4);},length:4,sampleRate:meta.sampleRate,numberOfChannels:meta.channels,duration:4/meta.sampleRate}),
    openEditor:(source,options)=>{callbacks=options;return{close(){}};},
    createZipFn:async files=>{assert.equal(files.length,2);return new Blob(['zip']);},
    saveBlob:(blob,name)=>saved.push(name),
    reportError:()=>{}
  });
  await controller.open({id:8,nodeId:8,file:{name:'snare.v2'}});
  await callbacks.onApply({blob:new Blob(['wav'])});
  await callbacks.onExportChops([{blob:new Blob(['one'])},{blob:new Blob(['two'])}]);
  assert.deepEqual(saved,['snare.v2-edited.wav','snare.v2-chops.zip']);
});

test('My EP waveform does not reopen after closing or replace a newer waveform request',async()=>{
  const releases=new Map(),opened=[],errors=[];
  const controller=createSampleWaveformController({
    withFileTransaction:async(label,operation)=>operation({
      getFile:id=>new Promise(resolve=>releases.set(id,resolve))
    }),
    pcmToBuffer:()=>({}),
    openEditor:source=>{opened.push(source.name);return{close(){}};},
    reportError:(label,error)=>errors.push(error)
  });
  const openSlot=id=>controller.open({id,file:{name:'sample-'+id},meta:{channels:1,samplerate:46875,format:'s16'}});
  const closed=openSlot(1);
  controller.close();
  releases.get(1)({data:bytes});
  assert.equal(await closed,null);
  assert.deepEqual(opened,[]);
  const superseded=openSlot(2);
  const latest=openSlot(3);
  releases.get(3)({data:bytes});
  const editor=await latest;
  releases.get(2)({data:bytes});
  assert.equal(await superseded,null);
  assert.equal(controller.getActiveEditor(),editor);
  assert.deepEqual(opened,['SLOT 003 · sample-3']);
  assert.deepEqual(errors,[]);
});

test('My EP waveform discards a pending read after the connection changes',async()=>{
  let currentSession='connection-a', finishRead, opened=0;
  const controller=createSampleWaveformController({
    getCurrentSession:()=>currentSession,
    withFileTransaction:async(label,operation)=>operation({
      getFile:()=>new Promise(resolve=>{finishRead=resolve;})
    }),
    pcmToBuffer:()=>({}),
    openEditor:()=>{opened++;return{close(){}};}
  });
  const slot={id:7,file:{name:'kick'},meta:{channels:1,samplerate:46875}};
  const oldOpen=controller.open(slot);
  currentSession='connection-b';
  finishRead({data:bytes});
  assert.equal(await oldOpen,null);
  const currentOpen=controller.open(slot);
  finishRead({data:bytes});
  assert.ok(await currentOpen);
  assert.equal(opened,1);
});

test('bounded waveform exposes oversize status and skips stale metadata',async()=>{
 let session='one',oversize=true,metadata=0,labels=[];
 const controller=createSampleWaveformController({maxRetainedBytes:3,getCurrentSession:()=>session,
 withFileTransaction:async(_,cb)=>cb({getFile:async(id,progress,options)=>{
 assert.equal(options.maxRetainedBytes,3);
 if(oversize)throw Object.assign(new RangeError('large'),{code:'FILE_GET_RETENTION_LIMIT'});
 session='new';return{data:bytes};
 },getFileMetadata:()=>{metadata++;}}),reportError:label=>labels.push(label)});
 const slot={id:1,file:{name:'one'}};
 await controller.open(slot);assert.deepEqual(labels,['SAMPLE TOO LARGE FOR WAVEFORM.']);
 oversize=false;await controller.open(slot);assert.equal(metadata,0);
});

test('My EP waveform exports distinguish RAW transport filenames from labels',async()=>{
  const saved=[];
  let callbacks=null;
  const controller=createSampleWaveformController({
    withFileTransaction:async(label,operation)=>operation({
      getFile:async()=>({name:'Wire.v2.raw',data:bytes})
    }),
    pcmToBuffer:()=>({}),
    openEditor:(source,options)=>{callbacks=options;return{close(){}};},
    saveBlob:(blob,name)=>saved.push(name)
  });
  const meta={channels:1,samplerate:46875,format:'s16'};
  for(const [fileName,name] of [['Snare.v2.raw',null],['',null],['Wire.raw','Texture.raw']]){
    await controller.open({id:8,file:{name:fileName},meta:{...meta,name}});
    await callbacks.onApply({blob:new Blob(['wav'])});
  }
  assert.deepEqual(saved,['Snare.v2-edited.wav','Wire.v2-edited.wav','Texture.raw-edited.wav']);
});

test('a closed waveform editor cannot report an obsolete failure over a fresh library state',async()=>{
  const errors=[],editors=[];
  const controller=createSampleWaveformController({
    getCurrentSession:()=> 'same-session',
    withFileTransaction:async(_,operation)=>operation({getFile:async()=>({data:bytes})}),
    pcmToBuffer:()=>({}),
    openEditor:(_,options)=>{editors.push(options);return{close(){}};},
    reportError:(_,error)=>errors.push(error.message)
  });
  const slot={id:7,file:{name:'kick'},meta:{channels:1,samplerate:46875}};
  await controller.open(slot);
  editors[0].showError('current failure');
  controller.close();
  editors[0].showError('obsolete failure after close');
  await controller.open(slot);
  editors[0].showError('obsolete failure after reopening');
  editors[1].showError('fresh failure');
  assert.deepEqual(errors,['current failure','fresh failure']);
});
