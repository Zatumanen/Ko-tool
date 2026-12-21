import {independentAudioEngine} from './independent/engine.js?v=20261204-1';

self.addEventListener('message',async({data:{id,args}})=>{
  try{
    const pcm=await independentAudioEngine.resampleAudioData(...args);
    self.postMessage({id,pcm},[pcm.buffer]);
  }catch(error){
    self.postMessage({id,error:String(error?.message||error)});
  }
});
