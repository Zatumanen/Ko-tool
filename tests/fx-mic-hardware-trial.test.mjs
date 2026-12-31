import test from 'node:test';
import assert from 'node:assert/strict';
import{createHardwareTrial}from '../js/fxMic/hardwareTrial.js';

function fixture({firmware='1.0.8',cutoff=.4,wrongReadback=false,hasModulation=false,firmwareVerified=true}={}){
 const calls=[];
 const trial=createHardwareTrial({makeTransport:({probeProfile})=>({
  connect:async()=>({model:'EP-2350',firmware:probeProfile.firmware,firmwareVerified}),
  readState:async()=>({slot:0,list:[{effect:'LOWPASS',cutoff}],hasModulation}),
  writeParameter:async update=>{calls.push(update);if(!wrongReadback)cutoff=update.value;return true;},
  disconnect:async()=>{}
 })});
 return{trial,calls,firmware,changeAtDevice:value=>{cutoff=value;}};
}

test('hardware trial confirms a single change, independent readback and explicit restore',async()=>{
 const{trial,calls,firmware}=fixture();
 await trial.connect(firmware);
 assert.equal(trial.snapshot().original,.4);
 assert.deepEqual(calls,[]);
 await assert.rejects(()=>trial.apply(false),/confirm/i);
 await trial.apply(true);
 assert.equal(trial.snapshot().current.list[0].cutoff,.45);
 assert.equal(trial.snapshot().restorePending,true);
 await assert.rejects(()=>trial.apply(true),/one change/i);
 await trial.restore();
 assert.deepEqual(calls.map(x=>x.value),[.45,.4]);
 assert.equal(trial.snapshot().current.list[0].cutoff,.4);
 assert.equal(trial.snapshot().restorePending,false);
 assert.equal(trial.snapshot().phase,'restored');
});

test('diagnostic firmware reads without offering any writes',async()=>{
 const{trial,calls,firmware}=fixture({firmware:'1.1.2'});
 await trial.connect(firmware);
 assert.equal(trial.snapshot().current.list[0].cutoff,.4);
 assert.equal(trial.snapshot().original,null);
 await assert.rejects(()=>trial.apply(true),/unavailable/i);
 assert.deepEqual(calls,[]);
});

test('trial rejects stale hardware state before sending a write',async()=>{
 const{trial,calls,firmware,changeAtDevice}=fixture();
 await trial.connect(firmware);
 changeAtDevice(.8);
 await assert.rejects(()=>trial.apply(true),/changed/i);
 assert.deepEqual(calls,[]);
 assert.equal(trial.snapshot().restorePending,false);
});

test('a failed readback leaves recovery advice and never writes a rollback',async()=>{
 const{trial,calls,firmware}=fixture({wrongReadback:true});
 await trial.connect(firmware);
 await assert.rejects(()=>trial.apply(true),/readback/i);
 assert.equal(trial.snapshot().restorePending,true);
 await assert.rejects(()=>trial.restore());
 assert.equal(calls.length,1);
});

test('unverified stock OS and modulated live chains cannot enter write trial',async()=>{
 for(const options of [{firmwareVerified:false},{hasModulation:true}]){
  const {trial,firmware,calls}=fixture(options);
  await trial.connect(firmware);
  assert.equal(trial.snapshot().original,null);
  await assert.rejects(()=>trial.apply(true),/unavailable/);
  assert.deepEqual(calls,[]);
  await trial.disconnect();
 }
});

test('reconnect cannot reuse the same physical port before delayed close completes',async()=>{
 let finishClose;
 let reads=0;
 const trial=createHardwareTrial({makeTransport:()=>({
  connect:async()=>({model:'EP-2350',firmware:'1.1.2',firmwareVerified:true}),
  readState:async()=>{reads++;return {source:'stored-config',slot:0,list:[{effect:'SAMPLE'}],
   presets:Array.from({length:4},(_,slot)=>({slot,present:slot===0,rows:[]}))};},
  disconnect:()=>new Promise(resolve=>{finishClose=resolve;}),
  onDisconnect:()=>{}
 })});
 await trial.connect('1.1.2');
 const pending=trial.disconnect();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(trial.snapshot().busy,true);
 await assert.rejects(()=>trial.connect('1.1.2'),/Disconnect and resolve/);
 finishClose();
 await pending;
 assert.equal(trial.snapshot().busy,false);
 await trial.connect('1.1.2');
 assert.equal(reads,2);
 // Do not start a second unresolved close in this synthetic scenario.
});

