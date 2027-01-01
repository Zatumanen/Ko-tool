// Local one-shot gesture fence. It never grants FILE permission. Keep the
// token live through discovery, preview and preflight; release only when the
// caller unwinds, even after cancellation. Runtime mutation gates are separate.
export function createSampleFolderIngress({capture, isCurrent}){
 let active=null;
 const cancelled=()=>new DOMException('Folder upload cancelled; drop the folder again.','AbortError');
 const invalidate=()=>{
  if(active&&!active.consumed)active.controller.abort();
 };
 const conflict=()=>{
  if(!active)return false;
  invalidate();
  return true;
 };
 const run=async(slot,task)=>{
  if(conflict())return;
  const origin=capture(slot);
  const state={controller:new AbortController(),consumed:false};
  const {signal}=state.controller;
  active=state;
  const assertCurrent=()=>{
   if(active!==state||state.consumed||signal.aborted||!isCurrent(origin)){
    state.controller.abort();
    throw cancelled();
   }
  };
  const token=Object.freeze({signal,assertCurrent,consume(){assertCurrent();state.consumed=true;}});
  try{
   assertCurrent();
   return await task(token);
  }catch(error){
   if(!state.consumed&&signal.aborted)return;
   throw error;
  }finally{if(active===state)active=null;}
 };
 return Object.freeze({run,invalidate,conflict,isPending:()=>!!active&&!active.consumed});
}
