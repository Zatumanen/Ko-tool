import test from 'node:test';
import assert from 'node:assert/strict';
import{referenceModuleProvider}from './helpers/reference-audio-module.mjs';
import{inspectEpReadyWav,parseKo2Metadata,parseWavAudioMeta}from '../js/ep133/audio.js';
import{readWavSamplerMetadata}from '../js/audio/independent/wav.js';
import{renderChopWavs}from '../js/audio/chop.js';
import{s16PcmToAudioBuffer}from '../js/audio/audioEngine.js';

class TestAudioBuffer{
  constructor({length,sampleRate,numberOfChannels}){
    this.length=length;
    this.sampleRate=sampleRate;
    this.numberOfChannels=numberOfChannels;
    this.duration=length/sampleRate;
    this._channels=Array.from({length:numberOfChannels},()=>new Float32Array(length));
  }
  getChannelData(index){return this._channels[index];}
}
globalThis.AudioBuffer=TestAudioBuffer;

const{
  clampWaveformSelection,cropAudioBuffer,audioBufferPeak,gainDbToLinear,
  applyGainToAudioBuffer,normalizeAudioBufferPeak,buildWaveformPeaks,
  prepareWaveformEditMetadata,renderWaveformEdit
}=await import('../js/audio/waveform-editor.js');

const make=(length=100,channels=1,sampleRate=100)=>{
  const buffer=new TestAudioBuffer({length,sampleRate,numberOfChannels:channels});
  for(let channel=0;channel<channels;channel++){
    const data=buffer.getChannelData(channel);
    for(let index=0;index<length;index++)data[index]=Math.sin(index*.2)*(channel?0.25:0.5);
  }
  return buffer;
};

test('waveform selection clamps, swaps and keeps at least one sample',()=>{
  const buffer=make(100,1,100);
  assert.deepEqual(clampWaveformSelection(buffer,.2,.8),{start:.2,end:.8,duration:.6000000000000001,totalDuration:1});
  assert.deepEqual(clampWaveformSelection(buffer,.8,.2),{start:.2,end:.8,duration:.6000000000000001,totalDuration:1});
  const collapsed=clampWaveformSelection(buffer,.5,.5);
  assert.equal(collapsed.start,.5);
  assert.ok(collapsed.end>collapsed.start);
  assert.equal(clampWaveformSelection(buffer,-1,99).end,1);
});

test('waveform crop preserves sample rate/channels and copies the selected frame range',()=>{
  const buffer=make(100,2,100);
  const out=cropAudioBuffer(buffer,.2,.6);
  assert.equal(out.length,40);
  assert.equal(out.sampleRate,100);
  assert.equal(out.numberOfChannels,2);
  assert.equal(out.getChannelData(0)[0],buffer.getChannelData(0)[20]);
  assert.equal(out.getChannelData(1)[39],buffer.getChannelData(1)[59]);
});

test('waveform gain and normalize are non-destructive and normalize both quiet and hot buffers',()=>{
  const buffer=new TestAudioBuffer({length:3,sampleRate:100,numberOfChannels:1});
  buffer.getChannelData(0).set([-.25,.5,.125]);
  const louder=applyGainToAudioBuffer(buffer,6.020599913279624);
  assert.ok(Math.abs(louder.getChannelData(0)[1]-1)<1e-5);
  assert.equal(buffer.getChannelData(0)[1],.5);
  assert.ok(Math.abs(gainDbToLinear(-6)-.501187)<1e-5);

  const hot=new TestAudioBuffer({length:2,sampleRate:100,numberOfChannels:1});
  hot.getChannelData(0).set([2,-.5]);
  const normalized=normalizeAudioBufferPeak(hot);
  assert.ok(Math.abs(audioBufferPeak(normalized)-1)<1e-6);
  assert.ok(Math.abs(normalized.getChannelData(0)[1]+.25)<1e-6);
});

