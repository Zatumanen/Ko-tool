import test from 'node:test';
import assert from 'node:assert/strict';
import{createLiveSession}from '../js/fxMic/liveSession.js';
import{createSerialTransport,parseLoadedPreset}from '../js/fxMic/serialTransport.js';
import{createHardwareTrial}from '../js/fxMic/hardwareTrial.js';
import{resolveLiveProfile}from '../js/fxMic/profile.js';

const identity={model:'EP-2350',firmware:'1.0.8'};
const profile={...identity,evidenceId:'synthetic-only',parameters:{LOWPASS:{cutoff:{min:0,max:1,step:.01}}}};
function fake({mismatch=false,failRead=false,holdWrite=null,denied=false,firmware='1.0.8'}={}){
 let value=.4,disconnected=null;const calls=[];
 const transport={
  connect:async()=>{calls.push('connect');if(denied)throw Error('Permission denied');return{model:'EP-2350',firmware};},
  readState:async()=>{calls.push('read');if(failRead)throw Error('read failed');return{slot:0,list:[{effect:'LOWPASS',cutoff:value}]};},
  writeParameter:async({value:v})=>{calls.push(['write',v]);if(holdWrite)await holdWrite;value=mismatch?.1:v;return true;},
  disconnect:async()=>{calls.push('close');},onDisconnect:fn=>{disconnected=fn;}
 };
 const session=createLiveSession({transport,resolveProfile:id=>id.model===profile.model&&id.firmware===profile.firmware?profile:null,timeoutMs:30});
 return{session,calls,transport,lose:()=>disconnected()};
}
test('production profile never grants writes from recognition alone',()=>{for(const v of ['1.0.8','1.1.2','unknown'])assert.equal(resolveLiveProfile({model:'EP-2350',firmware:v}),null);});
test('Live records success only after matched authoritative readback',async()=>{
 const h=fake();await h.session.connect();assert.equal(h.session.snapshot().state,'ready');
 const result=await h.session.setParameter({row:0,param:'cutoff',value:.6});assert.equal(result.list[0].cutoff,.6);assert.deepEqual(h.calls,['connect','read',['write',.6],'read']);assert.equal(h.session.snapshot().state,'verified');await h.session.disconnect();
});
for(const [name,options]of [['mismatch',{mismatch:true}],['read failure',{failRead:true}],['permission denied',{denied:true}],['incompatible firmware',{firmware:'1.1.2'}]])test('Live fails closed on '+name,async()=>{
 const h=fake(options);if(name==='mismatch'){await h.session.connect();await assert.rejects(()=>h.session.setParameter({row:0,param:'cutoff',value:.6}),/readback/i);}else await assert.rejects(()=>h.session.connect());
 assert.equal(h.session.snapshot().state,'unsafe');await assert.rejects(()=>h.session.setParameter({row:0,param:'cutoff',value:.7}));assert.equal(h.calls.filter(x=>Array.isArray(x)).length,name==='mismatch'?1:0);
});
test('stored config summaries never satisfy a writable 1.0.8 Live profile',async()=>{
 const h=fake();
 h.transport.readState=async()=>({source:'stored-config',slot:0,
  list:[{effect:'LOWPASS',cutoff:.4}],presets:Array.from({length:4},(_,slot)=>({slot,present:false}))});
 await assert.rejects(()=>h.session.connect(),/cannot authorize Live writes/);
 await assert.rejects(()=>h.session.setParameter({row:0,param:'cutoff',value:.5}));
 assert.equal(h.calls.some(x=>Array.isArray(x)),false);
});
test('timeout fences late writes and queued updates without retry or false success',async()=>{
 let finish;const h=fake({holdWrite:new Promise(r=>finish=r)});await h.session.connect();
 const first=h.session.setParameter({row:0,param:'cutoff',value:.6}),second=h.session.setParameter({row:0,param:'cutoff',value:.7});
 const results=await Promise.allSettled([first,second]);assert.ok(results.every(x=>x.status==='rejected'));finish();await new Promise(r=>setImmediate(r));
 assert.equal(h.session.snapshot().state,'unsafe');assert.equal(h.calls.filter(x=>Array.isArray(x)).length,1);assert.equal(h.calls.filter(x=>x==='read').length,1);
});
test('disconnect invalidates readback and never reopens old work',async()=>{
 let finish;const h=fake({holdWrite:new Promise(r=>finish=r)});await h.session.connect();const pending=h.session.setParameter({row:0,param:'cutoff',value:.6});
 await new Promise(r=>setImmediate(r));h.lose();finish();await assert.rejects(()=>pending);assert.equal(h.session.snapshot().state,'disconnected');assert.equal(h.calls.filter(x=>x==='read').length,1);
});
test('rejects BUS, structural/unknown parameters and off-grid values before traffic',async()=>{
 const h=fake();await h.session.connect();
 for(const update of [{row:0,param:'BUS',value:1},{row:0,param:'cutoff',value:.655},{row:0,param:'cutoff',value:2},{row:1,param:'cutoff',value:.5}])await assert.rejects(()=>h.session.setParameter(update));
 assert.equal(h.calls.filter(x=>Array.isArray(x)).length,0);
});
test('loaded preset parser rejects partial/unrecognized output instead of inventing values',()=>{
 assert.deepEqual(parseLoadedPreset('0 [ 1 LOWPASS ]\n cutoff 0.40\n1 [ 9 SAMPLE ]\n speed 1.00'),[{effect:'LOWPASS',cutoff:.4},{effect:'SAMPLE',speed:1}]);
 assert.deepEqual(parseLoadedPreset('0 [ 0 NONE ]\n1 [ 8 HIGHPASS ] -> 2\n cutoff 0.30'),[{effect:'NONE'},{effect:'HIGHPASS',BUS:2,cutoff:.3}]);
 assert.deepEqual(parseLoadedPreset('0 [ 1 LOWPASS ]\n cutoff 0.40\nHANDLE:\n row 0\n param 0\n depth 0.5'),[{effect:'LOWPASS',cutoff:.4}]);
 for(const text of ['', 'Traceback Error','0 [ 1 LOWPASS ]\n cutoff NaN','1 [ 1 LOWPASS ]\n cutoff 0.40'])assert.throws(()=>parseLoadedPreset(text));
});
test('serial permission denial sends no command and releases cleanly',async()=>{
 const adapter=createSerialTransport({probeProfile:profile,serial:{requestPort:async()=>{throw Error('Permission denied');}}});await assert.rejects(()=>adapter.connect(),/Permission denied/);await adapter.disconnect();
});

