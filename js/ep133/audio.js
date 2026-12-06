import{getReferenceAudioModule,resampleReferenceAudioData,createReferenceWav}from '../audio/audioEngine.js?v=20261001-1';
import{readAiff,readCompressedRate,readFlacStreamInfo}from '../audio/independent/containers.js?v=20261204-1';
import{readWavSamplerMetadata}from '../audio/independent/wav.js?v=20261204-1';
import{assertAudioFrameBudget,assertAudioInputSize,readAudioFile}from '../audio/inputLimits.js';

const DEFAULT_SAMPLE_RATE=46875;
const DEVICE_AUDIO_FORMAT='s16';

export function getTargetSampleRate(audioMeta,formats=[],fallback=DEFAULT_SAMPLE_RATE){
  const supported=(Array.isArray(formats)?formats:[])
    .filter(group=>group?.type==='pcm')
    .flatMap(group=>Array.isArray(group.formats)?group.formats:[])
    .find(format=>String(format?.format||'').includes(DEVICE_AUDIO_FORMAT)&&Array.isArray(format?.channels)&&format.channels.includes(audioMeta?.channels));
  const rangeMax=Array.isArray(supported?.['samplerate.range'])?supported['samplerate.range'][1]:undefined;
  const native=supported?.['samplerate.native'];
  const max=rangeMax||native;
  return max?Math.min(audioMeta.sample_rate,max):fallback;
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

function parseKo2Metadata(bytes){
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
    if(id!=='LIST'||size<4||readAscii(view,start,4)!=='INFO')continue;
    for(let entry=start+4;entry<end;){
      if(entry+8>end)throw new Error('Truncated WAV INFO entry.');
      const tag=readAscii(view,entry,4),length=view.getUint32(entry+4,true);
      const payload=entry+8,payloadEnd=payload+length;
      if(payloadEnd>end)throw new Error('WAV INFO entry extends past its LIST chunk.');
      // Some writers use the parent pad for the final odd entry. It is
      // alignment only and is never part of the declared JSON payload.
      entry=payloadEnd===end?end:payloadEnd+(length&1);
      if(tag!=='TNGE')continue;
      if(metadata||!length||length>256*1024)throw new Error('Invalid WAV TNGE metadata size or duplicate entry.');
      const json=bytes.subarray(payload,payloadEnd);
      const terminator=json.indexOf(0);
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

const TEENAGE_META_VALIDATORS={
  "sound.loopstart":value=>value!=null&&value>=0,
  "sound.loopend":value=>value!=null&&value>=0,
  "sound.rootnote":value=>value!=null&&value>0&&value<=127,
  "sound.bpm":value=>value!=null&&value>=60&&value<=180,
  "sound.pitch":value=>value!=null&&value>=-12&&value<=12,
  "sound.pan":value=>value!=null&&value>=-16&&value<=16,
  "sound.amplitude":value=>value!=null&&value>=0&&value<=200,
  "envelope.attack":value=>value!=null&&value>=0&&value<=255,
  "envelope.release":value=>value!=null&&value>=0&&value<=255,
  "sound.playmode":value=>value!=null&&String(value).length>0,
  "time.mode":value=>value!=null&&String(value).length>0
};

function cleanTeenageMetadata(metadata){
  const out={};
  for(const[key,value]of Object.entries(metadata||{})){
    const validator=TEENAGE_META_VALIDATORS[key];
    if(validator&&!validator(value))continue;
    out[key]=value;
  }
  return out;
}

export function prepareTeenageMetadata(audioMeta,targetSampleRate){
  const extra=audioMeta?.extra||{};
  let metadata={};
  if(typeof extra.json==='string'&&extra.json){
    let parsed;
    try{parsed=JSON.parse(extra.json);}
    catch(error){throw new Error('Invalid embedded Teenage Engineering metadata JSON: '+String(error?.message||error));}
    if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))metadata={...parsed};
  }
  const sourceRate=Number(audioMeta?.sample_rate);
  const scale=Number.isFinite(sourceRate)&&sourceRate>0&&Number.isFinite(targetSampleRate)&&targetSampleRate>0
    ? targetSampleRate/sourceRate : 1;
  if(TEENAGE_META_VALIDATORS["sound.loopstart"](extra.loop_start)&&TEENAGE_META_VALIDATORS["sound.loopend"](extra.loop_end)){
    metadata["sound.loopstart"]=Math.floor(extra.loop_start*scale);
    metadata["sound.loopend"]=Math.floor(extra.loop_end*scale);
  }
  if(TEENAGE_META_VALIDATORS["sound.rootnote"](extra.midi_root_note))
    metadata["sound.rootnote"]=extra.midi_root_note;
  if(TEENAGE_META_VALIDATORS["sound.bpm"](extra.bpm))
    metadata["sound.bpm"]=extra.bpm;
  return cleanTeenageMetadata(metadata);
}

export function inspectEpReadyWav(bytes,{formats=[],targetSampleRate=null,maxDurationSeconds=Infinity}={}){
  const source=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes||[]);
  const wav=parseWavAudioMeta(source);
  if(!wav||wav.format!==1||wav.bits!==16||wav.channels<1||wav.channels>2||!(wav.rate>0)||!(wav.dataSize>0))
    return null;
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
  if(embedded)audioMeta.extra.json=JSON.stringify(embedded);
  const target=targetSampleRate??getTargetSampleRate(audioMeta,formats);
  if(audioMeta.sample_rate!==target)return null;
  return{
    data:source.slice(wav.dataOffset,wav.dataOffset+wav.dataSize),
    channels:audioMeta.channels,
    samplerate:target,
    format:DEVICE_AUDIO_FORMAT,
    metadata:prepareTeenageMetadata(audioMeta,target),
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

export async function prepareEp133Sample(file,{formats=[],targetSampleRate=null,onProgress}={}){
  if(!file)throw new Error('No audio file supplied.');
  const name=String(file.name||'sample.wav');
  if(!/\.(wav|aif|aiff|aifc|mp3|aac|ogg|flac|m4a)$/i.test(name)&&!String(file.type||'').startsWith('audio/'))throw new Error('Unsupported audio file.');
  const bytes=new Uint8Array(await readAudioFile(file));
  const ready=inspectEpReadyWav(bytes,{formats,targetSampleRate,maxDurationSeconds:40});
  if(ready){
    onProgress?.(100,{status:'ready',fastPath:true});
    const{audioMeta,...prepared}=ready;
    return prepared;
  }
  const wav=parseWavAudioMeta(bytes);
  const aiff=wav?null:readAiff(bytes);
  const flac=wav||aiff?null:readFlacStreamInfo(bytes);
  const sourceRate=wav?.rate??aiff?.rate??flac?.rate??readCompressedRate(bytes);
  if(!sourceRate)throw new Error('Could not read audio metadata.');
  if(sourceRate<3000||sourceRate>768000)throw new Error('Invalid sample rate.');
  const validateLength=(frames,rate)=>{
    if(frames>rate*40)throw new Error('Maximum EP-series sample length is 40 seconds.');
  };
  const headerChannels=wav?.channels??aiff?.channels??flac?.channels;
  if(headerChannels&&headerChannels>2)throw new Error('EP-series samples must be mono or stereo.');
  if(wav?.frameSize)validateLength(wav.dataSize/wav.frameSize,sourceRate);
  if(aiff)validateLength(aiff.frames,sourceRate);
  if(flac?.frames)validateLength(flac.frames,sourceRate);
  const extra=wav?readWavSamplerMetadata(bytes,parseKo2Metadata(bytes)):{};
  let inputData=bytes,channels=headerChannels;
  const inputFormat=aiff?'aiff':'pcm';
  if(!aiff){
    onProgress?.(0,{status:'decoding'});
    const decoded=await decode(bytes,sourceRate,Boolean(wav?.frameSize));
    validateLength(decoded.length,decoded.sampleRate);
    if(decoded.numberOfChannels>2)throw new Error('EP-series samples must be mono or stereo.');
    assertAudioFrameBudget(decoded.length,decoded.numberOfChannels);
    const flattened=flattenAudioBuffer(decoded);
    inputData=flattened.data.buffer;
    channels=flattened.channels;
  }
  const audioMeta={channels,sample_rate:sourceRate,extra};
  const target=targetSampleRate??getTargetSampleRate(audioMeta,formats);
  onProgress?.(35,{status:'resampling'});
  const output=await resampleReferenceAudioData(inputData,{sourceSampleRate:sourceRate,targetSampleRate:target,inputFormat,outputFormat:'pcm',bitDepth:16,channels});
  const data=output instanceof Uint8Array?output:new Uint8Array(output.buffer||output);
  onProgress?.(80,{status:'encoding'});
  onProgress?.(100,{status:'ready'});
  return{data,channels,samplerate:target,format:DEVICE_AUDIO_FORMAT,metadata:prepareTeenageMetadata(audioMeta,target)};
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
  const channels=Number(metadata?.channels);
  const samplerate=Number(metadata?.samplerate??metadata?.sample_rate);
  const format=String(metadata?.format||'');
  if(!Number.isInteger(channels)||channels<1||channels>2||!Number.isFinite(samplerate)||samplerate<=0||!format)
    throw new Error('Missing required sample metadata.');
  const teenage={};
  for(const key of DOWNLOAD_TE_METADATA_KEYS){
    if(Object.prototype.hasOwnProperty.call(metadata,key))teenage[key]=metadata[key];
  }
  return{
    channels,
    sample_rate:samplerate,
    format,
    length:0,
    bit_rate:0,
    container:'',
    extra:{
      midi_root_note:metadata['sound.rootnote'],
      loop_start:metadata['sound.loopstart'],
      loop_end:metadata['sound.loopend'],
      bpm:metadata['sound.bpm'],
      json:JSON.stringify(cleanTeenageMetadata(teenage))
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
