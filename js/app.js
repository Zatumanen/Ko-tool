import{installModalFocus}from './modalFocus.js';
window.addEventListener('DOMContentLoaded',installModalFocus);
import{inspectBrowserCapabilities}from './platformSupport.js?v=20261008-1';
import{createAudioContext,processAudioInputs,getPreset}from './audio/processor.js?v=20261008-1';
import{selectAudioImportFiles,describeAudioImportFailure}from './audio/importPolicy.js';
import{createZip}from './zip.js?v=20260921-7';
import{outputFileName,folderOutputFileName,uniqueOutputPath}from './output-name.js';
import{pickerTypesForFile}from './save-file.js';
import{createConverterSrcSession}from './audio/converter-src-session.js';
const state={ctx:null,results:[],folderResults:[],folderName:'',cancelled:false,urls:new Set(),startedAt:0,folderZipGeneration:0,folderZipEnabled:false};
window.__speedUpperCutFiles=window.__speedUpperCutFiles||new Map();let openPreviewPromise=null;const loadPreview=()=>openPreviewPromise||(openPreviewPromise=import('./player.js?v=20261001-1').then(m=>m.openPreview));let waveformEditorPromise=null;const loadWaveformEditor=()=>waveformEditorPromise||(waveformEditorPromise=import('./waveform-editor.js?v=20261001-1').then(m=>m.openWaveformEditor));
// Clear and newer result-window requests supersede pending lazy imports.
let resultWindowIntent=0;
// Ignore delayed directory enumeration after a newer selection or Clear.
let importIntent=0;
let ep133BrowserPromise=null;const loadEp133Browser=()=>ep133BrowserPromise||(ep133BrowserPromise=import('./ep133/ui.js?v=20261001-1'));
const $=id=>document.getElementById(id);const selected=g=>document.querySelector(`.win95-list[data-group="${g}"] .list-item.selected`)?.dataset.value||(g==='fidelity'?'hi':'stereo');const selectedPlaymode=()=>document.querySelector('.playmode-control .list-item.selected')?.dataset.value||'oneshot';const status=t=>$('status-bar').textContent=t;const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]));const bytes=n=>n<1024?`${n} B`:n<1048576?`${(n/1024).toFixed(1)} KB`:`${(n/1048576).toFixed(1)} MB`;
function appendError(message){
  const log=$('errors-tab');
  if(log.querySelector('.fa-check-circle'))log.replaceChildren();
  log.insertAdjacentHTML('beforeend','<div><i class="fas fa-times-circle"></i> '+esc(message)+'</div>');
}
function showError(message){const box=$('error-dialog');if(!box)return;$('error-message').textContent=String(message||'Unknown error');box.style.display='flex';$('error-ok').focus();}function hideError(){$('error-dialog').style.display='none';}
async function saveBlob(blob,name,{reportError=showError,canStartFallback=()=>true}={}){
  try{
    let handle;
    if(typeof window.showSaveFilePicker==='function'){
      try{
        handle=await window.showSaveFilePicker({suggestedName:name,types:pickerTypesForFile(name,blob?.type)});
      }catch(error){
        if(error?.name==='AbortError')return null;
        // A browser without an available picker can still offer the ordinary download.
        // A refusal or a failure after selecting a destination must not switch paths.
        if(!['SecurityError','InvalidStateError'].includes(error?.name))throw error;
      }
    }
    if(handle){
      const writer=await handle.createWritable();
      try{
        await writer.write(blob);
        await writer.close();
      }catch(error){
        try{await writer.abort?.();}catch{}
        throw error;
      }
      return 'saved';
    }
    if(!canStartFallback())return null;
    const anchor=document.createElement('a'),url=URL.createObjectURL(blob);
    try{
      anchor.href=url;
      anchor.download=name;
      anchor.click();
    }finally{
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }
    return 'download-requested';
  }catch(error){
    reportError(`Could not save ${name}: ${error?.message||error}. Try Download again to choose a writable location.`);
    return null;
  }
}
function progress(v,text,i,total){
  const resampling=v===.55;
  $('progress-fill').hidden=resampling;
  $('progress-fill').style.width=`${v*100}%`;
  $('progress-text').textContent=resampling?'Resampling ×2':`${Math.round(v*100)}%`;
  $('current-file').textContent=text;
  $('file-count').textContent=`File: ${i}/${total}`;
  $('progress-time').textContent=`Time: ${Math.max(0,Math.round((performance.now()-state.startedAt)/1000))}s`;
}
function updateStats(){
  const all=state.results;
  if(!all.length){$('stats-tab').innerHTML='<div><i class="fas fa-chart-pie"></i> No statistics yet.</div>';return;}
  const sourceFiles=all.reduce((sum,item)=>sum+(Number(item.file?.size)||0),0);
  const readyWavs=all.reduce((sum,item)=>sum+(Number(item.result?.blob?.size)||0),0);
  const optimized=all.reduce((sum,item)=>sum+(Number(item.result?.epStorage?.bytes)||0),0);
  const comparable=all.filter(item=>Number.isFinite(Number(item.result?.sourceEpStorage?.bytes)));
  const direct=comparable.reduce((sum,item)=>sum+Number(item.result.sourceEpStorage.bytes),0);
  const complete=comparable.length===all.length;
  const change=complete&&direct>0?(optimized/direct-1)*100:null;
  const directLabel=complete?bytes(direct):`N/A (${all.length-comparable.length} incompatible source${all.length-comparable.length===1?'':'s'})`;
  const changeLabel=change==null?'':change<=0
    ?`<div>Saved: ${Math.abs(change).toFixed(1)}%</div>`
    :`<div>Increased: ${change.toFixed(1)}%</div>`;
  $('stats-tab').innerHTML=
    `<div><i class="fas fa-chart-pie"></i> Processed ${all.length} file(s)</div>`+
    `<div><b>FILE SIZE</b></div><div>Source files: ${bytes(sourceFiles)}</div><div>EP-ready WAVs: ${bytes(readyWavs)}</div>`+
    `<div><b>EP STORAGE</b></div><div>Direct import estimate: ${directLabel}</div><div>SpeedUpperCut: ${bytes(optimized)}</div>`+
    changeLabel;
}
// A pending export belongs to the editor that requested it, not a
// replacement editor or a new results list after Clear.
async function exportEditedChops(outputs,outputName,sourceName,isCurrent){
  if(!isCurrent())return;
  const chopBase=outputName.replace(/\.wav$/i,'');
  const files=outputs.map((output,index)=>({
    path:`${chopBase}_${String(index+1).padStart(2,'0')}.wav`,blob:output.blob
  }));
  const zip=await createZip(files,{strictPaths:true,shouldCancel:()=>!isCurrent()});
  if(!isCurrent())return;
  // After handing off to the browser finish the chosen save, but an old
  // save's receipt can't speak for a newer workspace.
  const save=await saveBlob(zip,`${chopBase}_chops.zip`,{
    reportError:message=>{if(isCurrent())showError(message);},
    canStartFallback:isCurrent
  });
  if(!save||!isCurrent())return;
  const action=save==='saved'?'Exported':'Download requested for';
  status(`${action} ${outputs.length} chops: ${sourceName}`);
  $('log-tab').insertAdjacentHTML('beforeend',`<div><i class="fas fa-cut"></i> ${action} ${outputs.length} chops from ${esc(sourceName)}</div>`);
}
function renderFileResult(item){const list=$('results-list');if(list.querySelector('.empty-results'))list.innerHTML='';const row=document.createElement('div');row.className='result-item';row.draggable=true;const dragId=(crypto?.randomUUID?.()||String(Date.now())+Math.random());const {outputName}=item;const syncDragPayload=()=>window.__speedUpperCutFiles.set(dragId,{...item});syncDragPayload();row.dataset.dragId=dragId;row.addEventListener('dragstart',event=>{syncDragPayload();const selected=[...list.querySelectorAll('.result-item.selected')].map(row=>row.dataset.dragId).filter(Boolean);const ids=selected.includes(dragId)?selected:[dragId];if(!selected.includes(dragId)){for(const r of list.querySelectorAll('.result-item.selected'))r.classList.remove('selected');row.classList.add('selected');}event.dataTransfer.setData('application/x-speeduppercut-result',dragId);event.dataTransfer.setData('application/x-speeduppercut-results',JSON.stringify(ids));event.dataTransfer.effectAllowed='copy';row.classList.add('dragging');});row.addEventListener('dragend',()=>row.classList.remove('dragging'));row.addEventListener('click',event=>{if(event.target.closest('button'))return;const rows=[...list.querySelectorAll('.result-item')],selectedRows=rows.filter(r=>r.classList.contains('selected'));if(event.shiftKey&&selectedRows.length){const anchor=rows.indexOf(selectedRows.at(-1)),index=rows.indexOf(row);if(!event.ctrlKey&&!event.metaKey)for(const r of rows)r.classList.remove('selected');for(let i=Math.min(anchor,index);i<=Math.max(anchor,index);i++)rows[i].classList.add('selected');}else if(event.ctrlKey||event.metaKey)row.classList.toggle('selected');else{for(const r of rows)r.classList.remove('selected');row.classList.add('selected');}});const name=document.createElement('span');name.className='result-name';name.textContent=outputName;const edit=document.createElement('button');edit.type='button';edit.className='download edit-waveform';edit.textContent='Edit';edit.onclick=async()=>{const intent=++resultWindowIntent;try{document.querySelector('#preview-window .preview-close')?.click();const openWaveformEditor=await loadWaveformEditor();if(intent!==resultWindowIntent)return;let owner;const isCurrent=()=>intent===resultWindowIntent&&owner?.isConnected;openWaveformEditor(item,{state,createAudioContext,showError:message=>{if(isCurrent())showError(message);},onExportChops:outputs=>exportEditedChops(outputs,outputName,item.file.name,isCurrent),onApply:async edited=>{const oldUrl=item.url;if(oldUrl){state.urls.delete(oldUrl);URL.revokeObjectURL(oldUrl);}item.result={...item.result,...edited,buffer:edited.buffer,blob:edited.blob,epStorage:edited.epStorage,edit:edited.edit};item.url=URL.createObjectURL(edited.blob);state.urls.add(item.url);row.classList.add('edited');row.dataset.edited='true';syncDragPayload();updateStats();if(item.fromFolder&&state.folderResults.includes(item)&&state.folderZipEnabled)void createFolderZip({refresh:true});status(`Edited: ${item.file.name} · ${edited.epStorage.duration.toFixed(3)}s`);$('log-tab').insertAdjacentHTML('beforeend',`<div><i class="fas fa-wave-square"></i> Edited ${esc(item.file.name)} · crop ${edited.edit.start.toFixed(3)}s–${edited.edit.end.toFixed(3)}s · gain ${edited.edit.gainDb} dB${edited.edit.normalize?' · normalized':''}</div>`);}});owner=$('waveform-editor');}catch(e){if(intent===resultWindowIntent)showError(e?.message||e);}};const preview=document.createElement('button');preview.type='button';preview.className='download';preview.textContent='Preview';preview.onclick=async()=>{const intent=++resultWindowIntent;try{const openPreview=await loadPreview();if(intent===resultWindowIntent)openPreview(item,{state,saveBlob,esc,createAudioContext});}catch(e){if(intent===resultWindowIntent)showError(e?.message||e);}};const dl=document.createElement('button');dl.className='download';dl.type='button';dl.textContent='Download';dl.onclick=()=>saveBlob(item.result.blob,name.textContent);name.id='converted-'+dragId;
name.title=outputName;
for(const action of [edit,preview,dl])action.setAttribute('aria-describedby',name.id);
row.append(name,edit,preview,dl);list.appendChild(row);}let folderZipQueue=Promise.resolve();
function resetFolderZip(){
  state.folderZipGeneration++;
  state.folderZipEnabled=false;
  $('folder-download-area').innerHTML='';
}
function createFolderZip({refresh=false}={}){
  if(!state.folderResults.length)return;
  const generation=++state.folderZipGeneration;
  state.folderZipEnabled=true;
  $('folder-download-area').innerHTML='';
  // Skip superseded jobs before capturing their WAVs and never pack two archives at once.
  const build=folderZipQueue.then(async()=>{
    if(generation!==state.folderZipGeneration)return;
    if(!refresh&&state.cancelled){state.folderZipEnabled=false;return;}
    const root=state.folderName,folderName=root||'Processed Folder';
    const usedNames=new Set();const files=state.folderResults.map(item=>{const original=item.file.webkitRelativePath||item.file.name;const parts=original.split('/');parts[parts.length-1]=folderOutputFileName(item.file.name);const relative=(root?parts.slice(1):parts).join('/');const name=folderName+'_x2/'+relative;return{path:uniqueOutputPath(name,usedNames),blob:item.result.blob};});
    if(!refresh)status('Creating processed folder ZIP...');
    try{
      const blob=await createZip(files,{strictPaths:true,shouldCancel:()=>!refresh&&state.cancelled});
      if(generation!==state.folderZipGeneration)return;
      if(!refresh&&state.cancelled){state.folderZipEnabled=false;return;}
      const button=document.createElement('button');
      button.className='folder-download';
      button.textContent=`Download ${folderName} (${files.length} files)`;
      button.onclick=()=>saveBlob(blob,`${folderName}_x2.zip`);
      $('folder-download-area').appendChild(button);
    }catch(error){
      if(generation!==state.folderZipGeneration)return;
      if(!refresh){state.folderZipEnabled=false;throw error;}
      showError(`Could not update the folder ZIP: ${error?.message||error}. Individual WAV downloads are still available. Apply another edit to retry.`);
    }
  });
  folderZipQueue=build.catch(()=>{});
  return build;
}
function commonFolderRoot(files){
  const first=files[0]?.webkitRelativePath?.split('/')[0];
  return first&&files.every(file=>file.webkitRelativePath?.startsWith(first+'/'))?first:null;
}
async function filesFromDropEntries(entries){
  const files=[],readFailures=[];
  const walk=async(entry,relative='')=>{
    if(!entry)return;
    const path=relative+entry.name;
    try{
      if(entry.isFile){
        const file=await new Promise((resolve,reject)=>entry.file(resolve,reject));
        try{Object.defineProperty(file,'webkitRelativePath',{value:relative?relative+file.name:'',configurable:true});}catch{}
        files.push(file);
      }else if(entry.isDirectory){
        const reader=entry.createReader();
        for(;;){
          const children=await new Promise((resolve,reject)=>reader.readEntries(resolve,reject));
          if(!children.length)break;
          for(const child of children)await walk(child,path+'/');
        }
      }
    }catch(error){
      readFailures.push(path+': '+(error?.message||error?.name||'Unknown error'));
    }
  };
  for(const entry of entries)await walk(entry);
  return{files,readFailures};
}
function folderReadSummary(readFailures){
  return readFailures.length+' dropped '+(readFailures.length===1?'entry':'entries')+' could not be read';
}
function addFiles(list,fromFolder=false,readFailures=[]){
  if($('overlay').style.display==='flex'){
    showError('Finish or cancel the current processing batch before adding more files.');
    return;
  }
  for(const failure of readFailures){
    appendError(failure);
    $('log-tab').insertAdjacentHTML('beforeend','<div><i class="fas fa-exclamation-triangle"></i> Could not read '+esc(failure)+'</div>');
  }
  const {accepted:files,ignored}=selectAudioImportFiles(list);
  if(!files.length){
    if(readFailures.length){
      const summary=folderReadSummary(readFailures);
      status(summary);
      showError(summary+'. No usable audio files found. See Errors tab for details.');
    }else{
      showError('No usable audio files found. Hidden macOS metadata, empty files and non-audio files are ignored.');
    }
    return;
  }
  if(fromFolder){
    state.folderResults=[];state.folderName=commonFolderRoot(files);resetFolderZip();
  }
  state.cancelled=false;
  $('memory-warning').style.display=files.reduce((n,f)=>n+f.size,0)>150*1024*1024?'block':'none';
  status('Selected '+files.length+' audio file(s)'+(ignored?' · ignored '+ignored+' metadata/unsupported file(s)':''));
  $('log-tab').insertAdjacentHTML('beforeend',
    '<div><i class="fas fa-file-import"></i> Added '+files.length+' audio file(s)'+(fromFolder?' from folder':'')+
    (ignored?' · Ignored '+ignored+' unsupported, empty or macOS metadata file(s)':'')+'</div>');
  void process(files,fromFolder,{ignored,readFailures});
}
async function process(files,isFolder,{ignored=0,readFailures=[]}={}){
  if(!files.length||$('overlay').style.display==='flex')return;
  state.cancelled=false;
  state.startedAt=performance.now();
  const initialIntent=resultWindowIntent;
  $('overlay').style.display='flex';
  const failures=[],batch=[];
  // Ordinary downloads share one visible result list across imports.
  // Folder member paths have their own independent ZIP namespace.
  const usedNames=new Set(isFolder?[]:state.results.filter(item=>!item.fromFolder)
    .map(item=>item.outputName.toLocaleLowerCase('en-US')));
  let srcSession;
  try{
    srcSession=createConverterSrcSession();
    state.srcSession=srcSession;
    state.ctx=state.ctx||createAudioContext();
    const fidelity=selected('fidelity'),channels=selected('channels');
    const playmode=selectedPlaymode(),p=getPreset(fidelity);
    for await(const {file:f,result:r,index:i} of processAudioInputs(files,{
      fidelity,channels,playmode,autoTrim:$('auto-trim').checked,context:state.ctx
    },{
      onStart:(f,i,total)=>progress(0,f.name,i+1,total),
      progress:(v,phase,i,total,f)=>progress(v,f.name+' · '+phase,i+1,total),
      shouldCancel:()=>state.cancelled,
      referenceModuleProvider:srcSession.moduleProvider,
      onFileError:(error,file,index,total)=>{
        const description=describeAudioImportFailure(error,file);
        failures.push(description);
        appendError(description);
        $('log-tab').insertAdjacentHTML('beforeend',
          '<div><i class="fas fa-exclamation-triangle"></i> Skipped '+esc(file.webkitRelativePath||file.name)+
          ' ('+(index+1)+'/'+total+') · See Errors tab</div>');
      }
    })){
      const url=URL.createObjectURL(r.blob);
      state.urls.add(url);
      const outputName=isFolder?folderOutputFileName(f.name):uniqueOutputPath(outputFileName(f.name),usedNames);
      const item={file:f,result:r,url,fidelity,channels,playmode:r.playmode,fromFolder:!!isFolder,outputName};
      batch.push(item);
      // Stats track all retained result rows; the folder ZIP tracks only the latest folder.
      state.results.push(item);
      if(isFolder)state.folderResults.push(item);
      renderFileResult(item);
      $('log-tab').insertAdjacentHTML('beforeend',
        '<div><i class="fas fa-check-circle"></i> '+esc(f.name)+' → x2 · '+p.label+' '+p.sampleRate+
        ' Hz · 16-bit PCM · WAV · '+(r.channels===1?'mono':'stereo')+(channels==='original'?' (original)':'')+' · '+
         (playmode==='original'?'original → '+r.playmode+(r.sourcePlaymodeDetected?'':' (no source mode; default)'):playmode)+'</div>');
    }
    srcSession.dispose();
    state.srcSession=srcSession=null;
    updateStats();
    // Preserve an exportable ZIP containing only successfully decoded inputs.
    if(isFolder&&batch.length&&!state.cancelled)await createFolderZip();
    if(state.cancelled)throw new DOMException('Processing cancelled','AbortError');
    if(initialIntent===resultWindowIntent&&!$('waveform-editor')&&!isFolder&&batch.length===1&&!state.cancelled&&failures.length===0){
      const intent=++resultWindowIntent;
      const openPreview=await loadPreview().catch(error=>{
        if(!state.cancelled&&intent===resultWindowIntent)throw error;
      });
      if(state.cancelled)throw new DOMException('Processing cancelled','AbortError');
      if(intent===resultWindowIntent)openPreview(batch[0],{state,saveBlob,esc,createAudioContext});
    }
    const summary='Processed '+batch.length+'/'+files.length+' audio file(s)'+
      (failures.length?' · '+failures.length+' could not be decoded/processed':'')+
      (ignored?' · '+ignored+' non-audio/metadata ignored':'')+
      (readFailures.length?' · '+folderReadSummary(readFailures):'');
    status(summary);
    if(failures.length||readFailures.length){
      // Do not silently claim the folder was fully converted. Completed WAVs
      // and the partial ZIP remain available for download.
      showError(summary+'. See Errors tab for the filenames and reasons. '+(batch.length?'The successful files are available.':failures[0]||readFailures[0]));
    }
  }catch(error){
    if(error?.name==='AbortError'){updateStats();status('Processing cancelled; completed files remain available.');}
    else{
      const message=String(error?.message||error);
      appendError(message);
      showError(message);
      status('Error: '+message);
    }
  }finally{
    state.srcSession=null;
    try{srcSession?.dispose();}finally{$('overlay').style.display='none';}
  }
}
function updatePlatformNotice(){
  const support=inspectBrowserCapabilities({navigatorRef:navigator,windowRef:window,documentRef:document});
  const messages=[];
  const notice=$('platform-notice');
  const folderButton=$('select-folder-button');
  if(folderButton){
    folderButton.disabled=!support.folderInput;
    folderButton.title=support.folderInput?'Select a folder of audio files':'Folder selection is unavailable. Use Select Files instead.';
  }
  if(!support.converter.supported)messages.push(support.converter.message);
  if(!support.folderInput)messages.push('Folder selection is unavailable. Use Select Files instead.');
  if(!support.savePicker)messages.push('Saving uses the browser\'s normal download flow; choose a save location in browser settings if needed.');
  if(support.mobile)messages.push('MY EP USB management requires a desktop. Audio conversion may still work here.');
  if(notice){
    notice.hidden=messages.length===0;
    notice.textContent=messages.join(' ');
    notice.style.display=messages.length?'block':'none';
  }
  return support;
}
function clearAll(){if($('overlay').style.display==='flex')return;importIntent++;resultWindowIntent++;document.querySelector('#preview-window .preview-close')?.click();document.querySelector('#waveform-editor [data-waveform-close]')?.click();if(state.ctx){try{state.ctx.close?.()}catch(e){}state.ctx=null}state.results=[];state.folderResults=[];state.folderName='';for(const u of state.urls)URL.revokeObjectURL(u);state.urls.clear();window.__speedUpperCutFiles?.clear();resetFolderZip();$('log-tab').innerHTML='<div><i class="fas fa-info-circle"></i> Drop or select audio files to begin.</div><div><i class="fas fa-tachometer-alt"></i> Files are processed at x2 speed.</div>';$('errors-tab').innerHTML='<div><i class="fas fa-check-circle"></i> No errors yet.</div>';$('stats-tab').innerHTML='<div><i class="fas fa-chart-pie"></i> No statistics yet.</div>';$('results-list').innerHTML='<div class="empty-results">Processed files will appear here with download buttons.</div>';$('memory-warning').style.display='none';status('File list cleared');}
function closeMain(){$('main-window').style.display='none';}function openMain(){$('main-window').style.display='';}
function makeDraggable(win,bar){
  if(!win||!bar||bar.dataset.dragReady)return;
  bar.dataset.dragReady='1';
  const taskbar=document.querySelector('.taskbar');
  const place=(x,y)=>{
    const maxX=Math.max(0,window.innerWidth-win.offsetWidth);
    const maxY=Math.max(0,window.innerHeight-(taskbar?.offsetHeight||0)-win.offsetHeight);
    win.style.left=Math.min(maxX,Math.max(0,x))+'px';
    win.style.top=Math.min(maxY,Math.max(0,y))+'px';
  };
  let dragging=false,dx=0,dy=0;
  bar.style.cursor='move';
  bar.style.touchAction='none';
  bar.addEventListener('pointerdown',e=>{
    if(e.button!==0||e.target.closest('button'))return;
    const r=win.getBoundingClientRect();
    win.style.position='fixed';
    win.style.transform='none';
    win.style.left=r.left+'px';
    win.style.top=r.top+'px';
    dx=e.clientX-r.left;
    dy=e.clientY-r.top;
    dragging=true;
    bar.setPointerCapture?.(e.pointerId);
  });
  bar.addEventListener('pointermove',e=>{
    if(!dragging)return;
    place(e.clientX-dx,e.clientY-dy);
  });
  const stop=e=>{
    if(!dragging)return;
    dragging=false;
    if(bar.hasPointerCapture?.(e.pointerId))bar.releasePointerCapture(e.pointerId);
  };
  bar.addEventListener('pointerup',stop);
  bar.addEventListener('pointercancel',stop);
  const fit=()=>{
    if(!win.getClientRects().length)return;
    const rect=win.getBoundingClientRect();
    win.style.position='fixed';
    win.style.transform='none';
    place(rect.left,rect.top);
  };
  window.addEventListener('resize',fit);
  // A batch may grow after a drag or while the viewport stays unchanged.
  new ResizeObserver(()=>{if(win.style.position==='fixed')fit();}).observe(win);
}
window.addEventListener('DOMContentLoaded',()=>{openMain();makeDraggable($('main-window'),document.querySelector('#main-window .title-bar'));makeDraggable($('win95-loader'),$('processing-title'));updatePlatformNotice();const drop=$('drop-zone'),fi=$('audio-upload'),folder=$('folder-upload');drop.setAttribute('role','button');drop.setAttribute('tabindex','0');drop.setAttribute('aria-label','Select or drop audio files and folders');drop.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();fi.click();}});drop.addEventListener('dragover',e=>{e.preventDefault();drop.classList.add('dragover')});drop.addEventListener('dragleave',()=>drop.classList.remove('dragover'));drop.addEventListener('drop',async e=>{e.preventDefault();drop.classList.remove('dragover');const intent=++importIntent;try{const fallback=[...e.dataTransfer.files];const entries=[...e.dataTransfer.items||[]].map(item=>item.webkitGetAsEntry?.()).filter(Boolean);const {files:traversed,readFailures}=entries.length?await filesFromDropEntries(entries):{files:[],readFailures:[]};if(intent!==importIntent)return;const files=traversed.length||readFailures.length?traversed:fallback;const fromFolder=files.some(f=>f.webkitRelativePath)||entries.some(entry=>entry.isDirectory);addFiles(files,fromFolder,readFailures);}catch(err){if(intent===importIntent)showError(err?.message||err);}});drop.addEventListener('click',e=>{if(e.target!==fi)fi.click()});fi.addEventListener('change',e=>{if(e.target.files?.length)importIntent++;addFiles(e.target.files,false);e.target.value=''});folder.addEventListener('change',e=>{if(e.target.files?.length)importIntent++;addFiles(e.target.files,true);e.target.value=''});$('select-file-button').onclick=()=>fi.click();$('select-folder-button').onclick=()=>folder.click();$('clear-button').onclick=clearAll;$('cancel-button').onclick=()=>{state.cancelled=true;status('Cancelling…');state.srcSession?.cancel()};$('error-ok').onclick=hideError;$('error-close').onclick=hideError;$('app-icon').onclick=openMain;$('app-icon').addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openMain();}});$('main-window').querySelector('.close').onclick=closeMain;$('main-window').querySelector('.minimize').onclick=closeMain;document.querySelectorAll('.win95-list').forEach(g=>{
  const items=[...g.querySelectorAll('.list-item')];
  g.setAttribute('role','listbox');
  items.forEach((item,i)=>{
    item.setAttribute('role','option');
    item.setAttribute('tabindex',item.classList.contains('selected')?'0':'-1');
    item.setAttribute('aria-selected',item.classList.contains('selected')?'true':'false');
    item.addEventListener('keydown',e=>{
      if(!['ArrowDown','ArrowRight','ArrowUp','ArrowLeft','Home','End','Enter',' '].includes(e.key))return;
      e.preventDefault();
      let next=item;
      if(e.key==='Home')next=items[0];
      else if(e.key==='End')next=items[items.length-1];
      else if(e.key==='ArrowDown'||e.key==='ArrowRight')next=items[(items.indexOf(item)+1)%items.length];
      else if(e.key==='ArrowUp'||e.key==='ArrowLeft')next=items[(items.indexOf(item)-1+items.length)%items.length];
      if(next!==item){items.forEach(x=>{x.classList.remove('selected');x.setAttribute('tabindex','-1');x.setAttribute('aria-selected','false')});next.classList.add('selected');next.setAttribute('tabindex','0');next.setAttribute('aria-selected','true');next.focus();}
    });
  });
  g.addEventListener('click',e=>{
    if(!e.target.classList.contains('list-item'))return;
    items.forEach(x=>{x.classList.remove('selected');x.setAttribute('tabindex','-1');x.setAttribute('aria-selected','false')});
    e.target.classList.add('selected');e.target.setAttribute('tabindex','0');e.target.setAttribute('aria-selected','true');e.target.focus();
  });
});document.querySelector('.playmode-control')?.addEventListener('click',e=>{if(!e.target.classList.contains('list-item'))return;const g=e.currentTarget;g.querySelectorAll('.list-item').forEach(x=>x.classList.remove('selected'));e.target.classList.add('selected')});const startButton=document.querySelector('.start-button'),startMenu=$('start-menu');
const startItems=Array.from(startMenu?.querySelectorAll('.start-menu-item')||[]);
const isStartOpen=()=>startMenu?.classList.contains('open');
function closeStartMenu(restoreFocus=false){
  startMenu?.classList.remove('open');
  startButton?.setAttribute('aria-expanded','false');
  if(restoreFocus)startButton?.focus();
}
function openStartMenu(focusIndex=null){
  startMenu?.classList.add('open');
  startButton?.setAttribute('aria-expanded','true');
  if(focusIndex!==null)startItems[focusIndex]?.focus();
}
startButton?.addEventListener('click',e=>{
  e.stopPropagation();
  if(isStartOpen())closeStartMenu();
  else openStartMenu(e.detail===0?0:null);
});
startButton?.addEventListener('keydown',e=>{
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){
    e.preventDefault();openStartMenu(e.key==='ArrowDown'?0:startItems.length-1);
  }else if(e.key==='Escape'&&isStartOpen()){
    e.preventDefault();e.stopPropagation();closeStartMenu(true);
  }else if(e.key==='Tab'&&isStartOpen())closeStartMenu();
});
startItems.forEach((item,index)=>{
  item.setAttribute('role','menuitem');item.setAttribute('tabindex','-1');
  const activate=()=>{startItems.forEach(x=>x.classList.remove('active'));item.classList.add('active');};
  item.addEventListener('click',e=>{e.stopPropagation();activate()});
  item.addEventListener('keydown',e=>{
    if(e.key==='Tab'){closeStartMenu(true);return;}
    if(!['Enter',' ','Escape','ArrowDown','ArrowUp','Home','End'].includes(e.key))return;
    e.preventDefault();e.stopPropagation();
    if(e.key==='Enter'||e.key===' ')activate();
    else if(e.key==='Escape')closeStartMenu(true);
    else if(e.key==='Home')startItems[0]?.focus();
    else if(e.key==='End')startItems[startItems.length-1]?.focus();
    else startItems[(index+(e.key==='ArrowDown'?1:-1)+startItems.length)%startItems.length]?.focus();
  });
});
document.addEventListener('click',e=>{if(isStartOpen()&&!startMenu.contains(e.target)&&!startButton?.contains(e.target))closeStartMenu();});
const myEpIcon=$('my-ep-icon');
const lazyMyEpKeydown=event=>{
  if(event.key!=='Enter'&&event.key!==' ')return;
  event.preventDefault();
  myEpIcon?.click();
};
const lazyOpenMyEp=async()=>{
  try{
    const module=await loadEp133Browser();
    module.initEp133Browser({showError});
    myEpIcon?.removeEventListener('keydown',lazyMyEpKeydown);
    myEpIcon?.click();
  }catch(error){showError(error?.message||error);}
};
myEpIcon?.addEventListener('keydown',lazyMyEpKeydown);
myEpIcon?.addEventListener('click',()=>{void lazyOpenMyEp();},{once:true});
// beforeunload is only a request to leave: another module may cancel it.
window.addEventListener('pagehide',event=>{
  const ctx=state.ctx;
  if(!ctx)return;
  try{
    if(event.persisted){
      // A cached document can return with the same preview/editor and context.
      // Their pagehide listeners stop audition; a later explicit Play resumes.
      if(ctx.state==='running')void Promise.resolve(ctx.suspend()).catch(()=>{});
    }else{
      state.ctx=null;
      void Promise.resolve(ctx.close()).catch(()=>{});
    }
  }catch{}
});status('Ready to process files');});
