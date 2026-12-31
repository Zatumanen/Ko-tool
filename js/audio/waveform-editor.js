import{
  EP_OUTPUT_BIT_DEPTH,buildSpeedUppercutMetadata,measureEpStorage,quantizeBuffer
}from './processor.js?v=20261001-1';
import{encodeReferenceEpWav}from './audioEngine.js?v=20261001-1';

const finite=value=>Number.isFinite(Number(value))?Number(value):0;
const clamp=(value,min,max)=>Math.max(min,Math.min(max,value));
const POSITION_KEYS=new Set(['sample.start','sample.end']);
const LOOP_START='sound.loopstart',LOOP_END='sound.loopend';
const PRESERVED_METADATA_KEYS=new Set([
  'sound.loopstart','sound.loopend','sound.playmode','sound.rootnote','sound.bpm','sound.pitch',
  'sound.pan','sound.amplitude','sound.bars','envelope.attack','envelope.release','time.mode',
  'sample.start','sample.end','sample.mode','regions'
]);
const makeBuffer=(length,sampleRate,channels)=>{
  if(typeof AudioBuffer==='undefined')throw new Error('AudioBuffer is unavailable.');
  return new AudioBuffer({length:Math.max(1,Math.floor(length)),sampleRate,numberOfChannels:channels});
};

export function clampWaveformSelection(buffer,start=0,end=null){
  const duration=Math.max(0,finite(buffer?.duration)||(
    finite(buffer?.length)&&finite(buffer?.sampleRate)>0?finite(buffer.length)/finite(buffer.sampleRate):0
  ));
  let a=Math.max(0,Math.min(duration,finite(start)));
  let b=end==null?duration:Math.max(0,Math.min(duration,finite(end)));
  if(b<a)[a,b]=[b,a];
  const min=duration>0?Math.min(duration,1/Math.max(1,finite(buffer?.sampleRate)||1)):0;
  if(duration>0&&b-a<min)b=Math.min(duration,a+min);
  if(duration>0&&b<=a){a=Math.max(0,duration-min);b=duration;}
  return{start:a,end:b,duration:b-a,totalDuration:duration};
}

const selectionFrameRange=(buffer,selection)=>{
  const startFrame=Math.max(0,Math.min(buffer.length-1,Math.floor(selection.start*buffer.sampleRate)));
  const endFrame=Math.max(startFrame+1,Math.min(buffer.length,Math.ceil(selection.end*buffer.sampleRate)));
  return{startFrame,endFrame};
};

const copyAudioBufferFrames=(buffer,{startFrame,endFrame})=>{
  const out=makeBuffer(endFrame-startFrame,buffer.sampleRate,buffer.numberOfChannels);
  for(let channel=0;channel<buffer.numberOfChannels;channel++)
    out.getChannelData(channel).set(buffer.getChannelData(channel).subarray(startFrame,endFrame));
  return out;
};

export function cropAudioBuffer(buffer,start=0,end=null){
  if(!buffer?.getChannelData||!buffer?.sampleRate||!buffer?.numberOfChannels)throw new Error('Invalid audio buffer.');
  const selection=clampWaveformSelection(buffer,start,end);
  return copyAudioBufferFrames(buffer,selectionFrameRange(buffer,selection));
}

const requireExactFrameRange=(buffer,range)=>{
  const {startFrame,endFrame}=range??{};
  if(!buffer?.getChannelData||!buffer?.sampleRate||!buffer?.numberOfChannels||
    !Number.isSafeInteger(buffer.length)||!Number.isSafeInteger(startFrame)||!Number.isSafeInteger(endFrame)||
    startFrame<0||endFrame<=startFrame||endFrame>buffer.length)throw new Error('Invalid waveform frame range.');
  return{startFrame,endFrame};
};

export function audioBufferPeak(buffer){
  let peak=0;
  if(!buffer?.getChannelData)return peak;
  for(let channel=0;channel<buffer.numberOfChannels;channel++){
    const data=buffer.getChannelData(channel);
    for(let index=0;index<data.length;index++)peak=Math.max(peak,Math.abs(data[index]));
  }
  return peak;
}

