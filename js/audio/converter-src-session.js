import {getReferenceAudioModule} from './audioEngine.js?v=20261001-1';

/** Converter-only transport. The input is the converter's owned, flattened Float32 buffer. */
export function createConverterSrcSession({WorkerClass=globalThis.Worker}={}){
  if(typeof WorkerClass!=='function')return {moduleProvider:undefined,cancel(){},dispose(){}};

  let worker=null,pending=null,failure=null,moduleUnsupported=false,requestId=0;

  function fail(error){
    failure??=error;
    const job=pending;
    pending=null;
    if(worker){
      const active=worker;
      worker=null;
      active.onmessage=active.onerror=active.onmessageerror=null;
      active.terminate();
    }
    job?.reject(failure);
  }

  function openWorker(){
    let active,optionsRead=false;
    try{
      active=new WorkerClass(new URL('./converter-src-worker.js',import.meta.url),{
        get type(){optionsRead=true;return 'module';}
      });
    }catch(error){
      if(error?.name==='NotSupportedError')return null;
      throw error;
    }
    // Older classic-only Worker implementations ignore the type option entirely.
    if(!optionsRead){active.terminate();return null;}
    active.onmessage=({data})=>{
      const hasPcm=data?.pcm instanceof Uint8Array,hasError=typeof data?.error==='string';
      if(!pending||data?.id!==pending.id||hasPcm===hasError){
        fail(new Error('Invalid converter resampler worker response.'));
        return;
      }
      const job=pending;
      pending=null;
      // A valid engine failure belongs to this file, not the batch transport.
      if(hasError)job.reject(new Error(data.error));
      else job.resolve(data.pcm);
    };
    active.onerror=event=>{
      event.preventDefault?.();
      fail(new Error(event.message||'Converter resampler worker failed.'));
    };
    active.onmessageerror=()=>fail(new Error('Could not read the converter resampler worker response.'));
    return active;
  }

  async function resampleAudioData(reference,input,...options){
    if(failure)throw failure;
    if(pending)throw new Error('Converter resampling already in progress.');
    if(!(input instanceof ArrayBuffer))throw new Error('Converter resampling requires an owned PCM buffer.');
    if(!worker&&!moduleUnsupported){
      try{worker=openWorker();}
      catch(error){fail(error);throw failure;}
      moduleUnsupported=!worker;
    }
    if(moduleUnsupported)return reference.resampleAudioData(input,...options);
    return new Promise((resolve,reject)=>{
      const id=++requestId;
      pending={id,resolve,reject};
      try{
        worker.postMessage({id,args:[input,...options]},[input]);
      }catch(error){fail(error);}
    });
  }

  return {
    async moduleProvider(){
      const reference=await getReferenceAudioModule();
      return {resampleAudioData:(...args)=>resampleAudioData(reference,...args),createWav:(...args)=>reference.createWav(...args)};
    },
    cancel(){fail(new DOMException("Processing cancelled","AbortError"));},
    dispose(){fail(new Error('Converter resampler session closed.'));}
  };
}