function serialFake({reply,holdWrite=false,probe=profile,allowReplInterrupt=false,initialBytes='>>> ',splitPromptTail=false,onWrite}={}){
 const commands=[],promptTailTimers=new Set();let controller,closed=0;
 const port={
  getInfo:()=>({usbVendorId:0x2367,usbProductId:0x0620}),open:async()=>{if(initialBytes)controller.enqueue(new TextEncoder().encode(initialBytes));},close:async()=>{closed++;},
  readable:new ReadableStream({start(c){controller=c;},cancel(){
   // A closed USB stream must not deliver the fake's pending tail afterwards.
   for(const timer of promptTailTimers)clearTimeout(timer);promptTailTimers.clear();
  }}),
  writable:new WritableStream({write(bytes){
   const cmd=new TextDecoder().decode(bytes).trim();commands.push(cmd);
   onWrite?.(cmd);
   if(cmd==='\x03')return;
   const answer=reply?.(cmd)??(cmd.includes('implementation.name')?'micropython':cmd.includes('_machine')?'EP-2350 1.0.8':cmd.startsWith('import fx')||cmd===''?'':cmd==='print(teenage.fx_pos)'?'0':cmd.startsWith('fx.list_')?'0 [ 1 LOWPASS ]\n cutoff 0.60':cmd.startsWith('print(fx.param')?'True':'');
   if(answer!==false){
    const text=cmd+'\r\n'+answer+'\r\n>>> ';
    const upfront=splitPromptTail?text.slice(0,-1):text;
    const bytes=new TextEncoder().encode(upfront);
    for(let i=0;i<bytes.length;i+=3)controller.enqueue(bytes.slice(i,i+3));
    if(splitPromptTail){
     const timer=setTimeout(()=>{promptTailTimers.delete(timer);controller.enqueue(new TextEncoder().encode(' '));},8);
     promptTailTimers.add(timer);
    }
   }
   if(holdWrite)return new Promise(()=>{});
  }})
 };
 return{commands,get closed(){return closed;},controller,port,adapter:createSerialTransport({serial:{requestPort:async()=>port},probeProfile:probe,allowReplInterrupt,timeoutMs:25})};
}
// Synthetic MicroPython responses from the reference's config.json read shape.
function stockConfigReply(config, {slot='0',model='EP-2350 1.1.2'}={}) {
 const json=JSON.stringify(config);
 return cmd=>{
  if(cmd.includes('_machine'))return model;
  if(cmd==='print(teenage.fx_pos)')return slot;
  if(cmd==='print(os.stat("/fat/config.json")[6])')return String(new TextEncoder().encode(json).length);
  if(cmd==='print(len(_ko_json.encode("utf-8")))')return String(new TextEncoder().encode(json).length);
  if(cmd==='print(len(_ko_json))')return String([...json].length);
  const bounds=/^print\(json\.dumps\(_ko_json\[(\d+):(\d+)\]\)\.replace\(">", chr\(92\)\+"u003e"\)\)$/.exec(cmd);
  if(bounds)return JSON.stringify([...json].slice(Number(bounds[1]),Number(bounds[2])).join(''))
    .replaceAll('>',String.fromCharCode(92)+'u003e');
  return undefined;
 };
}
const referenceConfig={name:'BROKEN RADIO PACK',presets:[
 {pos:0,name:'WALKIE >>> Error',list:[{effect:'HIGHPASS',cutoff:.1},
  {effect:'LOWPASS',cutoff:.4},{effect:'SAMPLE'}],handle:{row:1,param:'cutoff',depth:.5}},
 {pos:1,name:'AM TUNER',list:[{effect:'SSB',frequency:-500},{effect:'SAMPLE'}]},
 {pos:2,name:'EMPTY',list:[]},
 {pos:3,name:'EXTRA',list:[{effect:'FUTURE_FX',privateValue:3}]}]};

