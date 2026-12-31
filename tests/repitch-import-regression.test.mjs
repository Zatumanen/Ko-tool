import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {writeWav} from '../js/audio/independent/wav.js';
import {parseKo2Metadata,prepareEp133Sample} from '../js/ep133/audio.js';
import {classifyRepitchInput,markSpeedUppercutWav} from '../js/ep133/repitchProvenance.js';
import {preflightRepitchBatch,prepareMyEpRepitchSample} from '../js/ep133/myEpRepitch.js';
import {processAudio,processAudioInputs} from '../js/audio/processor.js';
import {describeAudioImportFailure} from '../js/audio/importPolicy.js';

const rate=46875,frames=4096,pcm=new Uint8Array(frames*2);
new Int16Array(pcm.buffer).fill(1000);
const write=extra=>writeWav({channels:1,format:'s16',sample_rate:rate,extra},pcm);
const file=(bytes,name='sample.wav')=>new File([bytes],name,{type:'audio/wav'});
const options={channels:'original',autoTrim:false};
const PlayableBuffer=class{
 constructor({numberOfChannels,length,sampleRate}){
  Object.assign(this,{numberOfChannels,length,sampleRate,duration:length/sampleRate});
  this.data=Array.from({length:numberOfChannels},()=>new Float32Array(length));
 }
 getChannelData(channel){return this.data[channel];}
};
globalThis.AudioBuffer=PlayableBuffer;
globalThis.fetch=async url=>{
 assert.equal(url.protocol,'file:');
 assert.match(url.pathname,/\/audio\/independent\/src\.wasm$/);
 return new Response(await readFile(url));
};

// Standard INFO entry before TNGE is a valid, ordinary WAV tag layout.
function titleBeforeTnge(bytes){
 const at=Buffer.from(bytes).indexOf('LIST'),entry=at+12;
 const title=Buffer.from([73,78,65,77,4,0,0,0,84,101,115,116]);
 const out=Buffer.concat([bytes.subarray(0,entry),title,bytes.subarray(entry)]);
 out.writeUInt32LE(out.length-8,4);
 out.writeUInt32LE(out.readUInt32LE(at+4)+title.length,at+4);
 return out;
}

test('standard INFO title before TNGE retains legacy ambiguous and trusted REPITCH classification',async()=>{
 const legacy=titleBeforeTnge(write({json:JSON.stringify({'sound.pitch':-12,'sound.playmode':'loop'})}));
 assert.equal(parseKo2Metadata(legacy)['sound.pitch'],-12);
 assert.equal((await classifyRepitchInput(legacy)).kind,'ambiguous');
 let confirmations=0,converted=0;
 const source=file(legacy);
 assert.equal(await preflightRepitchBatch([source],{confirmAmbiguous:async()=>{confirmations++;return false;}}),null);
 assert.equal(confirmations,1);
 await assert.rejects(()=>prepareMyEpRepitchSample(source,{
   confirmAmbiguous:async()=>false,convert:async()=>{converted++;throw Error('unexpected x2');}
 }),/cancelled/);
 assert.equal(converted,0);
 const accepted=await prepareMyEpRepitchSample(source,{
   confirmAmbiguous:async()=>true,convert:async()=>{converted++;throw Error('unexpected x2');}
 });
 assert.deepEqual(accepted.data,pcm);
 assert.equal(accepted.metadata['sound.pitch'],-12);
 assert.equal(converted,0);
 const marked=await markSpeedUppercutWav(new Blob([legacy]));
 assert.equal((await classifyRepitchInput(await marked.arrayBuffer())).kind,'trusted');
});

test('standard sampler root and BPM survive My EP raw REPITCH',async()=>{
 const source=file(write({midi_root_note:65,bpm:96}));
 const original=await prepareEp133Sample(source);
 assert.equal(original.metadata['sound.rootnote'],65);
 assert.equal(original.metadata['sound.bpm'],96);
 const repitched=await prepareMyEpRepitchSample(source);
 assert.equal(repitched.data.length,pcm.length/2);
 assert.equal(repitched.metadata['sound.pitch'],-12);
 assert.equal(repitched.metadata['sound.rootnote'],65);
 assert.equal(repitched.metadata['sound.bpm'],96);
});

