import{getReferenceAudioModule,resampleReferenceAudioData,createReferenceWav}from '../audio/audioEngine.js?v=20261001-1';
import{readAiff,readCompressedRate,readFlacStreamInfo}from '../audio/independent/containers.js?v=20261204-1';
import{readWavSamplerMetadata}from '../audio/independent/wav.js?v=20261204-1';
import{assertAudioFrameBudget,assertAudioInputSize,readAudioFile}from '../audio/inputLimits.js';

const DEFAULT_SAMPLE_RATE=46875;
const DEVICE_AUDIO_FORMAT='s16';

export function assertEpSampleRate(rate,label='sample rate'){
  if(!Number.isInteger(rate)||rate<3000||rate>768000)
    throw new Error('Invalid '+label+'.');
  return rate;
}

// Device descriptors can advertise a lower bound below the application's
// accepted source/FILE output rates. Validate bounds separately, and validate
// the selected result with assertEpSampleRate before any conversion.
function assertEpRateBound(rate,label){
  if(!Number.isInteger(rate)||rate<1||rate>768000)throw new Error('Invalid '+label+'.');
  return rate;
}

function matchesPcmS16Descriptor(descriptor,channels){
  const advertisedChannels=descriptor?.channels;
  const validChannels=Array.isArray(advertisedChannels)&&advertisedChannels.length>0&&
    [...advertisedChannels].every(value=>Number.isSafeInteger(value)&&value>0);
  if(validChannels&&!advertisedChannels.includes(channels))return false;
  const encoding=descriptor?.format;
  const encodings=Array.isArray(encoding)?[...encoding]:[encoding];
  if(!encodings.length||encodings.some(value=>typeof value!=='string'||!value.trim()))
    throw new Error('Invalid EP sample rate format descriptor.');
  if(!encodings.includes(DEVICE_AUDIO_FORMAT))return false;
  if(!validChannels)throw new Error('Invalid EP sample rate channel descriptor.');
  return true;
}

export function getTargetSampleRate(audioMeta,formats=[],fallback=DEFAULT_SAMPLE_RATE){
  const sourceRate=assertEpSampleRate(audioMeta?.sample_rate,'source sample rate');
  const supported=(Array.isArray(formats)?formats:[])
    .filter(group=>group?.type==='pcm')
    .flatMap(group=>Array.isArray(group.formats)?group.formats:[])
    .find(format=>matchesPcmS16Descriptor(format,audioMeta?.channels));
  if(supported&&Object.hasOwn(supported,'samplerate.range')){
    const range=supported['samplerate.range'];
    if(!Array.isArray(range)||range.length!==2)throw new Error('Invalid EP sample rate range.');
    const min=assertEpRateBound(range[0],'EP sample rate range minimum');
    const max=assertEpRateBound(range[1],'EP sample rate range maximum');
    if(min>max)throw new Error('Invalid EP sample rate range.');
    if(sourceRate<min)throw new Error('Source sample rate is below the EP sample rate range.');
    return assertEpSampleRate(Math.min(sourceRate,max),'EP target sample rate');
  }
  if(supported&&Object.hasOwn(supported,'samplerate.native'))
    return Math.min(sourceRate,assertEpSampleRate(supported['samplerate.native'],'EP native sample rate'));
  if(supported&&Object.hasOwn(supported,'samplerate'))
    throw new Error('Invalid EP sample rate descriptor.');
  return assertEpSampleRate(fallback,'fallback sample rate');
}

function readAscii(view,offset,length){let s='';for(let i=0;i<length;i++)s+=String.fromCharCode(view.getUint8(offset+i));return s;}