test('without Ctrl+C consent no REPL bytes are sent unless a clean prompt arrives passively',async()=>{
 const h=serialFake({initialBytes:''});
 await assert.rejects(()=>h.adapter.connect(),/Clean REPL prompt not observed passively/);
 assert.deepEqual(h.commands,[]);
 assert.equal(h.closed,1);
});
// The 8 ms synthetic USB tail and 25 ms deadline are logical test timings.
// A scheduling pause before the fake registers its tail can consume the whole
// deadline under parallel Node tests. Advance time only after the actual
// stream/microtask reactions have run; don't relax the production deadline.
const serialTurn=()=>new Promise(resolve=>setImmediate(resolve));
const advanceSerialClock=async(t,ms)=>{t.mock.timers.tick(ms);await serialTurn();};

test('partial REPL prompt tail is not mistaken for unsolicited device output',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
 const h=serialFake({splitPromptTail:true}),errors=[];
 h.adapter.onDisconnect(error=>errors.push(error.message));
 try{
  const connection=h.adapter.connect();connection.catch(()=>{});
  await serialTurn();assert.equal(h.commands.length,1);
  // At 50 ms from the bare prompt, the next command must still be waiting.
  // Pacing is measured from the complete prompt at 8 ms, not bare >>> at 0.
  for(let n=1;n<=3;n++){
   await advanceSerialClock(t,8);
   if(n<3){
    await advanceSerialClock(t,42);assert.equal(h.commands.length,n,'bare prompt must not complete the command');
    await advanceSerialClock(t,8);assert.equal(h.commands.length,n+1);
   }
  }
  assert.equal((await connection).firmwareVerified,true);
  const reading=h.adapter.readState();reading.catch(()=>{});
  await serialTurn();await advanceSerialClock(t,50);
  assert.equal(h.commands.length,4);
  for(let n=4;n<=6;n++){
   await advanceSerialClock(t,8);
   if(n<6){
    await advanceSerialClock(t,42);assert.equal(h.commands.length,n);
    await advanceSerialClock(t,8);assert.equal(h.commands.length,n+1);
   }
  }
  assert.equal((await reading).slot,0);
  await advanceSerialClock(t,20);
  assert.deepEqual(errors,[]);
  assert.equal(h.closed,0);
 }finally{await h.adapter.disconnect();}
});