test('standard loop blocks entire My EP REPITCH preflight and direct conversion before anything is processed',async()=>{
 const loopSource=file(write({midi_root_note:65,loop_start:1024,loop_end:2047,bpm:96}),'loop.wav');
 const source=file(write({}),'raw.wav');
 let conversions=0;
 await assert.rejects(()=>preflightRepitchBatch([source,loopSource]),/cannot safely preserve.*loop/i);
 await assert.rejects(()=>prepareMyEpRepitchSample(loopSource,{
   convert:async()=>{conversions++;throw Error('unexpected x2');}
 }),/cannot safely preserve.*loop/i);
 assert.equal(conversions,0);
 const direct=await prepareEp133Sample(loopSource);
 assert.equal(direct.metadata['sound.loopstart'],1024);
 assert.equal(direct.metadata['sound.loopend'],2047);
 assert.deepEqual(direct.data,pcm);
});

test('SpeedUpperCut will not process its own verified x2 WAV again and keeps unrelated successful batch files',async()=>{
 const raw=write({});
 const first=await processAudio(raw.buffer,options);
 const prepared=await first.blob.arrayBuffer();
 const before=new Uint8Array(prepared).slice();
 assert.equal((await classifyRepitchInput(prepared)).kind,'trusted');
 let stages=0;
 await assert.rejects(()=>processAudio(prepared,options,{stage:()=>{stages++;}}),/already prepared.*SpeedUpperCut/i);
 assert.equal(stages,0,'Reject before DSP starts');
 assert.deepEqual(new Uint8Array(prepared),before);
 const output=[],errors=[];
 for await(const entry of processAudioInputs([file(prepared,'already.wav'),file(raw,'other.wav')],options,{
  onFileError:(error,f)=>errors.push(describeAudioImportFailure(error,f))
 }))output.push(entry);
 assert.equal(output.length,1);
 assert.equal(output[0].file.name,'other.wav');
 assert.equal(errors.length,1);
 assert.match(errors[0],/already\.wav.*already prepared.*SpeedUpperCut/i);
});

test('TNGE authored properties keep precedence while absent root/BPM are supplied from standard chunks',async()=>{
 const source=file(write({
   midi_root_note:65,bpm:96,
   json:JSON.stringify({'sound.pitch':0,'sound.rootnote':67})
 }));
 const repitched=await prepareMyEpRepitchSample(source);
 assert.equal(repitched.metadata['sound.rootnote'],67);
 assert.equal(repitched.metadata['sound.bpm'],96);
});

test('already prepared WAV preserves its PCM and loops with REPITCH OFF or trusted ON',async()=>{
 const raw=write({midi_root_note:65,loop_start:1024,loop_end:2047,bpm:96,
   json:JSON.stringify({'sound.pitch':-12,'sound.rootnote':65,'sound.bpm':96,
     'sound.loopstart':1024,'sound.loopend':2047})});
 const marked=await markSpeedUppercutWav(new Blob([raw]));
 const source=file(marked);
 const direct=await prepareEp133Sample(source);
 const bypass=await prepareMyEpRepitchSample(source,{
   convert:async()=>{throw Error('Unexpected second x2');},
   confirmAmbiguous:async()=>{throw Error('Unexpected legacy question');}
 });
 assert.deepEqual(direct.data,pcm);
 assert.deepEqual(bypass.data,direct.data);
 assert.deepEqual(bypass.metadata,direct.metadata);
 assert.equal(bypass.metadata['sound.loopend'],2047);
});