test('waveform peak builder returns bounded bins for the requested viewport',()=>{
  const buffer=make(1000,1,1000);
  const peaks=buildWaveformPeaks(buffer,{start:.2,end:.4,bins:25});
  assert.equal(peaks.length,25);
  for(const peak of peaks){
    assert.ok(peak.min<=0);
    assert.ok(peak.max>=0);
    assert.ok(peak.min>=-1&&peak.max<=1);
  }
});

test('waveform edit renders cropped 16-bit EP-ready WAV with gain/normalize metadata',async()=>{
  const buffer=new TestAudioBuffer({length:100,sampleRate:100,numberOfChannels:1});
  for(let index=0;index<100;index++)buffer.getChannelData(0)[index]=Math.sin(index*.1)*.25;
  const edited=await renderWaveformEdit(buffer,{
    start:.25,end:.75,gainDb:6,normalize:true,playmode:'loop',referenceModuleProvider
  });
  assert.equal(edited.buffer.length,50);
  assert.equal(edited.epStorage.frames,50);
  assert.equal(edited.epStorage.bytes,100);
  assert.equal(edited.edit.start,.25);
  assert.equal(edited.edit.end,.75);
  assert.equal(edited.edit.gainDb,6);
  assert.equal(edited.edit.normalize,true);
  assert.equal(edited.metadata['sound.playmode'],'loop');
  assert.equal(edited.metadata['sound.pitch'],-12);
  assert.ok(audioBufferPeak(edited.buffer)<=1);

  const bytes=new Uint8Array(await edited.blob.arrayBuffer());
  const view=new DataView(bytes.buffer);
  assert.equal(String.fromCharCode(...bytes.slice(0,4)),'RIFF');
  assert.equal(view.getUint16(34,true),16);
  assert.equal(view.getUint32(24,true),100);
  assert.equal(view.getUint32(bytes.findIndex((_,i)=>String.fromCharCode(...bytes.slice(i,i+4))==='data')+4,true),100);
});

test('waveform crop preserves EP metadata while rebasing loop, sample and region positions',()=>{
  const buffer=make(100,1,100);
  const selection=clampWaveformSelection(buffer,.25,.75);
  const metadata=prepareWaveformEditMetadata({
    'sound.playmode':'loop','sound.pitch':2,'sound.rootnote':64,
    'sound.loopstart':20,'sound.loopend':80,
    'sample.start':10,'sample.end':90,'sample.mode':'multi',
    regions:[
      {'sample.start':30,'sample.end':70,label:'inside'},
      {'sample.start':0,'sample.end':20,label:'outside'}
    ]
  },buffer,selection,50);
  assert.equal(metadata['sound.playmode'],'loop');
  assert.equal(metadata['sound.pitch'],2);
  assert.equal(metadata['sound.rootnote'],64);
  assert.equal(metadata['sound.loopstart'],0);
  // The WAV writer emits sound.loopend as the inclusive SMPL index.
  assert.equal(metadata['sound.loopend'],49);
  assert.equal(metadata['sample.start'],0);
  assert.equal(metadata['sample.end'],50);
  assert.equal(metadata['sample.mode'],'multi');
  assert.deepEqual(metadata.regions,[{'sample.start':5,'sample.end':45,label:'inside'}]);
});

