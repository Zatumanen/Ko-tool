import test from 'node:test';
import assert from 'node:assert/strict';

import{captureSampleFolderDrop as capture,discoverSampleFolderFiles as discover}from '../js/ep133/ui/sampleFolderDiscovery.js';

const wave=(name='item.wav',size=8,type='audio/wav')=>{
 const file=new File([new Uint8Array(size)],name,{type});
 file.arrayBuffer=()=>{throw new Error('Discovery must not read file bytes');};
 return file;
};
const entry=(value)=>({name:value.name,isFile:true,isDirectory:false,file:resolve=>resolve(value)});
const dir=(name,pages=[],onRead=()=>{})=>({name,isDirectory:true,isFile:false,createReader(){let i=0;return{readEntries(resolve,reject){onRead();const page=pages[i++];if(page instanceof Error)reject(page);else resolve(page===undefined?[]:page);}};}});
const item=(value,file=null)=>({kind:'file',webkitGetAsEntry:()=>value,getAsFile:()=>file});
const folderItem=value=>({kind:'file',webkitGetAsEntry:()=>value,getAsFile(){throw new Error('Do not access a directory placeholder');}});
const drop=(...items)=>({items,get files(){throw new Error('Do not fall back to DataTransfer.files for folders');}});
const snapshot=(root,...others)=>capture(drop(folderItem(root),...others));
const discoverRoot=(root,...others)=>discover(snapshot(root,...others));

test('ordinary file and non-file drops opt out without touching FileList or bytes',()=>{
 const f=wave();
 assert.equal(capture(drop(item(entry(f),f))),null);
 assert.equal(capture(drop({kind:'string'})),null);
 assert.equal(capture({files:[f]}),null);
});

test('captures mixed native directory, loose File and null-entry loose File synchronously before data store expires',async()=>{
 const folderFile=wave('inside.wav'),loose=wave('outside.wav'),fallback=wave('no-entry.wav');
 const beforePath=folderFile.webkitRelativePath;
 let valid=true;const guarded=(value,actual)=>({kind:'file',webkitGetAsEntry(){assert.equal(valid,true);return value;},getAsFile(){assert.equal(valid,true);return actual;}});
 const folder=dir('KIT',[[entry(folderFile)]]);
 const token=capture(drop(guarded(folder,null),guarded(entry(loose),loose),guarded(null,fallback)));
 valid=false;
 const result=await discover(token);
 assert.deepEqual(result.files,[folderFile,loose,fallback]);
 assert.deepEqual(result.sourcePaths,['KIT/inside.wav','outside.wav','no-entry.wav']);
 assert.equal(result.excludedCount,0);
 assert.ok(Object.isFrozen(result));assert.ok(Object.isFrozen(result.files));assert.ok(Object.isFrozen(result.sourcePaths));
 assert.equal(folderFile.webkitRelativePath,beforePath,'never modify the original File');
});

test('reads every directory page before planning, walks nested paths, orders siblings deterministically',async()=>{
 const a=wave('a.wav'),z=wave('z.wav'),same=wave('a.wav');
 const bulk=Array.from({length:100},(_,i)=>entry(wave(`${String(i).padStart(3,'0')}.wav`))).reverse();
 let calls=0;
 const result=await discoverRoot(dir('Root',[[entry(z),...bulk.slice(0,99)],[dir('nested',[[entry(same)]]),bulk.at(-1),entry(a)]],()=>calls++));
 assert.equal(calls,3);assert.equal(result.files.length,103);
 assert.deepEqual(result.sourcePaths.slice(-3),['Root/a.wav','Root/nested/a.wav','Root/z.wav']);
 assert.equal(result.files.at(-3),a);assert.equal(result.files.at(-2),same);assert.notEqual(result.files.at(-3),result.files.at(-2));
});