export function parseWavAudioMeta(bytes){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(view.byteLength<4||readAscii(view,0,4)!=='RIFF')return null;
  if(view.byteLength<12||readAscii(view,8,4)!=='WAVE')throw new Error('Invalid RIFF/WAVE header.');
  if(view.getUint32(4,true)+8!==view.byteLength)throw new Error('Malformed RIFF/WAVE length.');

  let offset=12,fmt=null,dataOffset=-1,dataSize=0,frameSize=0;
  while(offset<view.byteLength){
    if(offset+8>view.byteLength)throw new Error('Truncated RIFF chunk header.');
    const id=readAscii(view,offset,4),size=view.getUint32(offset+4,true);
    const start=offset+8,next=start+size+(size&1);
    if(next>view.byteLength)throw new Error('Truncated RIFF chunk.');
    if(id==='fmt '){
      if(fmt||size<16)throw new Error('Duplicate or incomplete WAV format chunk.');
      const format=view.getUint16(start,true),channels=view.getUint16(start+2,true);
      const rate=view.getUint32(start+4,true),bits=view.getUint16(start+14,true);
      if(!channels||!rate)throw new Error('Invalid WAV channels or sample rate.');
      // WAVE_FORMAT_EXTENSIBLE can carry a PCM or IEEE float subtype. Leave
      // supported non-PCM formats to the decoder after checking their bounds.
      let subtype=format,layoutFormat=format;
      if(format===0xfffe){
        if(size<40||view.getUint16(start+16,true)<22||18+view.getUint16(start+16,true)>size)
          throw new Error('Incomplete extensible WAV format chunk.');
        const tag=view.getUint32(start+24,true);
        const guidA=view.getUint32(start+28,true),guidB=view.getUint32(start+32,true),guidC=view.getUint32(start+36,true);
        const standard=guidA===0x00100000&&guidB===0xaa000080&&guidC===0x719b3800;
        // Chromium also decodes the Ambisonic PCM/float GUIDs. Validate their
        // frames here while leaving channel interpretation to the browser.
        const ambisonic=guidA===0x11d30721&&guidB===0xc1c84486&&guidC===0x000000ca;
        subtype=standard?tag:null;
        layoutFormat=ambisonic?tag:subtype;
      }
      if(layoutFormat===1||layoutFormat===3){
        frameSize=channels*Math.ceil(bits/8);
        if(!bits||(layoutFormat===3&&bits!==32&&bits!==64)||view.getUint16(start+12,true)!==frameSize||view.getUint32(start+8,true)!==rate*frameSize)
          throw new Error('Invalid WAV PCM frame layout: sample width, block alignment or byte rate.');
      }
      fmt={format,subtype,channels,rate,bits,frameSize};
    }
    if(id==='data'){
      if(!fmt||dataOffset>=0||!size)throw new Error('Invalid, duplicate or empty WAV data chunk.');
      if(frameSize&&size%frameSize!==0)throw new Error('Incomplete WAV PCM frame.');
      dataOffset=start;
      dataSize=size;
    }
    offset=next;
  }
  if(!fmt||dataOffset<0)throw new Error('WAV format or data chunk is missing.');
  return{...fmt,dataOffset,dataSize};
}