test('a prompt tail scheduled beyond the real serial deadline aborts instead of completing the command',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
 // The command starts its 25 ms deadline before writer.write. Simulate a
 // scheduling pause before the fake registers the ordinary 8 ms prompt tail.
 const h=serialFake({splitPromptTail:true,onWrite:()=>t.mock.timers.tick(20)}),errors=[];
 h.adapter.onDisconnect(error=>errors.push(error.message));
 try{
  let settled=false;
  const connection=h.adapter.connect();connection.then(()=>{settled=true;},()=>{settled=true;});
  const rejected=assert.rejects(connection,/Serial response timeout/);
  await serialTurn();assert.equal(Date.now(),1020);assert.equal(h.commands.length,1);
  await advanceSerialClock(t,4);assert.equal(settled,false);assert.equal(h.closed,0);
  await advanceSerialClock(t,1);await rejected;
  assert.equal(Date.now(),1025);assert.equal(h.closed,1);
  // The fake tail was due at 28 ms, after the 25 ms transport timeout. Its
  // cancelled reader must not receive a late packet or start a retry.
  await advanceSerialClock(t,3);assert.equal(h.commands.length,1);
  assert.deepEqual(errors,['Serial response timeout']);
 }finally{await h.adapter.disconnect();}
});
test('serial default evidence gate stops even device selection',async()=>{
 let requested=false;const adapter=createSerialTransport({serial:{requestPort:async()=>{requested=true;}}});
 await assert.rejects(()=>adapter.connect(),/acceptance/);assert.equal(requested,false);
});
test('fixed serial codec handles fragmented echo/prompt and reads back without arbitrary commands',async()=>{
 const h=serialFake();const info=await h.adapter.connect();assert.equal(info.model,identity.model);assert.equal(info.firmware,identity.firmware);assert.equal(info.firmwareVerified,true);
 assert.deepEqual(await h.adapter.readState(),{slot:0,list:[{effect:'LOWPASS',cutoff:.6}],hasModulation:false});
 assert.equal(await h.adapter.writeParameter({slot:0,row:0,effect:'LOWPASS',param:'cutoff',value:.6}),true);
 await assert.rejects(()=>h.adapter.writeParameter({slot:0,row:0,effect:'LOWPASS',param:'cutoff";bad',value:.6}));
 assert.equal(h.commands.length,7);assert.equal('sendCommand'in h.adapter,false);await h.adapter.disconnect();assert.equal(h.closed,1);
});
for(const [name,options]of [['missing prompt',{reply:()=>false}],['hung writer',{holdWrite:true}],['wrong firmware',{reply:()=> 'EP-2350 1.1.2'}],['device exception',{reply:()=> 'Traceback: Error'}]])test('serial fails closed: '+name,async()=>{
 const h=serialFake(options);await assert.rejects(()=>h.adapter.connect());await assert.rejects(()=>h.adapter.readState());assert.equal(h.commands.length,1);assert.ok(h.closed>=1);
});
test('serial stream loss invalidates session and false acknowledgement never succeeds',async()=>{
 const h=serialFake({reply:cmd=>cmd.startsWith('print(fx.param')?'False':undefined});await h.adapter.connect();
 await assert.rejects(()=>h.adapter.writeParameter({slot:0,row:0,effect:'LOWPASS',param:'cutoff',value:.6}),/acknowledged/);await h.adapter.disconnect();
 const lost=serialFake();let called=false;lost.adapter.onDisconnect(()=>{called=true;});await lost.adapter.connect();lost.controller.close();await new Promise(r=>setImmediate(r));
 assert.equal(called,true);await assert.rejects(()=>lost.adapter.readState());
});
test('Live wrong active slot and truncated readback cannot be marked verified',async()=>{
 for(const result of [{slot:1,list:[{effect:'LOWPASS',cutoff:.6}]},{slot:0,list:[{effect:'LOWPASS'}]}]){
  const h=fake();await h.session.connect();h.transport.readState=async()=>result;
  await assert.rejects(()=>h.session.setParameter({row:0,param:'cutoff',value:.6}),/readback/);assert.equal(h.session.snapshot().state,'unsafe');
 }
});
test('stale serial open cannot disconnect a newer session',async()=>{
 let finishOpen;const old={open:()=>new Promise(r=>finishOpen=r),close:async()=>{}};
 // Reuse the fake's port through an explicit test-only serial selection provider.
 let controller;const port={getInfo:()=>({usbVendorId:0x2367,usbProductId:0x0620}),open:async()=>{controller.enqueue(new TextEncoder().encode('>>> '));},close:async()=>{},
  readable:new ReadableStream({start(c){controller=c;}}),writable:new WritableStream({write(b){
   const cmd=new TextDecoder().decode(b).trim();const answer=cmd.includes('implementation.name')?'micropython':cmd.includes('_machine')?'EP-2350 1.0.8':cmd.startsWith('import fx')?'':cmd==='print(teenage.fx_pos)'?'0':cmd.startsWith('fx.list_loaded(')?'0 [ 1 LOWPASS ]\n cutoff 0.40':'';controller.enqueue(new TextEncoder().encode(cmd+'\r\n'+answer+'\r\n>>> '));
  }})};
 let selections=0;const adapter=createSerialTransport({probeProfile:profile,serial:{requestPort:async()=>selections++?port:old}});
 const first=adapter.connect();await new Promise(r=>setImmediate(r));await adapter.disconnect();await adapter.connect();
 finishOpen();await assert.rejects(()=>first);assert.equal((await adapter.readState()).slot,0);await adapter.disconnect();
});

test('a cancelled opt-in startup cannot send serial bytes into the replacement session',async()=>{
 let firstInterrupt;
 const interrupted=new Promise(resolve=>{firstInterrupt=resolve;});
 const old=serialFake({onWrite:command=>{if(command==='\x03')firstInterrupt();}});
 const replacement=serialFake();
 const ports=[old.port,replacement.port];
 const adapter=createSerialTransport({probeProfile:profile,allowReplInterrupt:true,serial:{requestPort:async()=>ports.shift()}});
 const first=adapter.connect().then(()=>null,error=>error);
 try{
  await interrupted;
  await adapter.disconnect();
  const second=adapter.connect();
  const [cancelled,reconnected]=await Promise.allSettled([first,second]);
  assert.deepEqual(old.commands,['\x03']);
  assert.deepEqual(replacement.commands.slice(0,4),['\x03','\x03','','']);
  assert.equal(replacement.commands.filter(command=>command==='\x03').length,2);
  assert.equal(replacement.commands.filter(command=>command==='').length,2);
  assert.equal(reconnected.status,'fulfilled');
  assert.match(cancelled.value?.message||'',/Serial connection cancelled/);
 }finally{await adapter.disconnect();}
});

test('a cancelled passive probe cannot clear the replacement session prompt',async()=>{
 const old=serialFake({initialBytes:''});
 const replacement=serialFake({initialBytes:''});
 const ports=[old.port,replacement.port];
 const adapter=createSerialTransport({probeProfile:profile,serial:{requestPort:async()=>ports.shift()}});
 const first=adapter.connect().catch(error=>error);
 try{
  await new Promise(resolve=>setTimeout(resolve,150));
  await adapter.disconnect();
  const second=adapter.connect();
  const result=await first;
  assert.ok(result instanceof Error);
  assert.deepEqual(replacement.commands,[]);
  replacement.controller.enqueue(new TextEncoder().encode('>>> '));
  const info=await second;
  assert.equal(info.firmwareVerified,true);
  assert.deepEqual(old.commands,[]);
  assert.equal(replacement.commands.length,3);
 }finally{await adapter.disconnect();}
});