test('marked WAV with changed PCM is refused before standalone DSP and My EP preparation',async()=>{
 const tagged=write({json:JSON.stringify({'sound.pitch':-12})});
 const marked=await markSpeedUppercutWav(new Blob([tagged]));
 const changed=new Uint8Array(await marked.arrayBuffer());
 const sample=Buffer.from(changed).indexOf('data')+8;
 changed[sample]^=1;
 let stages=0,preparations=0;
 await assert.rejects(()=>processAudio(changed.buffer,options,{stage:()=>{stages++;}}),/PCM changed/);
 await assert.rejects(()=>prepareMyEpRepitchSample(file(changed),{
   prepareDirect:async()=>{preparations++;},convert:async()=>{preparations++;}
 }),/PCM changed/);
 assert.equal(stages,0);
 assert.equal(preparations,0);
});

test('unverified legacy pitch -12 is ambiguous and cannot silently be repitched by standalone SpeedUpperCut',async()=>{
 const source=titleBeforeTnge(write({json:JSON.stringify({'sound.pitch':-12,'sound.playmode':'loop'})}));
 const copy=Buffer.from(source);
 assert.equal((await classifyRepitchInput(source)).kind,'ambiguous');
 let stages=0;
 const input=source.buffer.slice(source.byteOffset,source.byteOffset+source.byteLength);
 await assert.rejects(()=>processAudio(input,options,{stage:()=>{stages++;}}),error=>{
  assert.match(error.message,/origin.*unverified|unverified.*origin/i);
  assert.match(error.message,/My EP.*confirm/i);
  assert.doesNotMatch(error.message,/already prepared/i);
  return true;
 });
 assert.equal(stages,0,'Legacy ambiguity must be resolved before DSP starts');
 assert.deepEqual(source,copy);
});

test('direct OFF, verified ON and explicitly accepted legacy bypass keep missing standard WAV metadata and exact PCM',async()=>{
 const extras={midi_root_note:65,loop_start:1024,loop_end:2047,bpm:96};
 const ordinary=file(write({...extras,json:JSON.stringify({'sound.pitch':0,'sound.playmode':'loop'})}));
 const legacy=file(write({...extras,json:JSON.stringify({'sound.pitch':-12,'sound.playmode':'loop'})}));
 const tagged=await markSpeedUppercutWav(new Blob([await legacy.arrayBuffer()]));
 const trusted=file(tagged);
 for(const [sample,pitch] of [[ordinary,0],[legacy,-12],[trusted,-12]]){
  const direct=await prepareEp133Sample(sample);
  assert.deepEqual(direct.data,pcm);
  assert.deepEqual(direct.metadata,{
   'sound.rootnote':65,'sound.bpm':96,'sound.loopstart':1024,'sound.loopend':2047,
   'sound.pitch':pitch,'sound.playmode':'loop'
  });
  if(pitch===-12){
   const bypass=await prepareMyEpRepitchSample(sample,{
    confirmAmbiguous:async()=>sample===legacy,
    convert:async()=>{throw Error('Unexpected second x2');}
   });
   assert.deepEqual(bypass.data,direct.data);
   assert.deepEqual(bypass.metadata,direct.metadata);
  }
 }
 await assert.rejects(()=>preflightRepitchBatch([ordinary]),/cannot safely preserve.*loop/i);
});

test('direct mixed WAV preserves explicit valid TNGE values and intentional no-loop sentinel',async()=>{
 const standard={midi_root_note:65,loop_start:1024,loop_end:2047,bpm:96};
 const explicit={'sound.pitch':0,'sound.rootnote':67,'sound.bpm':120,'sound.loopstart':300,'sound.loopend':900};
 const direct=await prepareEp133Sample(file(write({...standard,json:JSON.stringify(explicit)})));
 assert.deepEqual(direct.metadata,explicit);
 const absent=await prepareEp133Sample(file(write({...standard,
   json:JSON.stringify({'sound.pitch':0,'sound.loopstart':-1,'sound.loopend':-1})})));
 assert.deepEqual(absent.data,pcm);
 assert.deepEqual(absent.metadata,{'sound.pitch':0,'sound.rootnote':65,'sound.bpm':96});
 const invalid=await prepareEp133Sample(file(write({...standard,loop_end:frames,
   json:JSON.stringify({'sound.pitch':0})})));
 assert.deepEqual(invalid.metadata,{'sound.pitch':0,'sound.rootnote':65,'sound.bpm':96});
});