function parseKo2Metadata(bytes,{strictRepitch=false}={}){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(view.byteLength<12||readAscii(view,0,4)!=='RIFF'||readAscii(view,8,4)!=='WAVE')return null;
  if(view.getUint32(4,true)+8!==view.byteLength)throw new Error('Malformed RIFF/WAVE length.');
  let metadata=null;
  for(let offset=12;offset<view.byteLength;){
    if(offset+8>view.byteLength)throw new Error('Truncated RIFF chunk header.');
    const id=readAscii(view,offset,4),size=view.getUint32(offset+4,true);
    const start=offset+8,end=start+size,next=end+(size&1);
    if(next>view.byteLength)throw new Error('Truncated RIFF chunk.');
    offset=next;
    if(id!=='LIST')continue;
    if(size<4){
      if(strictRepitch)throw new Error('Malformed WAV LIST chunk.');
      continue;
    }
    if(readAscii(view,start,4)!=='INFO')continue;
    if(strictRepitch&&size<12)throw new Error('Malformed Teenage Engineering metadata length.');
    for(let entry=start+4;entry<end;){
      if(entry+8>end)throw new Error('Truncated WAV INFO entry (metadata length).');
      const tag=readAscii(view,entry,4),length=view.getUint32(entry+4,true);
      const payload=entry+8,payloadEnd=payload+length;
      if(payloadEnd>end)throw new Error('WAV INFO entry extends past its LIST chunk (metadata length).');
      // Some writers use the parent pad for the final odd entry. It is
      // alignment only and is never part of the declared JSON payload.
      entry=payloadEnd===end?end:payloadEnd+(length&1);
      if(tag!=='TNGE')continue;
      if(metadata||!length||length>256*1024)
        throw new Error('Invalid WAV TNGE metadata size or duplicate entry (metadata length).');
      const json=bytes.subarray(payload,payloadEnd);
      const terminator=json.indexOf(0);
      // The legacy direct reader intentionally tolerates bytes after
      // the terminator. Do not expand that tolerance to x2 admission.
      if(strictRepitch&&terminator>=0&&json.subarray(terminator).some(byte=>byte!==0))
        throw new Error('Malformed Teenage Engineering metadata padding.');
      try{
        metadata=JSON.parse(new TextDecoder('utf-8',{fatal:true})
          .decode(terminator<0?json:json.subarray(0,terminator)));
        if(!metadata||typeof metadata!=='object'||Array.isArray(metadata))throw new Error();
      }catch{
        throw new Error('Invalid embedded Teenage Engineering metadata JSON.');
      }
    }
  }
  return metadata;
}

const MAX_SAMPLE_OFFSET=0x7fffffff;
const PROTOTYPE_KEYS=new Set(['__proto__','constructor','prototype']);
const own=(object,key)=>Object.hasOwn(object??{},key)?object[key]:undefined;

function metadataNumber(value){
  if(typeof value==='string'&&/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))
    value=Number(value);
  return typeof value==='number'&&Number.isFinite(value)?value:undefined;
}

function boundedNumber(value,min,max,integer=false){
  const number=metadataNumber(value);
  if(number===undefined||number<min||number>max||(integer&&!Number.isSafeInteger(number)))
    return undefined;
  return number;
}

const NUMBER_FIELDS=new Map([
  ['sound.rootnote',[1,127,true]],
  ['sound.bpm',[60,180]],
  ['sound.pitch',[-12,12]],
  ['sound.pan',[-16,16]],
  ['sound.amplitude',[0,200]],
  ['envelope.attack',[0,255]],
  ['envelope.release',[0,255]],
  ['sample.start',[-1,MAX_SAMPLE_OFFSET,true]],
  ['sample.end',[-1,MAX_SAMPLE_OFFSET,true]]
]);
const LOOP_START='sound.loopstart';
const LOOP_END='sound.loopend';

function loopPair(start,end){
  const first=boundedNumber(start,0,MAX_SAMPLE_OFFSET,true);
  const last=boundedNumber(end,0,MAX_SAMPLE_OFFSET,true);
  return first!==undefined&&last!==undefined&&last>first?[first,last]:null;
}

function supportedMode(value,max){
  return typeof value==='string'?value.trim().length>0:
    Number.isInteger(value)&&value>=0&&value<=max;
}

function cleanTeenageMetadata(metadata){
  const pair=loopPair(own(metadata,LOOP_START),own(metadata,LOOP_END));
  return Object.fromEntries(Object.entries(metadata??{}).filter(([key,value])=>{
    if(PROTOTYPE_KEYS.has(key))return false;
    if(key===LOOP_START||key===LOOP_END)return pair!==null;
    const range=NUMBER_FIELDS.get(key);
    if(range)return boundedNumber(value,...range)!==undefined;
    if(key==='sound.playmode')return supportedMode(value,3);
    if(key==='time.mode')return supportedMode(value,2);
    if(key==='regions')return Array.isArray(value);
    return true;
  }));
}