export function gainDbToLinear(db=0){return 10**(finite(db)/20);}

export function applyGainToAudioBuffer(buffer,gainDb=0){
  if(!buffer?.getChannelData)throw new Error('Invalid audio buffer.');
  const gain=gainDbToLinear(gainDb);
  const out=makeBuffer(buffer.length,buffer.sampleRate,buffer.numberOfChannels);
  for(let channel=0;channel<buffer.numberOfChannels;channel++){
    const source=buffer.getChannelData(channel),target=out.getChannelData(channel);
    for(let index=0;index<source.length;index++)target[index]=source[index]*gain;
  }
  return out;
}

export function normalizeAudioBufferPeak(buffer,targetPeak=1){
  if(!buffer?.getChannelData)throw new Error('Invalid audio buffer.');
  const peak=audioBufferPeak(buffer),target=Math.max(0,Math.min(1,finite(targetPeak)||1)),gain=peak>0?target/peak:1;
  const out=makeBuffer(buffer.length,buffer.sampleRate,buffer.numberOfChannels);
  for(let channel=0;channel<buffer.numberOfChannels;channel++){
    const source=buffer.getChannelData(channel),targetData=out.getChannelData(channel);
    for(let index=0;index<source.length;index++)targetData[index]=source[index]*gain;
  }
  return out;
}

export function buildWaveformPeaks(buffer,{start=0,end=null,bins=512}={}){
  if(!buffer?.getChannelData||!buffer?.sampleRate)return[];
  const selection=clampWaveformSelection(buffer,start,end);
  const first=Math.max(0,Math.floor(selection.start*buffer.sampleRate));
  const last=Math.min(buffer.length,Math.max(first+1,Math.ceil(selection.end*buffer.sampleRate)));
  const count=Math.max(1,Math.floor(finite(bins)||512));
  const channels=Array.from({length:buffer.numberOfChannels},(_,index)=>buffer.getChannelData(index));
  const peaks=new Array(count);
  for(let bin=0;bin<count;bin++){
    const from=first+Math.floor((last-first)*bin/count);
    const to=Math.max(from+1,first+Math.floor((last-first)*(bin+1)/count));
    let min=0,max=0;
    for(let frame=from;frame<to&&frame<last;frame++){
      let sample=0;
      for(const channel of channels)sample+=channel[frame]||0;
      sample/=Math.max(1,channels.length);
      if(sample<min)min=sample;if(sample>max)max=sample;
    }
    peaks[bin]={min,max};
  }
  return peaks;
}

const adjustPosition=(value,firstFrame,outputFrames,{allowNegative=false,end=false}={})=>{
  const number=Number(value);
  if(!Number.isFinite(number))return value;
  // The documented trim-end sentinel is not a frame at position zero.
  if(end&&number===-1&&(typeof value==='number'||typeof value==='string'))return value;
  if(allowNegative&&number<0)return number;
  const max=end?outputFrames:Math.max(0,outputFrames-1);
  return clamp(Math.round(number)-firstFrame,0,max);
};

const loopIndex=value=>{
  if(typeof value==='string'&&/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))value=Number(value);
  return Number.isSafeInteger(value)&&value>=0&&value<=0x7fffffff?value:null;
};

// The WAV encoder writes these two metadata fields directly as standard
// SMPL positions (inclusive). Sample and region end offsets remain exclusive.
// Intersect the complete loop with the retained PCM, then rebase the pair.
const adjustLoopPair=(source,firstFrame,lastFrame,outputFrames)=>{
  if(!Object.hasOwn(source,LOOP_START)||!Object.hasOwn(source,LOOP_END))return null;
  const start=loopIndex(source[LOOP_START]),end=loopIndex(source[LOOP_END]);
  if(start===null||end===null||end<=start)return null;
  const first=Math.max(start,firstFrame)-firstFrame;
  const last=Math.min(end,lastFrame-1,firstFrame+outputFrames-1)-firstFrame;
  return last>first?[first,last]:null;
};