test('Live accepts stock NONE padding without changing indexed hardware rows',async()=>{
 const h=fake();
 h.transport.readState=async()=>({slot:0,list:[{effect:'NONE'},{effect:'HIGHPASS',BUS:2,cutoff:.3}]});
 const ready=await h.session.connect();
 assert.equal(ready.current.list[0].effect,'NONE');
 assert.equal(ready.current.list[1].BUS,2);
 await h.session.disconnect();
});

test('stock 1.1.2 REPL opt-in imports four reference-shaped saved presets read-only',async()=>{
 const probe={model:'EP-2350',firmware:'1.1.2',evidenceId:'synthetic-diagnostics',manualTrial:true,parameters:{}};
 const h=serialFake({probe,allowReplInterrupt:true,initialBytes:'MicroPython boot\r\n>>> ',
  reply:stockConfigReply(referenceConfig,{model:'RP2350'})});
 const identity=await h.adapter.connect();
 assert.equal(identity.firmwareVerified,false);
 const state=await h.adapter.readState();
 assert.equal(state.source,'stored-config');
 assert.equal(state.packName,'BROKEN RADIO PACK');
 assert.equal(state.presets.length,4);
 assert.deepEqual(state.presets.map(p=>p.rowCount),[3,2,0,1]);
 assert.deepEqual(state.list.map(x=>x.effect),['HIGHPASS','LOWPASS','SAMPLE']);
 assert.equal(state.hasModulation,true);
 assert.equal(h.commands.some(cmd=>cmd.startsWith('fx.list_')||cmd.includes('fx.load_preset')||cmd.includes('fx.param')||cmd.includes('open("/fat/config.json", "w")')),false);
 assert.equal(h.commands.filter(cmd=>cmd.startsWith('print(json.dumps(_ko_json[')).length>=1,true);
 assert.deepEqual(h.commands.slice(0,3),['\x03','\x03','']);
 await h.adapter.disconnect();
});

test('stock config refuses oversized UTF-8 file before allocating JSON on device',async()=>{
 const probe={model:'EP-2350',firmware:'1.1.2',evidenceId:'synthetic-diagnostics',manualTrial:true,parameters:{}};
 const config={presets:[],name:'🎙'.repeat(20000)};
 const h=serialFake({probe,reply:stockConfigReply(config)});
 await h.adapter.connect();
 await assert.rejects(()=>h.adapter.readState(),/Device config file exceeds/);
 assert.equal(h.commands.some(cmd=>cmd.includes('open("/fat/config.json"')),false);
 await h.adapter.disconnect();
});
test('stock read-only JSON error still closes the opened device file',async()=>{
 const probe={model:'EP-2350',firmware:'1.1.2',evidenceId:'synthetic-diagnostics',manualTrial:true,parameters:{}};
 const base=stockConfigReply(referenceConfig);
 const h=serialFake({probe,reply:cmd=>cmd==='_ko_data = json.load(_ko_file)'
   ?'Traceback (most recent call last):\nValueError: PRIVATE_TEXT':base(cmd)});
 await h.adapter.connect();
 const error=await h.adapter.readState().then(()=>null,e=>e);
 assert.match(error.message,/FX-MIC parse stored config: ValueError/);
 assert.doesNotMatch(error.message,/PRIVATE_TEXT/);
 assert.equal(h.commands.includes('_ko_file.close()'),true);
 await h.adapter.disconnect();
});
test('stock config preserves Unicode names and sentinel-like text across UTF-8 chunks',async()=>{
 const probe={model:'EP-2350',firmware:'1.1.2',evidenceId:'synthetic-diagnostics',manualTrial:true,parameters:{}};
 const pack={name:'голос 🎙 >>> Error',presets:[{pos:0,name:'тест 🎙',list:[{effect:'SAMPLE',speed:1}]}]};
 const h=serialFake({probe,reply:stockConfigReply(pack)});
 await h.adapter.connect();
 const state=await h.adapter.readState();
 assert.equal(state.packName,'голос 🎙 >>> Error');
 assert.equal(state.presets[0].name,'тест 🎙');
 await h.adapter.disconnect();
});

test('stock-only guard rejects CircuitPython before loading presets',async()=>{
 const h=serialFake({reply:cmd=>cmd.includes('implementation.name')?'circuitpython':undefined});
 await assert.rejects(()=>h.adapter.connect(),/Stock MicroPython required/);
 assert.equal(h.commands.some(cmd=>cmd.startsWith('import fx')),false);
});