export function prepareTeenageMetadata(audioMeta,targetSampleRate,outputFrames=Infinity){
  const extra=own(audioMeta,'extra');
  const json=own(extra,'json');
  let metadata={};
  if(typeof json==='string'&&json){
    let parsed;
    try{parsed=JSON.parse(json);}
    catch(error){throw new Error('Invalid embedded Teenage Engineering metadata JSON: '+String(error?.message||error));}
    if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))metadata=cleanTeenageMetadata(parsed);
  }
  const sourceRate=metadataNumber(own(audioMeta,'sample_rate'));
  const scale=sourceRate>0&&Number.isFinite(targetSampleRate)&&targetSampleRate>0
    ?targetSampleRate/sourceRate:1;
  const sourceLoop=loopPair(own(extra,'loop_start'),own(extra,'loop_end'));
  if(sourceLoop){
    const [start,scaledEnd]=sourceLoop.map(frame=>Math.floor(frame*scale));
    // The converter can emit fewer frames than the nominal rate ratio.
    // Only standard SMPL coordinates are translated; leave embedded tags alone.
    const end=Math.min(scaledEnd,outputFrames-1);
    if(loopPair(start,end)){
      metadata[LOOP_START]=start;
      metadata[LOOP_END]=end;
    }
  }
  const root=own(extra,'midi_root_note');
  const bpm=own(extra,'bpm');
  if(boundedNumber(root,1,127,true)!==undefined)metadata['sound.rootnote']=root;
  if(boundedNumber(bpm,60,180)!==undefined)metadata['sound.bpm']=bpm;
  return metadata;
}

// SMPL end is an inclusive source-frame index. Discard the pair (not the
// other sampler metadata) before translating it to the destination rate.
function boundedWavSamplerMetadata(bytes,tagged,wav){
  const extra=readWavSamplerMetadata(bytes,tagged);
  if(wav.frameSize&&extra.loop_end>=wav.dataSize/wav.frameSize){
    delete extra.loop_start;
    delete extra.loop_end;
  }
  return extra;
}

export function inspectEpReadyWav(bytes,{formats=[],targetSampleRate=null,maxDurationSeconds=Infinity}={}){
  if(targetSampleRate!=null)assertEpSampleRate(targetSampleRate,'target sample rate');
  const source=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes||[]);
  const wav=parseWavAudioMeta(source);
  if(!wav||wav.format!==1||wav.bits!==16||wav.channels<1||wav.channels>2||!(wav.rate>0)||!(wav.dataSize>0))
    return null;
  assertEpSampleRate(wav.rate,'source sample rate');
  const target=targetSampleRate??getTargetSampleRate({channels:wav.channels,sample_rate:wav.rate},formats);
  const frames=Math.floor(wav.dataSize/(wav.channels*2));
  if(frames>wav.rate*maxDurationSeconds)throw new Error('Maximum EP-series sample length is '+maxDurationSeconds+' seconds.');
  const audioMeta={
    channels:wav.channels,
    sample_rate:wav.rate,
    container:'WAV',
    format:DEVICE_AUDIO_FORMAT,
    bits:16,
    length:frames/wav.rate,
    extra:{
      data_start:wav.dataOffset,
      data_end:wav.dataOffset+wav.dataSize,
      json:''
    }
  };
  const embedded=parseKo2Metadata(source);
  if(audioMeta.sample_rate!==target)return null;
  // Standard WAV chunks may describe the sampler properties even when TNGE
  // only describes pitch/playmode. Never let a partial tag discard a valid
  // standard field. Direct import keeps explicit TNGE precedence.
  const standard=boundedWavSamplerMetadata(source,null,wav);
  const supplemental=prepareTeenageMetadata({
    sample_rate:wav.rate,extra:standard
  },target,frames);
  if(embedded){
    audioMeta.extra.json=JSON.stringify(embedded);
    // A documented negative loop sentinel means absence, not permission to
    // recreate the loop from a different chunk. Treat the pair atomically.
    if(metadataNumber(own(embedded,LOOP_START))===-1||
       metadataNumber(own(embedded,LOOP_END))===-1){
      delete supplemental[LOOP_START];
      delete supplemental[LOOP_END];
    }
  }else Object.assign(audioMeta.extra,standard);
  return{
    data:source.slice(wav.dataOffset,wav.dataOffset+wav.dataSize),
    channels:audioMeta.channels,
    samplerate:target,
    format:DEVICE_AUDIO_FORMAT,
    metadata:{...supplemental,...prepareTeenageMetadata(audioMeta,target)},
    audioMeta
  };
}