test('a late readback after transport ownership loss cannot authorize restore',async()=>{
 let value=.4,reads=0,finishRead,readStarted,lose;
 const calls=[];
 const reading=new Promise(resolve=>{readStarted=resolve;});
 const trial=createHardwareTrial({makeTransport:()=>({
  connect:async()=>({model:'EP-2350',firmware:'1.0.8',firmwareVerified:true}),
  readState:async()=>{
   if(++reads===3){readStarted();await new Promise(resolve=>{finishRead=resolve;});}
   return{slot:0,list:[{effect:'LOWPASS',cutoff:value}],hasModulation:false};
  },
  writeParameter:async update=>{calls.push(update);value=update.value;return true;},
  onDisconnect:fn=>{lose=fn;},
  disconnect:async()=>{}
 })});
 await trial.connect('1.0.8');
 const apply=trial.apply(true).then(()=>null,error=>error);
 await reading;
 lose(Error('Serial disconnected'));
 finishRead();
 assert.match((await apply)?.message||'',/Serial disconnected|Live session lost/);
 assert.equal(trial.snapshot().state,'disconnected');
 assert.equal(trial.snapshot().phase,'uncertain');
 assert.equal(trial.snapshot().current,null);
 assert.equal(trial.snapshot().restorePending,true);
 await assert.rejects(()=>trial.restore(),/recovery is unavailable/);
 assert.equal(calls.length,1);
 await trial.disconnect();
});

test('transport disconnect after verified apply immediately reports uncertain restoration',async()=>{
 let value=.4,lose;
 const calls=[];
 const trial=createHardwareTrial({makeTransport:()=>({
  connect:async()=>({model:'EP-2350',firmware:'1.0.8',firmwareVerified:true}),
  readState:async()=>({slot:0,list:[{effect:'LOWPASS',cutoff:value}],hasModulation:false}),
  writeParameter:async update=>{calls.push(update);value=update.value;return true;},
  onDisconnect:fn=>{lose=fn;},
  disconnect:async()=>{}
 })});
 await trial.connect('1.0.8');
 await trial.apply(true);
 assert.equal(trial.snapshot().phase,'changed');
 lose(Error('Serial disconnected'));
 assert.equal(trial.snapshot().state,'disconnected');
 assert.equal(trial.snapshot().current,null);
 assert.equal(trial.snapshot().phase,'uncertain');
 assert.equal(trial.snapshot().restorePending,true);
 await assert.rejects(()=>trial.restore(),/recovery is unavailable/);
 assert.equal(calls.length,1);
 await trial.disconnect();
});

for(const stage of ['apply','restore'])test('loss between verified '+stage+' readback and trial completion cannot report success',async()=>{
 let value=.4,reads=0,lose,lost=false;
 const calls=[];
 const trial=createHardwareTrial({makeTransport:()=>({
  connect:async()=>({model:'EP-2350',firmware:'1.0.8',firmwareVerified:true}),
  readState:async()=>{
   if(++reads===(stage==='apply'?3:5)){
    // Deliver disconnect in the microtask between the lower-level verified
    // state and the caller receiving completion, without timers.
    const loseWhenVerified=(remaining=20)=>{
     if(trial.snapshot().state==='verified'){
      const afterBoundary=hops=>{
       if(hops>0)queueMicrotask(()=>afterBoundary(hops-1));
       else{lost=true;lose(Error('Serial disconnected'));}
      };
      afterBoundary(4);
     }else if(remaining>0)queueMicrotask(()=>loseWhenVerified(remaining-1));
    };
    queueMicrotask(()=>loseWhenVerified());
   }
   return{slot:0,list:[{effect:'LOWPASS',cutoff:value}],hasModulation:false};
  },
  writeParameter:async update=>{calls.push(update);value=update.value;return true;},
  onDisconnect:fn=>{lose=fn;},
  disconnect:async()=>{}
 })});
 await trial.connect('1.0.8');
 if(stage==='restore')await trial.apply(true);
 const failure=await (stage==='apply'?trial.apply(true):trial.restore()).then(()=>null,error=>error);
 assert.equal(lost,true);
 assert.match(failure?.message||'',/Serial disconnected|Live session lost/);
 assert.equal(trial.snapshot().phase,'uncertain');
 assert.equal(trial.snapshot().restorePending,true);
 assert.equal(trial.snapshot().state,'disconnected');
 await assert.rejects(()=>trial.restore(),/recovery is unavailable/);
 assert.equal(calls.length,stage==='apply'?1:2);
 await trial.disconnect();
});