test('loaded stock modulation sections are detected for read-only safety',async()=>{
 const raw='0 [ 1 LOWPASS ]\n cutoff 0.40\nHANDLE:\n row 0\n param 0\n depth 0.5';
 const h=serialFake({reply:cmd=>cmd.startsWith('fx.list_loaded(')?raw:undefined});
 await h.adapter.connect();
 const state=await h.adapter.readState();
 assert.equal(state.hasModulation,true);
 assert.deepEqual(state.list,[{effect:'LOWPASS',cutoff:.4}]);
 await h.adapter.disconnect();
});

// Synthetic whitespace variants of section headers already recognized by the
// loaded-preset parser. These are not new physical firmware captures.
for(const [section,header,lineEnd] of [
 ['HANDLE','  HANDLE:','\n'], ['SHAKE','SHAKE:  ','\n'],
 ['LFO','\tLFO: \t','\r\n'], ['TRIGGER','  TRIGGER:  ','\r\n']
])test('stock manual cutoff trial refuses a whitespace-delimited '+section+' section',async t=>{
 const raw=['0 [ 1 LOWPASS ]',' cutoff 0.40',header,' row 0',' param 0',' depth 0.5'].join(lineEnd);
 const h=serialFake({reply:cmd=>cmd.startsWith('fx.list_loaded(')?raw:undefined});
 const trial=createHardwareTrial({makeTransport:({probeProfile})=>createSerialTransport({serial:{requestPort:async()=>h.port},probeProfile})});
 t.after(()=>trial.disconnect());
 const result=await trial.connect('1.0.8');
 assert.equal(result.identity.firmwareVerified,true);
 assert.equal(result.phase,'read');
 assert.deepEqual(result.current.list,[{effect:'LOWPASS',cutoff:.4}]);
 assert.deepEqual(parseLoadedPreset(raw),result.current.list,'public parser list contract stays intact');
 assert.equal(result.current.hasModulation,true,'a parsed section must retain its safety flag');
 assert.equal(result.original,null);
 assert.equal(result.target,null);
 await assert.rejects(()=>trial.apply(true),/unavailable/);
 assert.equal(trial.snapshot().restorePending,false);
 assert.equal(h.commands.some(cmd=>cmd.startsWith('print(fx.param')),false);
});

test('stock manual cutoff trial rechecks whitespace-delimited modulation before any parameter write',async t=>{
 let reads=0;
 const raw='0 [ 1 LOWPASS ]\n cutoff 0.40';
 const h=serialFake({reply:cmd=>cmd.startsWith('fx.list_loaded(')?raw+(reads++?'\n  HANDLE:  \n row 0\n param 0\n depth 0.5':''):undefined});
 const trial=createHardwareTrial({makeTransport:({probeProfile})=>createSerialTransport({serial:{requestPort:async()=>h.port},probeProfile})});
 t.after(()=>trial.disconnect());
 const result=await trial.connect('1.0.8');
 assert.equal(result.original,.4);
 assert.equal(result.current.hasModulation,false);
 const failure=await trial.apply(true).then(()=>null,error=>error);
 assert.deepEqual(h.commands.filter(cmd=>cmd.startsWith('print(fx.param')),[],'the changed preset must be rejected before fake serial write');
 assert.match(failure?.message||'',/Active preset changed; no parameter was sent/);
 assert.equal(trial.snapshot().restorePending,false);
});

// A successful setter ACK does not prove that the *same* unmodulated chain
// is still selected. Exercise the actual serial parser and trial controller;
// these are synthetic responses, not physical captures.
for(const stage of ['apply','restore'])for(const change of ['modulation','BUS','slot','cutoff'])test('stock trial rejects '+change+' in '+stage+' readback and retains manual recovery',async t=>{
 let value=.4,writes=0,slot=0;
 const changed=()=>writes>=(stage==='apply'?1:2);
 const h=serialFake({reply:cmd=>{
  if(cmd==='print(teenage.fx_pos)')return String(slot);
  if(cmd.startsWith('fx.list_loaded(')){
   const raw='0 [ 1 LOWPASS ]'+(changed()&&change==='BUS'?' -> 2':'')+'\n cutoff '+value.toFixed(2);
   return raw+(changed()&&change==='modulation'?'\n  HANDLE:  \n row 0\n param 0\n depth 0.5':'');
  }
  if(cmd.startsWith('print(fx.param')){
   writes++;
   value=Number(/, (\d+(?:\.\d+)?)\) if/.exec(cmd)[1]);
   if(changed()&&change==='slot')slot=1;
   if(changed()&&change==='cutoff')value=.9;
   return 'True';
  }
 }});
 const trial=createHardwareTrial({makeTransport:({probeProfile})=>createSerialTransport({serial:{requestPort:async()=>h.port},probeProfile})});
 t.after(()=>trial.disconnect());
 const ready=await trial.connect('1.0.8');
 assert.equal(ready.original,.4);
 assert.equal(ready.current.hasModulation,false);
 if(stage==='restore'){
  await trial.apply(true);
  assert.equal(trial.snapshot().phase,'changed');
 }
 const failure=await (stage==='apply'?trial.apply(true):trial.restore()).then(()=>null,error=>error);
 const snapshot=trial.snapshot();
 // Capture attempted restore after failed verification too, rather than only
 // relying on the error. Never allow a second write to an ambiguous chain.
 const retry=await trial.restore().then(()=>null,error=>error);
 assert.equal(h.commands.filter(cmd=>cmd.startsWith('print(fx.param')).length,stage==='apply'?1:2);
 assert.match(failure?.message||'',/Live readback mismatch/);
 assert.equal(snapshot.state,'unsafe');
 assert.equal(snapshot.current,null);
 assert.equal(snapshot.phase,'uncertain');
 assert.equal(snapshot.restorePending,true);
 assert.match(retry?.message||'',/recovery is unavailable/);
 assert.equal(trial.snapshot().restorePending,true);
 await assert.rejects(()=>trial.connect('1.0.8'),/Disconnect and resolve/);
 assert.throws(()=>trial.acknowledgeRecovery(),/Disconnect first/);
 await trial.disconnect();
 assert.equal(trial.snapshot().phase,'uncertain');
 assert.equal(trial.snapshot().restorePending,true);
});

