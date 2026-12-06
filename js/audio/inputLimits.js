const MIB=1024*1024;
// Per source, so a folder can still contain more audio than one file limit.
// The Float32 ceiling matches the standalone resampler transfer ceiling.
const MAX_INPUT_BYTES=256*MIB;
const MAX_WEB_AUDIO_INPUT_BYTES=64*MIB;
const MAX_FLOAT32_BYTES=256*MIB;

export function assertAudioInputSize(size,{webAudio=false}={}){
  const max=webAudio?MAX_WEB_AUDIO_INPUT_BYTES:MAX_INPUT_BYTES;
  if(!Number.isSafeInteger(size)||size<0||size>max)
    throw new Error('Audio input exceeds the '+(max/MIB)+' MiB per-file limit.');
}

export async function readAudioFile(file){
  if(typeof file?.arrayBuffer!=='function')throw new TypeError('Audio File required.');
  if(file.size!==undefined)assertAudioInputSize(file.size);
  const buffer=await file.arrayBuffer();
  assertAudioInputSize(buffer.byteLength);
  return buffer;
}

export function assertAudioFrameBudget(frames,channels){
  if(frames*channels*Float32Array.BYTES_PER_ELEMENT>MAX_FLOAT32_BYTES)
    throw new Error('Decoded audio exceeds the '+(MAX_FLOAT32_BYTES/MIB)+' MiB Float32 limit.');
}