// Use the production independent WAV writer: the existing fake reference
// module only emits a root-only SMPL chunk and cannot detect a bad loop index.
const metadataFixture=()=>({
  'sound.playmode':'loop','sound.rootnote':64,'sound.bpm':96,'sound.pitch':-12,
  'sound.loopstart':20,'sound.loopend':80,'sample.start':-1,'sample.end':-1
});
async function readEditedWav(blob){
  const bytes=new Uint8Array(await blob.arrayBuffer());
  const wav=parseWavAudioMeta(bytes),tag=parseKo2Metadata(bytes);
  assert.ok(wav&&tag);
  const standard=readWavSamplerMetadata(bytes,tag);
  const roundTrip=inspectEpReadyWav(bytes,{targetSampleRate:wav.rate});
  assert.ok(roundTrip);
  assert.deepEqual(roundTrip.data,bytes.slice(wav.dataOffset,wav.dataOffset+wav.dataSize));
  return{frames:wav.dataSize/wav.frameSize,tag,standard,roundTrip};
}
function assertLoopPair({frames,tag,standard,roundTrip},expected){
  const keys=['sound.loopstart','sound.loopend'];
  if(expected){
    assert.deepEqual(keys.map(key=>tag[key]),expected);
    assert.deepEqual([standard.loop_start,standard.loop_end],expected);
    assert.ok(standard.loop_end<frames,'SMPL inclusive end must be inside PCM');
    assert.deepEqual(keys.map(key=>roundTrip.metadata[key]),expected);
  }else{
    assert.ok(keys.every(key=>!Object.hasOwn(tag,key)&&!Object.hasOwn(roundTrip.metadata,key)));
    assert.ok(!Object.hasOwn(standard,'loop_start')&&!Object.hasOwn(standard,'loop_end'));
  }
  assert.equal(tag['sound.rootnote'],64);
  assert.equal(tag['sound.bpm'],96);
  assert.equal(tag['sound.pitch'],-12);
  assert.equal(standard.midi_root_note,64);
  assert.equal(standard.bpm,96);
}

test('waveform crop writes consistent TNGE and inclusive SMPL boundaries in actual WAV and direct reimport',async()=>{
  const buffer=make(100,2,10000),metadata=metadataFixture(),original={...metadata};
  const edited=await renderWaveformEdit(buffer,{start:.0025,end:.0075,metadata});
  const output=await readEditedWav(edited.blob);
  assert.equal(output.frames,50);
  assertLoopPair(output,[0,49]);
  assert.equal(output.tag['sample.start'],-1);
  assert.equal(output.tag['sample.end'],-1);
  assert.equal(output.roundTrip.metadata['sample.end'],-1);
  assert.deepEqual(metadata,original,'source metadata is never mutated');
});

for(const sampleEnd of [-1,'-1'])test('gain-only full waveform retains valid loop and sample.end sentinel '+typeof sampleEnd,async()=>{
  const metadata={...metadataFixture(),'sample.end':sampleEnd};
  const edited=await renderWaveformEdit(make(100,1,10000),{gainDb:-3,metadata});
  const output=await readEditedWav(edited.blob);
  assert.equal(output.frames,100);
  assertLoopPair(output,[20,80]);
  assert.equal(output.tag['sample.end'],sampleEnd);
  assert.equal(output.roundTrip.metadata['sample.end'],sampleEnd);
});

for(const [name,start,end,expected] of [
  ['contained',.001,.009,[10,70]],
  ['disjoint',.0085,.01,null],
  ['one-frame boundary overlap',.008,.009,null],
  ['one output frame',.002,.0021,null]
])test('waveform crop handles inclusive loop intersection: '+name,async()=>{
  const output=await readEditedWav((await renderWaveformEdit(make(100,1,10000),{start,end,metadata:metadataFixture()})).blob);
  assertLoopPair(output,expected);
  assert.equal(output.tag['sample.end'],-1);
});

for(const pair of [{}, {'sound.loopstart':20}, {'sound.loopstart':-1,'sound.loopend':-1}, {'sound.loopstart':80,'sound.loopend':20}, {'sound.loopstart':20.5,'sound.loopend':80}])
  test('waveform edit omits absent, partial, reversed or fractional loops instead of inventing one: '+JSON.stringify(pair),async()=>{
    const metadata={...metadataFixture()};delete metadata['sound.loopstart'];delete metadata['sound.loopend'];Object.assign(metadata,pair);
    const output=await readEditedWav((await renderWaveformEdit(make(100,1,10000),{metadata})).blob);
    assertLoopPair(output,null);
    assert.equal(output.tag['sample.end'],-1);
  });