test('stock trial still restores an unchanged unmodulated chain after verified apply',async t=>{
 let value=.4;
 const h=serialFake({reply:cmd=>{
  if(cmd.startsWith('fx.list_loaded('))return '0 [ 1 LOWPASS ]\n cutoff '+value.toFixed(2);
  if(cmd.startsWith('print(fx.param')){
   value=Number(/, (\d+(?:\.\d+)?)\) if/.exec(cmd)[1]);
   return 'True';
  }
 }});
 const trial=createHardwareTrial({makeTransport:({probeProfile})=>createSerialTransport({serial:{requestPort:async()=>h.port},probeProfile})});
 t.after(()=>trial.disconnect());
 await trial.connect('1.0.8');
 await trial.apply(true);
 assert.equal(trial.snapshot().phase,'changed');
 assert.equal(trial.snapshot().state,'verified');
 assert.equal(value,.45);
 assert.equal(trial.snapshot().restorePending,true);
 await trial.restore();
 assert.equal(value,.4);
 assert.equal(h.commands.filter(cmd=>cmd.startsWith('print(fx.param')).length,2);
 assert.equal(trial.snapshot().phase,'restored');
 assert.equal(trial.snapshot().restorePending,false);
});

test('stock trial refuses a chain that becomes modulated only after verified apply',async t=>{
 let value=.4,modulated=false;
 const h=serialFake({reply:cmd=>{
  if(cmd.startsWith('fx.list_loaded('))return '0 [ 1 LOWPASS ]\n cutoff '+value.toFixed(2)+(modulated?'\nHANDLE:\n row 0\n param 0\n depth 0.5':'');
  if(cmd.startsWith('print(fx.param')){
   value=Number(/, (\d+(?:\.\d+)?)\) if/.exec(cmd)[1]);
   return 'True';
  }
 }});
 const trial=createHardwareTrial({makeTransport:({probeProfile})=>createSerialTransport({serial:{requestPort:async()=>h.port},probeProfile})});
 t.after(()=>trial.disconnect());
 await trial.connect('1.0.8');
 await trial.apply(true);
 modulated=true;
 await assert.rejects(()=>trial.restore(),/Active preset changed; no parameter was sent/);
 assert.equal(h.commands.filter(cmd=>cmd.startsWith('print(fx.param')).length,1);
 assert.equal(trial.snapshot().state,'unsafe');
 assert.equal(trial.snapshot().phase,'uncertain');
 assert.equal(trial.snapshot().restorePending,true);
});

test('stock manual cutoff trial still offers an unmodulated single LOWPASS and rejects unknown headings',async t=>{
 const raw='0 [ 1 LOWPASS ]\n cutoff 0.40';
 const h=serialFake({reply:cmd=>cmd.startsWith('fx.list_loaded(')?raw:undefined});
 const trial=createHardwareTrial({makeTransport:({probeProfile})=>createSerialTransport({serial:{requestPort:async()=>h.port},probeProfile})});
 t.after(()=>trial.disconnect());
 const result=await trial.connect('1.0.8');
 assert.equal(result.identity.firmwareVerified,true);
 assert.equal(result.current.hasModulation,false);
 assert.equal(result.original,.4);
 assert.equal(result.target,.45);
 assert.throws(()=>parseLoadedPreset(raw+'\n  UNKNOWN_SECTION:  \n row 0'),/Unrecognized loaded preset/);
 assert.equal(h.commands.some(cmd=>cmd.startsWith('print(fx.param')),false);
});

test('stock read-only Live reports inactive preset before reading effects',async()=>{
 const h=serialFake({reply:cmd=>cmd==='print(teenage.fx_pos)'?'-1':undefined});
 await h.adapter.connect();
 await assert.rejects(()=>h.adapter.readState(),/No FX preset is active/);
 assert.equal(h.commands.some(x=>x.startsWith('fx.list_loaded(')),false);
 assert.equal(h.commands.some(x=>x.startsWith('print(fx.param')),false);
 await h.adapter.disconnect();
});