test('single eligible file stays a folder-origin result; mixed ignored files are counted explicitly',async()=>{
 const eligible=wave('source.custom',8,'audio/x-custom');
 const result=await discoverRoot(dir('KIT',[[entry(eligible),entry(wave('._kick.wav')),
  dir('__MACOSX',[[entry(wave('foo.wav'))]]),entry(wave('empty.wav',0)),entry(wave('notes.txt',10,'text/plain'))]]));
 assert.deepEqual(result.files,[eligible]);assert.deepEqual(result.sourcePaths,['KIT/source.custom']);assert.equal(result.excludedCount,4);
 const result2=await discoverRoot(dir('KIT',[[entry(wave('take.wav',8,''))]]));
 assert.equal(result2.files.length,1);
});

test('empty and unsupported folders fail differently; no placeholder or partial plan',async()=>{
 await assert.rejects(discoverRoot(dir('EMPTY')),/No files/i);
 await assert.rejects(discoverRoot(dir('KIT',[[entry(wave('empty.wav',0)),entry(wave('note.txt',4,'text/plain'))]])),/No supported.*2/i);
});

test('later page error preserves reason and aborts even when earlier page is readable',async()=>{
 const good=wave();let gets=0;const earlier={...entry(good),file:resolve=>{gets++;resolve(good);}};
 const failure=new Error('Directory disappeared');
 await assert.rejects(discoverRoot(dir('KIT',[[earlier],failure])),error=>/KIT.*Directory disappeared/.test(error.message)&&error.cause===failure);
 assert.equal(gets,0,'must not begin partial success after incomplete enumeration');
});

test('unreadable deep file aborts the whole discovered selection without returning readable siblings',async()=>{
 const bad=new Error('File disappeared');
 const unreadable={name:'bad.wav',isFile:true,isDirectory:false,file:(_,reject)=>reject(bad)};
 await assert.rejects(discoverRoot(dir('KIT',[[entry(wave('good.wav')),dir('Sub',[[unreadable]])]])),error=>/KIT\/Sub\/bad.wav.*File disappeared/.test(error.message)&&error.cause===bad);
});

test('mixed folder with uncapturable loose item is refused instead of silently omitting that item',()=>{
 assert.throws(()=>snapshot(dir('KIT'),item(null,null)),/Could not read.*dropped file/i);
 assert.throws(()=>snapshot(dir('KIT'),{kind:'file',webkitGetAsEntry(){throw Error('capture failed');},getAsFile:()=>wave()}),/capture failed/i);
});

test('malformed nested page or unknown entry aborts before any selected result',async()=>{
 await assert.rejects(discoverRoot(dir('KIT',[[dir('bad',[{length:0}])]])),/invalid.*page/i);
 await assert.rejects(discoverRoot(dir('KIT',[[null]])),/invalid.*entry/i);
 await assert.rejects(discoverRoot(dir('KIT',[[{name:'bad',isFile:false,isDirectory:false}]])),/invalid.*entry/i);
 await assert.rejects(discoverRoot(dir('KIT',[[{...entry(wave()),isDirectory:true}]])),/invalid.*entry/i);
});

test('malformed path segment or mismatched File name cannot be flattened into slot prefix',async()=>{
 for(const name of ['..','.','a/b','a\\b','a\n007.wav','']){
  await assert.rejects(discoverRoot(dir('KIT',[[dir(name,[[entry(wave())]])]])),/invalid.*name/i);
 }
 const bad={...entry(wave('different.wav')),name:'007 request.wav'};
 await assert.rejects(discoverRoot(dir('KIT',[[bad]])),/name.*changed|mismatch/i);
});

test('repeated path fails closed; same basename in different directories is not deduplicated',async()=>{
 const e=entry(wave('same.wav'));
 await assert.rejects(discoverRoot(dir('KIT',[[e],[e]])),/duplicate/i);
 const secondDir=dir('B',[[entry(wave('same.wav'))]]);
 const result=await discoverRoot(dir('KIT',[[secondDir,dir('A',[[e]])]]));
 assert.deepEqual(result.sourcePaths,['KIT/A/same.wav','KIT/B/same.wav']);
});

