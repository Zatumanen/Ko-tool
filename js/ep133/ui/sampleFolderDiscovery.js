import{assertAudioInputSize}from '../../audio/inputLimits.js';

// A My EP library has at most 999 sample slots. Bound even ignored entries
// and pagination, so a dropped directory cannot build an unbounded plan.
const MAX_FILES=999,MAX_ENTRIES=10000,MAX_PAGES=10000,MAX_DEPTH=64,MAX_PATH=4096;
const supportedExtension=/\.(wav|mp3|aac|ogg|flac|m4a|aif|aiff)$/i;
const readError=(path,error)=>new Error('Could not read '+path+': '+String(error?.message||error),{cause:error});
const cancelled=()=>new DOMException('Folder discovery cancelled.','AbortError');

/** Snapshot local drop handles while the browser drag data store is readable.
 * Return null for ordinary file drops (their existing path stays unchanged).
 * Directory placeholders in DataTransfer.files are never used as sources.
 */
export function captureSampleFolderDrop(dataTransfer){
 const roots=[];
 let folder=false,failure=null;
 for(const item of dataTransfer?.items||[]){
  if(item?.kind!=='file')continue;
  if(roots.length>=MAX_ENTRIES)throw Error('Folder discovery entry limit ('+MAX_ENTRIES+') exceeded.');
  try{
   const getEntry=item.webkitGetAsEntry||item.getAsEntry;
   const entry=typeof getEntry==='function'?getEntry.call(item):null;
   if(entry?.isDirectory===true){
    folder=true;
    roots.push(Object.freeze({entry}));
    continue;
   }
   if(entry&&(entry.isFile!==true||entry.isDirectory!==false))throw Error('Invalid dropped entry.');
   const file=item.getAsFile?.();
   if(!(file instanceof File))throw Error('File is unavailable.');
   if(entry&&entry.name!==file.name)throw Error('Dropped file name changed.');
   roots.push(Object.freeze({file}));
  }catch(error){
   failure??=readError('dropped file',error);
   // Count a failed capture as an entry, but never discover a partial batch.
   roots.push(null);
  }
 }
 // An unreadable or malformed entry may itself have been a directory.
 // Never downgrade an incomplete drop to the ordinary one-file upload path.
 if(failure)throw failure;
 if(!folder)return null;
 return Object.freeze({roots:Object.freeze(roots)});
}

const checkedPath=(parent,name)=>{
 if(typeof name!=='string'||!name||name==='.'||name==='..'||/[/\\\x00-\x1f\x7f]/.test(name))
  throw Error('Invalid folder entry name'+(parent?' in '+parent:'')+'.');
 const path=parent?parent+'/'+name:name;
 if(path.length>MAX_PATH)throw Error('Folder discovery path limit ('+MAX_PATH+') exceeded.');
 return path;
};
const validEntry=entry=>entry&&((entry.isFile===true&&entry.isDirectory===false)||
 (entry.isFile===false&&entry.isDirectory===true));

/** Discover original Files and their root-relative display paths only.
 * No audio decoding, byte reads, device access or upload authorization.
 * Local read failures, cancellation and limit violations reject the whole
 * selection. The caller must bind assertCurrent/signal to the original drop.
 */