const adjustRegions=(regions,firstFrame,lastFrame,outputFrames)=>{
  if(!Array.isArray(regions))return regions;
  const adjusted=[];
  for(const region of regions){
    if(!region||typeof region!=='object'){adjusted.push(region);continue;}
    const rawStart=Number(region['sample.start']),rawEnd=Number(region['sample.end']);
    if(Number.isFinite(rawStart)&&Number.isFinite(rawEnd)){
      if(rawEnd<=firstFrame||rawStart>=lastFrame)continue;
      adjusted.push({
        ...region,
        'sample.start':clamp(Math.round(rawStart)-firstFrame,0,Math.max(0,outputFrames-1)),
        'sample.end':clamp(Math.round(rawEnd)-firstFrame,0,outputFrames)
      });
    }else adjusted.push({...region});
  }
  return adjusted;
};

function prepareMetadataForFrames(metadata,{startFrame:firstFrame,endFrame:lastFrame},outputFrames,{playmode=null}={}){
  const source=metadata&&typeof metadata==='object'?metadata:{};
  const frames=Math.max(1,Number(outputFrames)||lastFrame-firstFrame);
  const loop=adjustLoopPair(source,firstFrame,lastFrame,frames);
  const out={};
  for(const key of PRESERVED_METADATA_KEYS){
    if(!Object.prototype.hasOwnProperty.call(source,key))continue;
    const value=source[key];
    if(key===LOOP_START||key===LOOP_END){
      if(loop)out[key]=loop[key===LOOP_START?0:1];
    }else if(key==='regions')out[key]=adjustRegions(value,firstFrame,lastFrame,frames);
    else if(POSITION_KEYS.has(key))out[key]=adjustPosition(value,firstFrame,frames,{
      allowNegative:key==='sample.start',end:key==='sample.end'
    });
    else out[key]=value;
  }
  const mode=playmode||source['sound.playmode'];
  if(mode!=null&&String(mode))out['sound.playmode']=String(mode);
  return out;
}

export function prepareWaveformEditMetadata(metadata,buffer,selection,outputFrames,options={}){
  return prepareMetadataForFrames(metadata,selectionFrameRange(buffer,selection),outputFrames,options);
}

export async function renderWaveformEdit(buffer,{
  start=0,end=null,frameRange=null,gainDb=0,normalize=false,playmode=null,metadata=null,referenceModuleProvider=null
}={}){
  // Chop already owns exact, end-exclusive frame indices. Converting those to
  // seconds and back through floor/ceil can duplicate samples at a cut.
  const exactRange=frameRange===null?null:requireExactFrameRange(buffer,frameRange);
  const selection=exactRange
    ?{start:exactRange.startFrame/buffer.sampleRate,end:exactRange.endFrame/buffer.sampleRate}
    :clampWaveformSelection(buffer,start,end);
  let edited=exactRange?copyAudioBufferFrames(buffer,exactRange):cropAudioBuffer(buffer,selection.start,selection.end);
  if(finite(gainDb)!==0)edited=applyGainToAudioBuffer(edited,gainDb);
  if(normalize)edited=normalizeAudioBufferPeak(edited,1);
  edited=await quantizeBuffer(edited,EP_OUTPUT_BIT_DEPTH);
  const sourceMetadata=metadata&&typeof metadata==='object'
    ?metadata
    :buildSpeedUppercutMetadata(playmode||'oneshot');
  const resolvedMetadata=prepareMetadataForFrames(
    sourceMetadata,exactRange||selectionFrameRange(buffer,selection),edited.length,{playmode:playmode||sourceMetadata['sound.playmode']||'oneshot'}
  );
  const blob=await encodeReferenceEpWav(edited,{
    name:'waveform-edit.wav',metadata:resolvedMetadata,moduleProvider:referenceModuleProvider
  });
  return{
    buffer:edited,blob,metadata:Object.freeze({...resolvedMetadata}),epStorage:measureEpStorage(edited),
    edit:Object.freeze({start:selection.start,end:selection.end,gainDb:finite(gainDb),normalize:!!normalize})
  };
}