test('oversized candidate is refused based on declared size before any read',async()=>{
 const big=wave('big.wav');Object.defineProperty(big,'size',{value:256*1024*1024+1});
 await assert.rejects(discoverRoot(dir('KIT',[[entry(big)]])),/256 MiB/i);
});

test('999 sample-slot ceiling does not silently truncate a folder',async()=>{
 const entries=Array.from({length:1000},(_,i)=>entry(wave(`${i}.wav`)));
 const result=await discoverRoot(dir('KIT',[entries.slice(0,999)]));assert.equal(result.files.length,999);
 await assert.rejects(discoverRoot(dir('KIT',[entries])),/999/i);
});

test('entry, directory depth and long path budgets refuse malformed or excessively large traversal',async()=>{
 const entries=Array.from({length:10000},(_,i)=>entry(wave(`${i}.txt`,1,'text/plain')));
 await assert.rejects(discoverRoot(dir('KIT',[entries])),/entry limit/i);
 let root=entry(wave());for(let i=0;i<66;i++)root=dir(`d${i}`,[[root]]);
 await assert.rejects(discoverRoot(root),/depth limit/i);
 root=entry(wave());for(let i=0;i<20;i++)root=dir('x'.repeat(250),[[root]]);
 await assert.rejects(discoverRoot(root),/path limit/i);
});

test('stale assertion during directory read prevents visiting children or resolving a plan',async()=>{
 let release;let callbackStarted;const started=new Promise(resolve=>{callbackStarted=resolve;});
 const root={name:'KIT',isDirectory:true,isFile:false,createReader:()=>({readEntries(resolve){release=resolve;callbackStarted();}})};
 const token=snapshot(root);let stale=false,reads=0;
 const pending=discover(token,{assertCurrent(){if(stale)throw Error('Stale folder gesture');}});
 await started;stale=true;
 release([{...entry(wave()),file(){reads++;}}]);
 await assert.rejects(pending,/Stale folder gesture/);assert.equal(reads,0);
});

test('AbortSignal cancels a held callback; late resolution cannot start another page or produce files',async()=>{
 let release,startedResolve;const started=new Promise(resolve=>{startedResolve=resolve;});let pageCalls=0,reads=0;
 const root={name:'KIT',isDirectory:true,isFile:false,createReader:()=>({readEntries(resolve){pageCalls++;release=resolve;startedResolve();}})};
 const aborter=new AbortController();const pending=discover(snapshot(root),{signal:aborter.signal});
 await started;aborter.abort();await assert.rejects(pending,{name:'AbortError'});
 release([{...entry(wave()),file(){reads++;}}]);
 await Promise.resolve();assert.equal(pageCalls,1);assert.equal(reads,0);
});

test('finite total page budget rejects a pathological fragmented directory tree',async()=>{
 const pages=Array.from({length:5001},(_,i)=>[dir(`empty-${i}`)]);
 await assert.rejects(discoverRoot(dir('KIT',pages)),/page limit/i);
});

test('uncertain dropped entry capture cannot downgrade a possible directory to a loose-file upload',()=>{
 const good=wave('loose.wav'),broken=Error('dropped directory entry unavailable');
 const bad={kind:'file',webkitGetAsEntry(){throw broken;},getAsFile:()=>null};
 for(const items of [[bad,item(entry(good),good)],[item(entry(good),good),bad]]){
  assert.throws(()=>capture({items,files:[good]}),error=>/dropped directory entry unavailable/.test(error.message)&&error.cause===broken);
 }
});

test('malformed dropped entry cannot hide a potential directory behind a loose WAV fallback',()=>{
 const good=wave('loose.wav'),invalid=item({name:'KIT',isFile:false,isDirectory:false},null);
 for(const items of [[invalid,item(entry(good),good)],[item(entry(good),good),invalid]]){
  assert.throws(()=>capture({items,files:[good]}),/Invalid dropped entry/);
 }
});

test('legitimate loose File drops opt out when entry API is unavailable or returns null',()=>{
 const good=wave('loose.wav');
 assert.equal(capture(drop({kind:'file',getAsFile:()=>good})),null);
 assert.equal(capture(drop(item(null,good))),null);
});