export async function discoverSampleFolderFiles(snapshot,{assertCurrent=()=>{},signal}={}){
 const files=[],sourcePaths=[],paths=new Set();
 let excludedCount=0,localFiles=0,pages=0,entries=snapshot?.roots?.length;
 const check=()=>{if(signal?.aborted)throw cancelled();assertCurrent();};
 check();
 if(!Array.isArray(snapshot?.roots)||!snapshot.roots.length||!snapshot.roots.some(root=>root?.entry?.isDirectory===true))
  throw Error('Invalid folder drop snapshot.');
 if(entries>MAX_ENTRIES)throw Error('Folder discovery entry limit ('+MAX_ENTRIES+') exceeded.');
 const reservePath=path=>{
  if(paths.has(path))throw Error('Duplicate folder entry path: '+path+'.');
  paths.add(path);
 };
 // Entries API operations use callbacks. Abort the pending wait, not the
 // underlying OS read; any later callback is inert and cannot resume traversal.
 const read=async(path,start)=>{
  check();
  let value;
  try{
   value=await new Promise((resolve,reject)=>{
    let settled=false;
    const finish=(callback,result)=>{
     if(settled)return;
     settled=true;
     signal?.removeEventListener('abort',cancel);
     callback(result);
    };
    const cancel=()=>finish(reject,cancelled());
    if(signal?.aborted){cancel();return;}
    signal?.addEventListener('abort',cancel,{once:true});
    try{start(result=>finish(resolve,result),error=>finish(reject,error));}
    catch(error){finish(reject,error);}
   });
  }catch(error){check();throw readError(path,error);}
  check();
  return value;
 };
 const add=(file,path,name)=>{
  check();
  if(!(file instanceof File))throw Error('Invalid file returned for '+path+'.');
  if(file.name!==name)throw Error('Folder file name changed while reading '+path+'.');
  if(!Number.isSafeInteger(file.size)||file.size<0)throw Error('Invalid file size for '+path+'.');
  localFiles++;
  if(!file.size||path.split('/').some(part=>part==='__MACOSX'||part.startsWith('._'))||
    !(supportedExtension.test(file.name)||String(file.type||'').startsWith('audio/'))){
   excludedCount++;
   return;
  }
  try{assertAudioInputSize(file.size);}
  catch(error){throw readError(path,error);}
  if(files.length===MAX_FILES)throw Error('Folder contains more than '+MAX_FILES+' supported audio files. Split the selection.');
  files.push(file);
  sourcePaths.push(path);
 };
 const walk=async(entry,parent='',depth=1)=>{
  check();
  if(depth>MAX_DEPTH)throw Error('Folder discovery depth limit ('+MAX_DEPTH+') exceeded.');
  if(!validEntry(entry))throw Error('Invalid folder entry'+(parent?' in '+parent:'')+'.');
  const name=entry.name,path=checkedPath(parent,name);
  reservePath(path);
  if(entry.isFile){
   const file=await read(path,(resolve,reject)=>entry.file(resolve,reject));
   add(file,path,name);
   return;
  }
  let reader;
  try{reader=entry.createReader();}
  catch(error){throw readError(path,error);}
  const children=[];
  for(;;){
   if(++pages>MAX_PAGES)throw Error('Folder discovery page limit ('+MAX_PAGES+') exceeded.');
   const page=await read(path,(resolve,reject)=>reader.readEntries(resolve,reject));
   if(!Array.isArray(page))throw Error('Invalid folder page in '+path+'.');
   if(!page.length)break;
   entries+=page.length;
   if(entries>MAX_ENTRIES)throw Error('Folder discovery entry limit ('+MAX_ENTRIES+') exceeded.');
   for(const child of page){
    if(!validEntry(child))throw Error('Invalid folder entry in '+path+'.');
    const childName=child.name;
    checkedPath(path,childName);
    children.push({entry:child,name:childName});
   }
  }
  // Native readEntries can return platform-dependent ordering and batches.
  // Preserve the drop root order; order each directory by its own names.
  children.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  for(const child of children){
   check();
   if(child.entry.name!==child.name)throw Error('Folder entry name changed in '+path+'.');
   await walk(child.entry,path,depth+1);
  }
 };
 for(const root of snapshot.roots){
  check();
  if(root?.entry)await walk(root.entry);
  else{
   const file=root?.file,name=file?.name,path=checkedPath('',name);
   reservePath(path);
   add(file,path,name);
  }
 }
 check();
 if(!localFiles)throw Error('No files found in the dropped folders.');
 if(!files.length)throw Error('No supported non-empty audio files found. '+excludedCount+' file(s) excluded.');
 return Object.freeze({files:Object.freeze(files),sourcePaths:Object.freeze(sourcePaths),excludedCount});
}
