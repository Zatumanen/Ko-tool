import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {writeWav} from '../js/audio/independent/wav.js';
import {prepareEp133Sample} from '../js/ep133/audio.js';

test('converted standard WAV must not retain a SMPL loop outside its PCM; valid inclusive endpoint is scaled',async t=>{
  const srcRate=48000;
  let frames;
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url.protocol,'file:');
    assert.match(url.pathname,/\/js\/audio\/independent\/src\.wasm$/);
    return new Response(await readFile(url));
  });
  const original=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:{AudioContext:class{
    async decodeAudioData(){return{length:frames,sampleRate:srcRate,numberOfChannels:1,getChannelData:()=>new Float32Array(frames)};}
    async close(){}
  }}});
  t.after(()=>{if(original)Object.defineProperty(globalThis,'window',original);else delete globalThis.window;});
  for(const [input,rate,start,end,output,wantStart,wantEnd,tag] of [
    [4096,24000,1024,4095,2048,512,2047],
    [4096,24000,1024,4096,2048,undefined,undefined],
    [4097,24000,0,4096,2048,0,2047],
    [4096,32000,0,4095,2730,0,2729],
    [4097,24000,4095,4096,2048,undefined,undefined],
    [4097,24000,4095,4096,2048,3,11,{'sound.loopstart':3,'sound.loopend':11}],
  ]){
    frames=input;
    const wav=writeWav({channels:1,format:'s16',sample_rate:srcRate,
      extra:{midi_root_note:62,loop_start:start,loop_end:end,json:tag&&JSON.stringify(tag)}},new Uint8Array(frames*2));
    const out=await prepareEp133Sample(new File([wav],'standard-loop.wav'),{targetSampleRate:rate});
    assert.equal(out.data.length/2,output);
    assert.equal(out.metadata['sound.rootnote'],62);
    assert.deepEqual([out.metadata['sound.loopstart'],out.metadata['sound.loopend']],[wantStart,wantEnd]);
  }
});