test('stock Live rejects changed hardware slot without silent reload or write',async()=>{
 let reads=0;
 const h=serialFake({reply:cmd=>cmd==='print(teenage.fx_pos)'?String(reads++===0?0:1):undefined});
 await h.adapter.connect();
 await assert.rejects(()=>h.adapter.readState(),/FX preset changed during readback/);
 assert.equal(h.commands.filter(x=>x.startsWith('fx.list_loaded(')).length,1);
 assert.equal(h.commands.some(x=>x.startsWith('fx.load_preset')||x.startsWith('print(fx.param')),false);
 await h.adapter.disconnect();
});

test('stock Live rejects unexpected slot output without touching the preset',async()=>{
 const h=serialFake({reply:cmd=>cmd==='print(teenage.fx_pos)'?'4':undefined});
 await h.adapter.connect();
 await assert.rejects(()=>h.adapter.readState(),/Unexpected active FX preset number/);
 assert.equal(h.commands.some(x=>x.startsWith('fx.list_loaded(')),false);
 await h.adapter.disconnect();
});

test('stock 1.1.2 reports failing config-file operation, redacting Python details',async()=>{
 const probe={model:'EP-2350',firmware:'1.1.2',evidenceId:'synthetic-diagnostics',manualTrial:true,parameters:{}};
 const h=serialFake({probe,reply:cmd=>cmd.includes('_machine')?'EP-2350 1.1.2'
  :cmd==='print(os.stat("/fat/config.json")[6])'?'200'
  :cmd.startsWith('_ko_file = open(')?'Traceback (most recent call last):\nOSError: PRIVATE_DEVICE_TEXT':undefined});
 await h.adapter.connect();
 const error=await h.adapter.readState().then(()=>null,e=>e);
 assert.match(error.message,/FX-MIC open stored config: OSError/);
 assert.doesNotMatch(error.message,/PRIVATE_DEVICE_TEXT|Traceback/);
 assert.equal(h.commands.some(x=>x.startsWith('fx.list_')||x.includes('fx.param')||x.includes('fx.load_preset')),false);
 await h.adapter.disconnect();
});

test('stock 1.1.2 reads empty config even when no FX slot is active',async()=>{
 const probe={model:'EP-2350',firmware:'1.1.2',evidenceId:'synthetic-diagnostics',manualTrial:true,parameters:{}};
 const h=serialFake({probe,reply:stockConfigReply({presets:[]},{slot:'-1'})});
 await h.adapter.connect();
 const state=await h.adapter.readState();
 assert.equal(state.slot,-1);assert.deepEqual(state.list,[]);
 assert.equal(state.presets.filter(x=>x.present).length,0);
 await h.adapter.disconnect();
});

test('stock 1.1.2 refuses corrupt config JSON instead of fabricating an active chain',async()=>{
 const probe={model:'EP-2350',firmware:'1.1.2',evidenceId:'synthetic-diagnostics',manualTrial:true,parameters:{}};
 const h=serialFake({probe,reply:stockConfigReply({bad:true})});
 await h.adapter.connect();
 await assert.rejects(()=>h.adapter.readState(),/presets array/);
 assert.equal(h.commands.some(x=>x.startsWith('fx.list_')||x.includes('fx.param')),false);
 await h.adapter.disconnect();
});

test('stock config rejects truncated REPL chunk before marking session ready',async()=>{
 const probe={model:'EP-2350',firmware:'1.1.2',evidenceId:'synthetic-diagnostics',manualTrial:true,parameters:{}};
 const base=stockConfigReply(referenceConfig);
 const h=serialFake({probe,reply:cmd=>cmd.startsWith('print(json.dumps(_ko_json[')?'""':base(cmd)});
 await h.adapter.connect();
 await assert.rejects(()=>h.adapter.readState(),/Truncated or invalid device config chunk/);
 assert.equal(h.commands.some(cmd=>cmd.startsWith('fx.list_')||cmd.includes('fx.param')),false);
 await h.adapter.disconnect();
});

test('stock 1.1.2 diagnostic reports exact failing initial command without writing',async()=>{
 const probe={model:'EP-2350',firmware:'1.1.2',evidenceId:'synthetic-diagnostics',manualTrial:true,parameters:{}};
 const h=serialFake({probe,reply:cmd=>cmd.includes('_machine')?'EP-2350 1.1.2'
  :cmd.startsWith('import fx')?'Traceback (most recent call last):\nImportError: PRIVATE_MODULE_NAME':undefined});
 const error=await h.adapter.connect().then(()=>null,e=>e);
 assert.match(error.message,/FX-MIC stock module import: ImportError/);
 assert.doesNotMatch(error.message,/PRIVATE_MODULE_NAME/);
 assert.equal(h.commands.some(x=>x.startsWith('fx.list_')||x.startsWith('print(fx.param')),false);
 await h.adapter.disconnect();
});