test('Chop uses the same inclusive loop remapping and preserves exclusive trim end',async()=>{
  const buffer=make(100,1,10000);
  const metadata={...metadataFixture(),'sample.end':100};
  const outputs=await renderChopWavs(buffer,[0,50,100],{metadata,playmode:'loop'});
  assert.equal(outputs.length,2);
  const left=await readEditedWav(outputs[0].blob),right=await readEditedWav(outputs[1].blob);
  assert.equal(left.frames,50);assert.equal(right.frames,50);
  assertLoopPair(left,[20,49]);assertLoopPair(right,[0,30]);
  assert.equal(left.tag['sample.end'],50);assert.equal(right.tag['sample.end'],50);
});

// Synthetic PCM with distinct frame/channel values. This uses the real WAV
// writer and checks the actual data bytes, not just the reported Chop range.
function exactPcmFixture(frames,rate,channels){
  const pcm=new Uint8Array(frames*channels*2),view=new DataView(pcm.buffer);
  for(let frame=0;frame<frames;frame++)for(let channel=0;channel<channels;channel++)
    view.setInt16((frame*channels+channel)*2,(frame*997+channel*71)%65536-32768,true);
  return{pcm,buffer:s16PcmToAudioBuffer(pcm,{sampleRate:rate,channels})};
}
for(const [rate,channels,cuts]of [
  [46875,2,[0,7,15,32]],
  [32000,1,[0,1001,1002,2007,2010]],
  [32001,2,[0,127,253,254,260]],
  [26250,2,[0,1,2,15,16]],
  [46875,1,[0,1]]
])test('Chop preserves every PCM frame and exclusive integer boundaries at '+rate+' Hz / '+cuts.join(','),async()=>{
  const length=cuts.at(-1),{pcm,buffer}=exactPcmFixture(length,rate,channels);
  const metadata={...metadataFixture(),'sound.loopstart':0,'sound.loopend':length-1,'sample.end':length};
  const outputs=await renderChopWavs(buffer,cuts,{metadata,playmode:'loop'});
  const expectedFrames=cuts.slice(1).map((end,i)=>end-cuts[i]);
  assert.deepEqual(outputs.map(x=>x.frames),expectedFrames);
  assert.deepEqual(outputs.map(x=>x.buffer.length),expectedFrames);
  const actual=[];
  for(let i=0;i<outputs.length;i++){
    const {frames,tag,standard,roundTrip}=await readEditedWav(outputs[i].blob);
    const expected=expectedFrames[i];
    assert.equal(frames,expected);
    assert.equal(roundTrip.channels,channels);
    assert.equal(roundTrip.samplerate,rate);
    assert.deepEqual(roundTrip.data,pcm.slice(cuts[i]*channels*2,cuts[i+1]*channels*2));
    assertLoopPair({frames,tag,standard,roundTrip},expected>1?[0,expected-1]:null);
    assert.equal(tag['sample.start'],-1);
    assert.equal(tag['sample.end'],expected);
    assert.equal(outputs[i].epStorage.frames,expected);
    actual.push(roundTrip.data);
  }
  assert.deepEqual(Buffer.concat(actual),Buffer.from(pcm));
});

test('Chop rebases partial loop, sample and region boundaries against the same exact retained PCM',async()=>{
  const {pcm,buffer}=exactPcmFixture(32,46875,2);
  const metadata={...metadataFixture(),'sound.loopstart':5,'sound.loopend':16,
    'sample.start':2,'sample.end':29,regions:[{'sample.start':6,'sample.end':16,label:'across cuts'}]};
  const outputs=await renderChopWavs(buffer,[0,7,15,32],{metadata,playmode:'loop'});
  const waves=await Promise.all(outputs.map(x=>readEditedWav(x.blob)));
  const expected=[[5,6],[0,7],[0,1]];
  for(let i=0;i<waves.length;i++)assertLoopPair(waves[i],expected[i]);
  assert.deepEqual(waves.map(x=>x.tag['sample.start']),[2,0,0]);
  assert.deepEqual(waves.map(x=>x.tag['sample.end']),[7,8,14]);
  assert.deepEqual(waves.map(x=>x.tag.regions.map(r=>[r['sample.start'],r['sample.end']])),[[[6,7]],[[0,8]],[[0,1]]]);
  assert.deepEqual(Buffer.concat(waves.map(x=>x.roundTrip.data)),Buffer.from(pcm));
});