async function decode(bytes,sourceRate,hasPcmLayout){
  assertAudioInputSize(bytes.byteLength,{webAudio:!hasPcmLayout});
  const C=window.AudioContext||window.webkitAudioContext;
  if(!C)throw new Error('Web Audio API is not supported by this browser.');
  const options=Number.isFinite(sourceRate)&&sourceRate>0?{sampleRate:sourceRate}:undefined;
  const ctx=new C(options);
  try{return await ctx.decodeAudioData(bytes.slice().buffer);}
  finally{try{await ctx.close();}catch{}}
}

function flattenAudioBuffer(buffer){
  const channels=Math.min(2,buffer.numberOfChannels);
  const frames=buffer.length;
  const out=new Float32Array(frames*channels);
  const data=Array.from({length:channels},(_,channel)=>buffer.getChannelData(channel));
  let offset=0;
  for(let frame=0;frame<frames;frame++)for(let channel=0;channel<channels;channel++)out[offset++]=data[channel][frame];
  return{data:out,channels};
}

export async function prepareEp133Sample(file,{formats=[],targetSampleRate=null,onProgress,now=()=>performance.now()}={}){
  if(!file)throw new Error('No audio file supplied.');
  if(targetSampleRate!=null)assertEpSampleRate(targetSampleRate,'target sample rate');
  const name=String(file.name||'sample.wav');
  if(!/\.(wav|aif|aiff|aifc|mp3|aac|ogg|flac|m4a)$/i.test(name)&&!String(file.type||'').startsWith('audio/'))throw new Error('Unsupported audio file.');
  const start=now();
  const bytes=new Uint8Array(await readAudioFile(file));
  const readEnd=now();
  const ready=inspectEpReadyWav(bytes,{formats,targetSampleRate,maxDurationSeconds:40});
  if(ready){
    onProgress?.(100,{status:'ready',fastPath:true});
    const{audioMeta,...prepared}=ready;
    return {...prepared,preparationTiming:{path:"direct",sourceHz:prepared.samplerate,targetHz:prepared.samplerate,
      readMs:readEnd-start,inspectMs:now()-readEnd,decodeMs:0,resampleMs:0}};
  }
  const wav=parseWavAudioMeta(bytes);
  const aiff=wav?null:readAiff(bytes);
  const flac=wav||aiff?null:readFlacStreamInfo(bytes);
  const sourceRate=wav?.rate??aiff?.rate??flac?.rate??readCompressedRate(bytes);
  if(!sourceRate)throw new Error('Could not read audio metadata.');
  assertEpSampleRate(sourceRate,'source sample rate');
  const validateLength=(frames,rate)=>{
    if(frames>rate*40)throw new Error('Maximum EP-series sample length is 40 seconds.');
  };
  const headerChannels=wav?.channels??aiff?.channels??flac?.channels;
  if(headerChannels&&headerChannels>2)throw new Error('EP-series samples must be mono or stereo.');
  const selectRate=channels=>targetSampleRate??getTargetSampleRate({channels,sample_rate:sourceRate},formats);
  let target=headerChannels?selectRate(headerChannels):targetSampleRate;
  if(wav?.frameSize)validateLength(wav.dataSize/wav.frameSize,sourceRate);
  if(aiff)validateLength(aiff.frames,sourceRate);
  if(flac?.frames)validateLength(flac.frames,sourceRate);
  const extra=wav?boundedWavSamplerMetadata(bytes,parseKo2Metadata(bytes),wav):{};
  let inputData=bytes,channels=headerChannels;
  const inputFormat=aiff?'aiff':'pcm';
  const inspectEnd=now();
  if(!aiff){
    onProgress?.(0,{status:'decoding'});
    const decoded=await decode(bytes,sourceRate,Boolean(wav?.frameSize));
    validateLength(decoded.length,decoded.sampleRate);
    if(decoded.numberOfChannels>2)throw new Error('EP-series samples must be mono or stereo.');
    if(target==null||decoded.numberOfChannels!==headerChannels)target=selectRate(decoded.numberOfChannels);
    assertAudioFrameBudget(decoded.length,decoded.numberOfChannels);
    const flattened=flattenAudioBuffer(decoded);
    inputData=flattened.data.buffer;
    channels=flattened.channels;
  }
  const decodeEnd=now();
  const audioMeta={channels,sample_rate:sourceRate,extra};
  onProgress?.(35,{status:'resampling'});
  const output=await resampleReferenceAudioData(inputData,{sourceSampleRate:sourceRate,targetSampleRate:target,inputFormat,outputFormat:'pcm',bitDepth:16,channels});
  const data=output instanceof Uint8Array?output:new Uint8Array(output.buffer||output);
  onProgress?.(80,{status:'encoding'});
  onProgress?.(100,{status:'ready'});
  return{data,channels,samplerate:target,format:DEVICE_AUDIO_FORMAT,metadata:prepareTeenageMetadata(audioMeta,target,data.byteLength/(2*channels)),
    preparationTiming:{path:"conversion",sourceHz:sourceRate,targetHz:target,readMs:readEnd-start,
      inspectMs:inspectEnd-readEnd,decodeMs:decodeEnd-inspectEnd,resampleMs:now()-decodeEnd}};
}
export {parseKo2Metadata};