test('ordinary waveform selections keep seconds-based floor/ceil crop behavior',async()=>{
  const {pcm,buffer}=exactPcmFixture(10,10000,1);
  const out=await renderWaveformEdit(buffer,{start:.000125,end:.000675});
  const wave=await readEditedWav(out.blob);
  assert.equal(wave.frames,6);
  assert.deepEqual(wave.roundTrip.data,pcm.slice(2,14));
});

test('an explicit exact frame range rejects missing, fractional, reversed and out-of-buffer bounds',async()=>{
  const {buffer}=exactPcmFixture(10,1000,1);
  for(const frameRange of [
    {startFrame:0}, {endFrame:5}, {startFrame:-1,endFrame:4},
    {startFrame:1.5,endFrame:4}, {startFrame:5,endFrame:5},
    {startFrame:6,endFrame:5}, {startFrame:0,endFrame:11}
  ])await assert.rejects(()=>renderWaveformEdit(buffer,{frameRange}),/Invalid waveform frame range/);
});

test('waveform edit preserves source EP playmode and pitch when metadata is supplied',async()=>{
  const buffer=make(100,1,100);
  const edited=await renderWaveformEdit(buffer,{
    start:.1,end:.9,metadata:{'sound.playmode':'loop','sound.pitch':5,'time.mode':'free'},referenceModuleProvider
  });
  assert.equal(edited.metadata['sound.playmode'],'loop');
  assert.equal(edited.metadata['sound.pitch'],5);
  assert.equal(edited.metadata['time.mode'],'free');
});

test('waveform editor browser modules pass Node syntax checks',async()=>{
  const{execFileSync}=await import('node:child_process');
  const{fileURLToPath}=await import('node:url');
  for(const relative of [
    '../js/waveform-editor.js','../js/shared-waveform-editor.js','../js/audio/audioEngine.js',
    '../js/audio/waveform-editor.js','../js/audio/waveformModel.js','../js/audio/chopEngine.js',
    '../js/audio/chop.js','../js/ep133/ui/sampleWaveformController.js','../js/ep133/sampleWaveformBootstrap.js','../js/app.js'
  ]){
    execFileSync(process.execPath,['--check',fileURLToPath(new URL(relative,import.meta.url))],{stdio:'pipe'});
  }
});

test('SpeedUpperCut and My EP compose one shared waveform/chop editor without duplicating transient analysis',async()=>{
  const fs=await import('node:fs/promises');
  const [wrapper,shared,model,chop,controller]=await Promise.all([
    fs.readFile(new URL('../js/waveform-editor.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/shared-waveform-editor.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/audio/waveformModel.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/audio/chopEngine.js',import.meta.url),'utf8'),
    fs.readFile(new URL('../js/ep133/ui/sampleWaveformController.js',import.meta.url),'utf8')
  ]);
  assert.match(wrapper,/openSharedWaveformEditor/);
  assert.match(shared,/createWaveformModel/);
  assert.match(shared,/renderChopWavs/);
  assert.match(model,/detectTransientChopCuts/);
  assert.match(controller,/openSharedWaveformEditor/);
  assert.doesNotMatch(shared,/rmsWindowMs|baselineMs|attackBacktrackRatio/);
  assert.match(chop,/rmsWindowMs:20/);
});