export const EP133_SAMPLE_RATE=DEFAULT_SAMPLE_RATE;
export const EP133_AUDIO_FORMAT=DEVICE_AUDIO_FORMAT;

const DOWNLOAD_TE_METADATA_KEYS=[
  'sound.loopstart','sound.loopend','sound.playmode','sound.rootnote','sound.bpm',
  'sound.pitch','sound.pan','sound.amplitude','envelope.attack','envelope.release',
  'time.mode','sample.start','sample.end','sample.mode','regions'
];

export function buildEp133DownloadAudioMeta(metadata={}){
  const channels=boundedNumber(own(metadata,'channels'),1,2,true);
  const samplerate=boundedNumber(own(metadata,'samplerate')??own(metadata,'sample_rate'),1,768000,true);
  const format=own(metadata,'format');
  if(channels===undefined||samplerate===undefined||format!=='s16')
    throw new Error('Missing required sample metadata.');
  const teenage=cleanTeenageMetadata(Object.fromEntries(
    DOWNLOAD_TE_METADATA_KEYS.filter(key=>Object.hasOwn(metadata,key)).map(key=>[key,metadata[key]])
  ));
  const loop=loopPair(own(teenage,LOOP_START),own(teenage,LOOP_END));
  const bpm=metadataNumber(own(metadata,'sound.bpm'));
  const encodedBpm=Math.fround(bpm);
  return{
    channels,
    sample_rate:samplerate,
    format,
    length:0,
    bit_rate:0,
    container:'',
    extra:{
      midi_root_note:metadataNumber(own(teenage,'sound.rootnote')),
      loop_start:loop?.[0],
      loop_end:loop?.[1],
      // ACID stores device tempo even outside the TNGE import range.
      bpm:encodedBpm>0&&Number.isFinite(encodedBpm)?bpm:undefined,
      json:JSON.stringify(teenage)
    }
  };
}

export async function createEp133Wav(data,{name='sample',metadata={}}={}){
  const pcm=data instanceof Uint8Array?data:new Uint8Array(data||[]);
  const audioMeta=buildEp133DownloadAudioMeta(metadata);
  const resampler=await getReferenceAudioModule();
  if(typeof resampler?.createWav!=='function')throw new Error('EP-series reference WAV encoder is unavailable.');
  const bytes=await createReferenceWav(String(name||'sample'),audioMeta,pcm,{module:resampler});
  if(bytes.byteLength<12)throw new Error('EP-series reference WAV encoder returned invalid data.');
  return new Blob([bytes],{type:'audio/wav'});
}
