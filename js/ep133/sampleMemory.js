import{getEpCompatibility}from './deviceCompatibilityMatrix.js?v=20261008-1';
import{
  normalizeSampleSearchQuery,matchesSampleSearch,filterSampleSearchResults,formatSampleSearchCount
}from './ui/globalSearchController.js?v=20261001-1';

export const EP_SAMPLE_SLOT_COUNT=999;
export const EP_SAMPLE_PAGE_SIZE=29;

// The disconnected EP-133 presentation is an alias, not a second tab registry.
export const DEFAULT_SAMPLE_TABS=getEpCompatibility('TE032AS001').ui.fallbackTabs;

export function resolveSampleTabs(deviceTabs,fallbackTabs){
  const tabs=[];
  for(const tab of Array.isArray(deviceTabs)?deviceTabs:[]){
    if(typeof tab?.name!=='string'||!tab.name.trim()||!Array.isArray(tab.range)||tab.range.length!==2)continue;
    const [start,end]=tab.range;
    if(!Number.isInteger(start)||!Number.isInteger(end)||start<1||end<start||end>EP_SAMPLE_SLOT_COUNT)continue;
    tabs.push({name:tab.name,range:[start,end]});
  }
  if(!tabs.length)return fallbackTabs;

  // Preserve the device's order and labels. Only uncovered spans get a neutral tab.
  const coverage=tabs.map(tab=>tab.range).sort((left,right)=>left[0]-right[0]);
  const addGap=(start,end)=>{
    const label=id=>String(id).padStart(3,'0');
    tabs.push({name:label(start)+'–'+label(end),range:[start,end]});
  };
  let next=1;
  for(const [start,end] of coverage){
    if(start>next)addGap(next,start-1);
    next=Math.max(next,end+1);
  }
  if(next<=EP_SAMPLE_SLOT_COUNT)addGap(next,EP_SAMPLE_SLOT_COUNT);
  return tabs;
}

export function createSampleSlots(entries=[]){
  const slots=Array.from({length:EP_SAMPLE_SLOT_COUNT},(_,i)=>({id:i+1,file:null,meta:null,node:null,nodeId:i+1}));
  for(const entry of entries){
    const nodeId=Number(entry?.nodeId);
    if(!Number.isInteger(nodeId)||nodeId<1||nodeId>EP_SAMPLE_SLOT_COUNT)continue;
    if(!/^\/sounds\/[^/]+$/.test(entry.fileName||''))continue;
    const slot=slots[nodeId-1];
    slot.file={
      name:(entry.fileName||'').split('/').pop(),
      path:entry.fileName,
      size:Number(entry.fileSize)||0
    };
    slot.node=entry;
    slot.nodeId=nodeId;
  }
  return slots;
}

export function applySampleMetadata(slots,nodeId,meta){
  const slot=slots[Number(nodeId)-1];
  if(slot)slot.meta=meta||null;
}

export function getSampleDisplayName(slot){
  return String(slot?.meta?.name||slot?.file?.name||'');
}

export function calculateSampleDuration(slot){
  const size=Number(slot?.file?.size);
  const samplerate=Number(slot?.meta?.samplerate);
  const channels=Number(slot?.meta?.channels);
  if(!Number.isFinite(size)||!Number.isFinite(samplerate)||!Number.isFinite(channels)||size<0||samplerate<=0||channels<=0)return null;
  return size/2/samplerate/channels;
}

export function findNextFreeSampleSlot(slots,start=1){
  const first=Math.max(1,Number(start)||1);
  for(let id=first;id<=EP_SAMPLE_SLOT_COUNT;id++)if(!slots[id-1]?.file)return id;
  return -1;
}

export function canTransferMoveSample(slot){
  return !!slot?.file;
}

export function planSampleTransferTargets(slots,sourceIds,draggedId,dropId){
  const sources=[...new Set((sourceIds||[]).map(Number).filter(id=>Number.isInteger(id)&&id>=1&&id<=EP_SAMPLE_SLOT_COUNT))].sort((a,b)=>a-b);
  const drag=Number(draggedId);
  const drop=Number(dropId);
  if(!sources.length||!Number.isInteger(drag)||!sources.includes(drag)||!Number.isInteger(drop)||drop<1||drop>EP_SAMPLE_SLOT_COUNT)return[];
  const reserved=new Set();
  const blocked=new Set(sources);
  const free=id=>id>=1&&id<=EP_SAMPLE_SLOT_COUNT&&!reserved.has(id)&&!blocked.has(id)&&!slots[id-1]?.file;
  if(sources.length===1)return free(drop)?[{sourceId:sources[0],targetId:drop}]:[];
  const pairs=[];
  let spill=0;
  let previousTarget=0;
  for(const sourceId of sources){
    let candidate=drop+(sourceId-drag)+spill;
    candidate=Math.max(candidate,previousTarget+1,1);
    while(candidate<=EP_SAMPLE_SLOT_COUNT&&!free(candidate)){candidate+=1;spill+=1;}
    if(candidate>EP_SAMPLE_SLOT_COUNT)return[];
    reserved.add(candidate);
    previousTarget=candidate;
    pairs.push({sourceId,targetId:candidate});
  }
  return pairs;
}

export function createSampleMemory({
  listEl,
  tabsEl,
  searchEl,
  searchClearEl,
  searchCountEl,
  onSelect,
  onPlay,
  onDrop,
  onTransfer,
  onDelete,
  onDownload,
  onDownloadMany,
  onRename,
  captureRenameIntent,
  canRename=()=>false,
  onContext,
  onDragStart,
  onDropAttempt=()=>true,onInternalDragAttempt=()=>true,onIntentChange=()=>{},
  getDeviceSession=()=>null,
  onUserError
}){
  let slots=createSampleSlots([]);
  let sampleTabs=DEFAULT_SAMPLE_TABS;
  let activeTab=0;
  let selectedId=null;
  let selectedIds=new Set();
  let selectionAnchor=null;
  let previewingId=null;
  let editingId=null;
  let editingOriginalName='';
  let editingValue='';
  let editingIntent;
  let renamePending=false;
  let mutationsEnabled=false;
  let dragSourceId=0;
  let dragIntent=null;
  let dragGesture=null;
  let dragGeneration=0;
  const slotDragType='application/x-speeduppercut-slot';
  let dragSourceRow=null;
  let parkedDragSource=null;
  let hoveredTabTimer=null;
  let optionHeld=false;
  let hoveredTabButton=null;
  let suppressClick=false;
  let pendingNameClickTimer=null;
  let searchCursorId=null;
  const slotOperations=new Map();

  const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const slotName=getSampleDisplayName;
  const formatSize=size=>{
    const value=Number(size);
    if(!Number.isFinite(value)||value<=0)return'';
    if(value<1024)return value+' B';
    if(value<1024*1024)return(value/1024).toFixed(1)+' KB';
    return(value/1024/1024).toFixed(2)+' MB';
  };
  const formatRate=rate=>{
    const value=Number(rate);
    if(!Number.isFinite(value)||value<=0)return'';
    const khz=value/1000;
    const text=Number.isInteger(khz)?String(khz):khz.toFixed(3).replace(/0+$/,'').replace(/\.$/,'');
    return text+' kHz';
  };
  const tabForSlot=id=>sampleTabs.findIndex(tab=>id>=tab.range[0]&&id<=tab.range[1]);
  const query=()=>normalizeSampleSearchQuery(searchEl?.value||'');
  const searchResults=()=>filterSampleSearchResults(slots,query());
  const matchesSearch=slot=>matchesSampleSearch(slot,query());
  const visible=()=>{
    const q=query();
    if(q)return searchResults();
    const tab=sampleTabs[activeTab]||sampleTabs[0];
    return tab?slots.slice(tab.range[0]-1,tab.range[1]):[];
  };
  const updateSearchPresentation=()=>{
    const q=query();
    const count=q?searchResults().length:0;
    if(searchCountEl){
      searchCountEl.textContent=q?formatSampleSearchCount(count):'';
      searchCountEl.hidden=!q;
    }
    if(searchClearEl){
      searchClearEl.disabled=!q;
      searchClearEl.setAttribute('aria-disabled',q?'false':'true');
    }
  };
  const selectedFiles=()=>[...selectedIds].sort((a,b)=>a-b).map(id=>slots[id-1]).filter(slot=>slot?.file);
  const scrollSelectedIntoView=()=>{
    if(!selectedId||!listEl)return;
    listEl.querySelector('[data-slot="'+selectedId+'"]')?.scrollIntoView?.({block:'nearest'});
  };
  const notifySelection=(slot,preview)=>{
    onSelect?.(slot||null);
    if(preview&&slot?.file){
      previewingId=slot.id;
      render();
      Promise.resolve(onPlay?.(slot)).catch(()=>{
        if(previewingId===slot.id){previewingId=null;render();}
      });
    }
  };
  const cancelPendingNameClick=()=>{
    if(pendingNameClickTimer==null)return;
    clearTimeout(pendingNameClickTimer);
    pendingNameClickTimer=null;
  };
  const setSelection=(ids,activeId,{preview=false,navigate=true,anchor=true}={})=>{
    onIntentChange();
    cancelPendingNameClick();
    const valid=[...new Set((ids||[]).map(Number).filter(id=>Number.isInteger(id)&&id>=1&&id<=EP_SAMPLE_SLOT_COUNT))];
    if(!valid.length){
      selectedId=null;selectedIds=new Set();selectionAnchor=null;render();onSelect?.(null);return;
    }
    let active=Number(activeId);
    if(!valid.includes(active))active=valid[0];
    if(navigate){
      const tabIndex=tabForSlot(active);
      if(tabIndex>=0&&tabIndex!==activeTab){activeTab=tabIndex;renderTabs();}
    }
    selectedIds=new Set(valid);
    selectedId=active;
    if(anchor)selectionAnchor=active;
    render();
    scrollSelectedIntoView();
    notifySelection(slots[active-1],preview);
  };
  const selectClick=(slot,event)=>{
    const additive=!!(event?.ctrlKey||event?.metaKey);
    const extend=!!event?.shiftKey;
    if(extend&&selectionAnchor){
      if(query()){
        const matches=searchResults();
        const from=matches.findIndex(item=>item.id===selectionAnchor);
        const to=matches.findIndex(item=>item.id===slot.id);
        if(from<0||to<0)setSelection([slot.id],slot.id,{preview:false});
        else setSelection(matches.slice(Math.min(from,to),Math.max(from,to)+1).map(item=>item.id),slot.id,{preview:false,anchor:false});
        return;
      }
      const start=Math.min(selectionAnchor,slot.id),end=Math.max(selectionAnchor,slot.id);
      setSelection(Array.from({length:end-start+1},(_,i)=>start+i),slot.id,{preview:false,anchor:false});
      return;
    }
    if(additive){
      const next=new Set(selectedIds);
      if(next.has(slot.id))next.delete(slot.id);else next.add(slot.id);
      if(!next.size){setSelection([],null);return;}
      const active=next.has(slot.id)?slot.id:[...next].at(-1);
      setSelection([...next],active,{preview:false,anchor:next.has(slot.id)});
      return;
    }
    setSelection([slot.id],slot.id,{preview:!!slot.file});
  };
  const syncSearch=()=>{
    onIntentChange();
    cancelPendingNameClick();
    const q=query();
    if(!q){
      searchCursorId=null;
      const range=sampleTabs[activeTab]?.range;
      // A tab clicked during global search may have had no match; the selection stayed global.
      if(selectedId&&(!range||selectedId<range[0]||selectedId>range[1])){
        const selectedTab=tabForSlot(selectedId);
        if(selectedTab>=0){activeTab=selectedTab;renderTabs();}
      }
      render();
      scrollSelectedIntoView();
      return;
    }
    const results=searchResults();
    searchCursorId=results.some(slot=>slot.id===selectedId)?selectedId:null;
    render();
  };
  const navigateSearch=direction=>{
    const results=searchResults();
    if(!results.length)return;
    let index=results.findIndex(slot=>slot.id===searchCursorId);
    if(index<0)index=results.findIndex(slot=>slot.id===selectedId);
    if(index<0)index=direction>0?-1:0;
    const next=(index+direction+results.length)%results.length;
    const target=results[next];
    searchCursorId=target.id;
    setSelection([target.id],target.id,{preview:false,navigate:true});
  };

  const clearTabHover=()=>{
    if(hoveredTabTimer!==null){clearTimeout(hoveredTabTimer);hoveredTabTimer=null;}
    hoveredTabButton?.classList.remove('drag-switch-pending');
    hoveredTabButton=null;
    tabsEl?.querySelectorAll('.drag-switch-pending').forEach(tab=>tab.classList.remove('drag-switch-pending'));
  };
  const releaseDragParking=()=>{
    parkedDragSource?.remove();
    parkedDragSource=null;
    dragSourceRow=null;
  };
  const parkDragSource=()=>{
    // Native HTML DnD must retain its originating node when the target tab
    // replaces the visible list. Removing the source can cancel browser drag.
    if(!dragSourceId||!dragSourceRow?.isConnected||parkedDragSource)return;
    const parking=document.createElement('div');
    parking.className='ep133-drag-source-parking';
    parking.setAttribute('aria-hidden','true');
    parking.appendChild(dragSourceRow);
    document.body.appendChild(parking);
    parkedDragSource=parking;
  };
  const clearDragDecorations=()=>{
    clearTabHover();
    listEl.querySelectorAll('.ep133-sample-row.dragging').forEach(item=>item.classList.remove('dragging'));
    listEl.querySelectorAll('.ep133-sample-row.dragover').forEach(item=>{
      item.classList.remove('dragover','drag-blocked');
      delete item.dataset.transferAction;
      delete item.dataset.transferLabel;
    });
    dragSourceId=0;
    releaseDragParking();
  };
  const renderTabs=()=>{
    onIntentChange();
    if(!tabsEl)return;
    tabsEl.style.setProperty('--ep-tab-count',String(Math.max(1,sampleTabs.length)));
    tabsEl.innerHTML=sampleTabs.map((tab,index)=>{
      return'<button type="button" class="ep133-sample-tab'+(index===activeTab?' selected':'')+'" data-tab="'+index+'" title="'+escapeHtml(tab.name)+'">'+escapeHtml(tab.name)+'</button>';
    }).join('');
    tabsEl.querySelectorAll('[data-tab]').forEach(button=>{
      // A tab is a navigation waypoint, NEVER a transfer destination.
      button.addEventListener('dragenter',event=>{
        const intent=dragIntent;
        if(!intent||!mutationsEnabled||query())return;
        event.preventDefault();
        clearTabHover();
        const next=Number(button.dataset.tab);
        if(next===activeTab)return;
        button.classList.add('drag-switch-pending');
        hoveredTabButton=button;
        const timer=setTimeout(()=>{
          if(hoveredTabTimer!==timer||dragIntent!==intent)return;
          hoveredTabTimer=null;
          hoveredTabButton=null;
          if(!mutationsEnabled)return;
          parkDragSource();
          activeTab=next;
          renderTabs();
          render();
        },220);
        hoveredTabTimer=timer;
      });
      button.addEventListener('dragover',event=>{
        if(!dragIntent||!mutationsEnabled||query())return;
        event.preventDefault();
        if(event.dataTransfer)event.dataTransfer.dropEffect='none';
      });
      button.addEventListener('dragleave',event=>{
        if(event.relatedTarget&&button.contains(event.relatedTarget))return;
        if(hoveredTabButton===button)clearTabHover();
      });
      button.addEventListener('drop',event=>{
        if(!dragIntent||event.dataTransfer?.getData(slotDragType)!==dragIntent.token)return;
        event.preventDefault();event.stopPropagation();
        clearTabHover();
      });
      button.addEventListener('click',()=>{
        cancelPendingNameClick();
        activeTab=Number(button.dataset.tab);
        renderTabs();
        const tab=sampleTabs[activeTab];
        if(!tab)return;
        if(query()){
          const match=searchResults().find(slot=>slot.id>=tab.range[0]&&slot.id<=tab.range[1]);
          if(match){
            searchCursorId=match.id;
            setSelection([match.id],match.id,{preview:false,navigate:false});
          }else render();
          return;
        }
        setSelection([tab.range[0]],tab.range[0],{preview:false,navigate:false});
      });
    });
  };

  const startRename=slot=>{
    cancelPendingNameClick();
    if(!slot?.file||selectedIds.size>1)return false;
    if(!mutationsEnabled){
      onUserError?.('SAMPLE RENAME UNAVAILABLE.',new Error('Wait until the sample library finishes synchronizing and no FILE operation is active.'));
      return false;
    }
    if(slot.node?.isWritable!==true){
      onUserError?.('SAMPLE RENAME UNAVAILABLE.',new Error('The EP has not granted write access to this sample.'));
      return false;
    }
    if(canRename(slot)!==true){
      onUserError?.('SAMPLE RENAME UNAVAILABLE.',new Error('Sample metadata writes are not hardware-verified for this firmware.'));
      return false;
    }
    // Keep the original occupant and connection when a rerender replaces
    // this input, including a blur caused by the device's change event.
    let intent;
    try{
      if(captureRenameIntent){
        intent=captureRenameIntent(slot);
        if(intent==null)throw new Error('Sample rename target is no longer current.');
      }
    }catch(error){
      onUserError?.('SAMPLE RENAME UNAVAILABLE.',error);
      return false;
    }
    if(selectedId!==slot.id||selectedIds.size!==1)
      setSelection([slot.id],slot.id,{preview:false});
    editingIntent=intent;
    editingId=slot.id;
    editingOriginalName=slotName(slot);
    editingValue=editingOriginalName;
    render();
    return true;
  };
  const finishRename=async(slot,{save=true}={})=>{
    if(editingId!==slot?.id||renamePending)return;
    const original=editingOriginalName;
    const value=editingValue;
    if(!save||!mutationsEnabled||!value.trim()||value===original){
      editingId=null;editingOriginalName='';editingValue='';editingIntent=undefined;render();return;
    }
    renamePending=true;
    try{
      await onRename?.(slot,value,editingIntent);
    }catch(error){
      onUserError?.('COULD NOT RENAME SAMPLE.',error);
    }finally{
      renamePending=false;editingId=null;editingOriginalName='';editingValue='';editingIntent=undefined;render();
    }
  };

  const channelIcon=slot=>{
    const channels=Number(slot?.meta?.channels);
    if(channels!==1&&channels!==2)return'<span class="ep133-channel-empty"></span>';
    const label=channels===1?'Mono':'Stereo';
    return'<span class="ep133-channel-icon '+(channels===1?'mono':'stereo')+'" title="'+label+'" aria-label="'+label+'" role="img"></span>';
  };

  const operationCell=operation=>{
    if(!operation)return null;
    const progress=Number(operation.progress);
    if(Number.isFinite(progress)){
      const value=Math.max(0,Math.min(100,progress));
      return'<span class="ep133-row-progress" title="'+escapeHtml(operation.label||operation.status||'')+'"><span style="width:'+value+'%"></span></span>';
    }
    return'<span class="ep133-operation-label">'+escapeHtml(operation.label||operation.status||'')+'</span>';
  };

  // Delayed operation cleanup is cosmetic: keep native drag/focus nodes alive.
  const clearOperationCell=nodeId=>{
    const row=listEl?.querySelector('[data-slot="'+nodeId+'"]');
    if(!row)return;
    row.classList.remove('operation-active');
    const cell=row.querySelector('.ep133-sample-size');
    const slot=slots[nodeId-1];
    if(cell)cell.textContent=slot?.file?formatSize(slot.file.size):'';
  };

  const render=()=>{
    updateSearchPresentation();
    if(!listEl)return;
    const visibleSlots=visible();
    listEl.classList.toggle('search-active',!!query());
    if(query()&&!visibleSlots.length){
      listEl.innerHTML='<div class="ep133-empty ep133-search-empty">NO MATCHES</div>';
      return;
    }
    if(dragSourceId&&dragSourceRow?.isConnected&&listEl.contains(dragSourceRow))parkDragSource();
    listEl.innerHTML=visibleSlots.map(slot=>{
      const active=slot.id===selectedId;
      const secondary=selectedIds.has(slot.id)&&!active;
      const occupied=!!slot.file;
      const operation=slotOperations.get(slot.id)||null;
      const editing=editingId===slot.id;
      const name=slotName(slot);
      const nameControl=occupied
        ?'<input class="ep133-sample-name-input" data-name-input="'+slot.id+'" maxlength="16" value="'+escapeHtml(editing?editingValue:name)+'" '+(editing?'':'readonly')+' title="'+escapeHtml(name)+'" aria-label="Sample name">'
        :'<span class="ep133-sample-name"></span>';
      const actionButtons=active&&occupied
        ?'<span class="ep133-row-actions"><button type="button" data-download-row="'+slot.id+'" title="Download selected sample(s)" aria-label="Download selected sample(s)">↓</button><button type="button" data-delete-row="'+slot.id+'" title="'+(slot.node?.isDeletable===true?'Delete selected sample(s)':'Delete unavailable: device did not authorize deletion of this sample')+'" aria-label="Delete selected sample(s)"'+(slot.node?.isDeletable===true?'':' disabled aria-disabled="true"')+'>×</button></span>'
        :'';
      const opCell=operationCell(operation);
      const draggable=mutationsEnabled&&occupied&&slot.node?.isReadable===true?' draggable="true"':'';
      return'<div class="ep133-sample-row '+(occupied?'occupied':'empty')+(active?' selected':'')+(secondary?' multi-selected':'')+(previewingId===slot.id?' previewing':'')+(matchesSearch(slot)?' search-match':'')+(operation?' operation-active':'')+'" data-slot="'+slot.id+'" role="option" aria-selected="'+(selectedIds.has(slot.id)?'true':'false')+'"'+draggable+'>'+
        '<span class="ep133-sample-number">'+String(slot.id).padStart(3,'0')+'</span>'+
        nameControl+
        '<span class="ep133-sample-size">'+(opCell||escapeHtml(occupied?formatSize(slot.file.size):''))+'</span>'+
        '<span class="ep133-sample-channel">'+(occupied?channelIcon(slot):'')+'</span>'+
        '<span class="ep133-sample-rate">'+escapeHtml(occupied?formatRate(slot.meta?.samplerate):'')+'</span>'+
        actionButtons+
        '</div>';
    }).join('');

    listEl.querySelectorAll('[data-slot]').forEach(row=>{
      const slot=slots[Number(row.dataset.slot)-1];
      const nameInput=row.querySelector('[data-name-input]');
      if(nameInput){
        const beginRename=event=>{
          event.preventDefault();event.stopPropagation();
          return startRename(slot);
        };
        nameInput.addEventListener('click',event=>{
          event.stopPropagation();
          if(!nameInput.readOnly)return;
          // A click selecting a row rerenders the input. Deferring an ordinary
          // click briefly keeps it alive for the native dblclick/rename event.
          // Modifier-assisted multi-selection is immediate.
          cancelPendingNameClick();
          const modifiers={ctrlKey:event.ctrlKey,metaKey:event.metaKey,shiftKey:event.shiftKey};
          if(modifiers.ctrlKey||modifiers.metaKey||modifiers.shiftKey){
            selectClick(slot,modifiers);
          }else{
            pendingNameClickTimer=setTimeout(()=>{
              pendingNameClickTimer=null;
              // Do not reselect a replacement occupant or a hidden library.
              if(editingId===null&&slots[slot.id-1]===slot&&listEl.offsetParent!==null)
                selectClick(slot,modifiers);
            },240);
          }
        });
        nameInput.addEventListener('dblclick',beginRename);
        if(editingId===slot.id){
          nameInput.readOnly=false;
          nameInput.addEventListener('input',()=>{editingValue=nameInput.value;});
          nameInput.addEventListener('keydown',event=>{
            if(event.key==='Enter'){
              event.preventDefault();event.stopPropagation();
              editingValue=nameInput.value;
              void finishRename(slot,{save:true});
            }else if(event.key==='Escape'){
              event.preventDefault();event.stopPropagation();
              void finishRename(slot,{save:false});
            }
          });
          nameInput.addEventListener('blur',()=>{
            editingValue=nameInput.value;
            void finishRename(slot,{save:true});
          });
          setTimeout(()=>{if(editingId===slot.id&&nameInput.isConnected){nameInput.focus();nameInput.select();}},0);
        }
      }

      row.querySelector('[data-download-row]')?.addEventListener('click',async event=>{
        event.preventDefault();event.stopPropagation();
        const files=selectedFiles();
        if(!files.length)return;
        try{
          if(files.length>1)await onDownloadMany?.(files);
          else await onDownload?.(files[0]);
        }catch(error){onUserError?.('COULD NOT DOWNLOAD SAMPLE.',error);}
      });
      row.querySelector('[data-delete-row]')?.addEventListener('click',async event=>{
        event.preventDefault();event.stopPropagation();
        if(!mutationsEnabled){
          onUserError?.('CANNOT DELETE SAMPLE YET.',new Error('The EP session is not ready for changes. Wait for synchronization and check device safety/session ownership.'));
          return;
        }
        const targets=selectedFiles().filter(item=>item.node?.isDeletable===true);
        if(!targets.length)return;
        try{
          await onDelete?.(targets);
        }catch(error){onUserError?.('COULD NOT DELETE SAMPLE.',error);}
      });

      row.addEventListener('click',event=>{
        if(suppressClick||event.target.closest('button'))return;
        selectClick(slot,event);
      });
      row.addEventListener('contextmenu',event=>{
        if(!slot.file)return;
        event.preventDefault();
        setSelection([slot.id],slot.id,{preview:false});
        onContext?.(slots[slot.id-1],event);
      });

      row.addEventListener('dragstart',event=>{
        if(onInternalDragAttempt()===false){event.preventDefault();return;}
        if(!mutationsEnabled||!slot.file||slots[slot.id-1]!==slot){event.preventDefault();return;}
        // A superseded gesture cannot retain hover/parking state into the next one.
        if(dragGesture)clearDragDecorations();
        cancelPendingNameClick();
        if(!selectedIds.has(slot.id)){
          selectedIds=new Set([slot.id]);
          selectedId=slot.id;
          selectionAnchor=slot.id;
          onSelect?.(slot);
        }
        dragSourceId=slot.id;
        dragSourceRow=row;
        // Chrome on macOS may omit Alt from drop events after Option-drag.
        // Preserve the copy intent captured before the native drag began.
        const copyAtStart=!!(optionHeld||event.altKey||event.ctrlKey||event.metaKey);
        suppressClick=true;
        onDragStart?.();
        const files=selectedFiles();
        dragGesture=dragIntent=Object.freeze({
          generation:++dragGeneration,token:globalThis.crypto.randomUUID(),session:getDeviceSession(),
          sourceRow:row,startDataTransfer:event.dataTransfer,copyAtStart,
          sources:files.map(item=>({slot:item,name:item.meta?.name,crc:item.meta?.crc}))
        });
        event.dataTransfer.effectAllowed='copyMove';
        event.dataTransfer.setData(slotDragType,dragIntent.token);
        event.dataTransfer.setData('text/plain',String(slot.id));
        for(const item of files)listEl.querySelector('[data-slot="'+item.id+'"]')?.classList.add('dragging');
      });
      row.addEventListener('dragend',event=>{
        const gesture=dragGesture;
        if(!gesture||gesture.sourceRow!==row)return;
        const token=event.dataTransfer?.getData(slotDragType);
        // Native dragend can expose a protected store (no token) on the
        // original row. Synthetic events must match the token or store.
        if(token?token!==gesture.token:!event.isTrusted&&event.dataTransfer!==gesture.startDataTransfer)return;
        dragGesture=null;
        dragIntent=null;
        clearDragDecorations();
        render();
        setTimeout(()=>{if(dragGeneration===gesture.generation)suppressClick=false;},0);
      });
      row.addEventListener('dragover',event=>{
        event.preventDefault();
        const internal=dragIntent&&dragSourceId;
        if(internal){
          const copy=!!(optionHeld||dragIntent.copyAtStart||event.altKey||event.ctrlKey||event.metaKey);
          const sources=dragIntent.sources.map(entry=>entry.slot);
          const plan=planSampleTransferTargets(slots,sources.map(item=>item.id),internal,slot.id);
          const valid=plan.length===sources.length&&sources.length>0;
          const action=valid?(copy?'copy':'move'):'blocked';
          row.dataset.transferAction=action;
          row.dataset.transferLabel=valid?(copy?'COPY':'MOVE'):'NO SLOT';
          row.classList.toggle('drag-blocked',!valid);
          event.dataTransfer.dropEffect=valid?action:'none';
        }else{
          delete row.dataset.transferAction;
          delete row.dataset.transferLabel;
          row.classList.remove('drag-blocked');
          event.dataTransfer.dropEffect='copy';
        }
        row.classList.add('dragover');
      });
      row.addEventListener('dragleave',event=>{
        if(event.relatedTarget&&row.contains(event.relatedTarget))return;
        row.classList.remove('dragover','drag-blocked');
        delete row.dataset.transferAction;
        delete row.dataset.transferLabel;
      });
      row.addEventListener('drop',async event=>{
        event.preventDefault();event.stopPropagation();
        const hoveredAction=row.dataset.transferAction;
        row.classList.remove('dragover','drag-blocked');
        delete row.dataset.transferAction;
        delete row.dataset.transferLabel;
        if(onDropAttempt()===false)return;
        if(!mutationsEnabled)return;
        const payload=event.dataTransfer?.getData(slotDragType);
        if(payload){
          // A slot number (even from another tab) is not a gesture. Consume
          // only this library's current drag, bound to its original occupants.
          const intent=dragIntent;
          if(!intent||payload!==intent.token)return;
          dragIntent=null;
          if(intent.session!==getDeviceSession()||intent.sources.some(({slot:original,name,crc})=>
            slots[original.id-1]!==original||original.meta?.name!==name||original.meta?.crc!==crc))return;
          const source=slots[dragSourceId-1];
          const sources=intent.sources.map(entry=>entry.slot);
          if(!source?.file||!sources.includes(source))return;
          // Never silently turn an Option-drag into a destructive move.
          const copy=!!(optionHeld||intent.copyAtStart||event.altKey||event.ctrlKey||event.metaKey||hoveredAction==='copy');
          if(hoveredAction==='blocked'||(!copy&&sources.some(item=>item.id===slot.id)))return;
          try{
            const result=await onTransfer?.(sources,slot,{copy,draggedId:source.id});
            const ids=Array.isArray(result?.targetIds)?result.targetIds:[];
            if(ids.length&&intent.generation===dragGeneration&&intent.session===getDeviceSession())setSelection(ids,ids[0],{preview:false});
          }catch(error){onUserError?.(copy?'COULD NOT COPY SAMPLE.':'COULD NOT MOVE SAMPLE.',error);}
          return;
        }
        const dt=event.dataTransfer;
        if(!dt?.files?.length&&!Array.from(dt?.items||[]).some(item=>item?.kind==='file')&&!dt?.getData('application/x-speeduppercut-result')&&!dt?.getData('application/x-speeduppercut-results'))return;
        try{await onDrop?.(slot,event);}catch(error){onUserError?.('COULD NOT UPLOAD SAMPLE.',error);}
      });
    });
  };

  const clearSlotInternal=id=>{
    const nodeId=Number(id);
    if(!Number.isInteger(nodeId)||nodeId<1||nodeId>EP_SAMPLE_SLOT_COUNT)return;
    slots[nodeId-1]={id:nodeId,file:null,meta:null,node:null,nodeId};
    slotOperations.delete(nodeId);
    if(previewingId===nodeId)previewingId=null;
  };

  const keyboardActive=()=>{
    if(!listEl||listEl.offsetParent===null)return false;
    const active=document.activeElement;
    if(active?.closest?.('.ep133-properties'))return false;
    if(active===searchEl)return false;
    if(active?.tagName==='TEXTAREA'||active?.tagName==='SELECT')return false;
    if(active?.tagName==='INPUT'&&!active.matches?.('.ep133-sample-name-input[readonly]'))return false;
    return editingId===null;
  };
  const moveSelection=direction=>{
    const tab=sampleTabs[activeTab]||sampleTabs[0];
    if(!tab)return;
    const first=tab.range[0],last=tab.range[1];
    const current=selectedId>=first&&selectedId<=last?selectedId:first;
    const target=Math.max(first,Math.min(last,current+direction));
    if(target!==selectedId)setSelection([target],target,{preview:!!slots[target-1]?.file,navigate:false});
  };
  const changeTab=direction=>{
    const next=Math.max(0,Math.min(sampleTabs.length-1,activeTab+direction));
    if(next===activeTab)return;
    activeTab=next;renderTabs();
    const tab=sampleTabs[activeTab];
    setSelection([tab.range[0]],tab.range[0],{preview:false,navigate:false});
  };
  const requestDeleteSelected=async()=>{
    if(!mutationsEnabled)return;
    const targets=selectedFiles().filter(item=>item.node?.isDeletable===true);
    if(!targets.length)return;
    try{
      await onDelete?.(targets);
    }catch(error){onUserError?.('COULD NOT DELETE SAMPLE.',error);}
  };
  const keyDown=event=>{
    if(event.key==='Alt')optionHeld=true;
    if(!keyboardActive())return;
    if(event.key==='F2'){
      if(selectedId&&selectedIds.size===1&&slots[selectedId-1]?.file){
        event.preventDefault();
        startRename(slots[selectedId-1]);
      }
      return;
    }
    if(event.key==='ArrowUp'||event.key==='ArrowDown'){
      event.preventDefault();moveSelection(event.key==='ArrowUp'?-1:1);return;
    }
    if(event.key==='PageUp'||event.key==='PageDown'){
      event.preventDefault();changeTab(event.key==='PageUp'?-1:1);return;
    }
    if((event.key==='Delete'||event.key==='Backspace')&&mutationsEnabled){
      event.preventDefault();void requestDeleteSelected();
    }
  };
  document.addEventListener('keydown',keyDown);
  document.addEventListener('keyup',event=>{if(event.key==='Alt')optionHeld=false;});

  searchEl?.addEventListener('input',syncSearch);
  searchEl?.addEventListener('keydown',event=>{
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault();
      navigateSearch(event.key==='ArrowDown'?1:-1);
      return;
    }
    if(event.key==='Escape'&&query()){
      event.preventDefault();
      searchEl.value='';
      syncSearch();
    }
  });
  searchClearEl?.addEventListener('click',()=>{
    if(searchEl)searchEl.value='';
    syncSearch();
    searchEl?.focus();
  });

  renderTabs();
  render();

  const projection={
    setSlots(next){onIntentChange();
      dragIntent=null;
      cancelPendingNameClick();
      slots=Array.isArray(next)&&next.length?next:createSampleSlots([]);
      selectedId=null;selectedIds=new Set();selectionAnchor=null;previewingId=null;searchCursorId=null;
      activeTab=Math.min(activeTab,Math.max(0,sampleTabs.length-1));
      renderTabs();render();
    },
    patchSlots(changed){onIntentChange();
      if(!Array.isArray(changed)||!changed.length)return;
      for(const slot of changed){
        const id=Number(slot?.id);
        if(!Number.isInteger(id)||id<1||id>EP_SAMPLE_SLOT_COUNT)continue;
        slots[id-1]=slot;
        if(slot.operation)slotOperations.set(id,slot.operation);
        else slotOperations.delete(id);
        if(!slot.file&&previewingId===id)previewingId=null;
      }
      render();
    },
    setMetadata(nodeId,meta){onIntentChange();
      applySampleMetadata(slots,nodeId,meta);
      // Off-bank hydration changes the model, not the visible rows. Global
      // search is different: any slot can enter or leave the result set.
      const tab=sampleTabs[activeTab]||sampleTabs[0];
      if(query()||(tab&&nodeId>=tab.range[0]&&nodeId<=tab.range[1]))render();
    },
    mergeMetadata(nodeId,meta){onIntentChange();
      const slot=slots[Number(nodeId)-1];
      if(!slot)return;
      slot.meta={...(slot.meta||{}),...(meta||{})};
      render();
    },
    setSlot(entry){onIntentChange();
      const nodeId=Number(entry?.nodeId);
      if(!Number.isInteger(nodeId)||nodeId<1||nodeId>EP_SAMPLE_SLOT_COUNT)return;
      const next=createSampleSlots([entry])[nodeId-1];
      if(!next?.file)return;
      const previous=slots[nodeId-1];
      if(previous?.meta)next.meta=previous.meta;
      slots[nodeId-1]=next;render();
    },
    clearSlot(id){onIntentChange();clearSlotInternal(id);render();},
    setOperation(id,{status='pending',label='',progress=null}={}){onIntentChange();
      const nodeId=Number(id);
      if(!Number.isInteger(nodeId)||nodeId<1||nodeId>EP_SAMPLE_SLOT_COUNT)return;
      const numericProgress=Number(progress);
      slotOperations.set(nodeId,{
        status:String(status),
        label:String(label||status).toUpperCase(),
        progress:Number.isFinite(numericProgress)?numericProgress:null
      });
      render();
    },
    clearOperation(id){onIntentChange();
      const nodeId=Number(id);
      slotOperations.delete(nodeId);clearOperationCell(nodeId);
    },
    clearOperations(){onIntentChange();
      const ids=[...slotOperations.keys()];
      slotOperations.clear();
      for(const id of ids)clearOperationCell(id);
    }
  };

  return{
    projection,
    setTabs(nextTabs,preferredIndex=activeTab,{keepSelectedVisible=false}={}){
      let index=Math.min(preferredIndex,Math.max(0,nextTabs.length-1));
      if(index===activeTab&&nextTabs.length===sampleTabs.length&&nextTabs.every((tab,i)=>{
        const prior=sampleTabs[i];
        return tab.name===prior.name&&tab.range[0]===prior.range[0]&&tab.range[1]===prior.range[1];
      }))return;
      // A pending drag hover refers to the old tab order.
      clearTabHover();
      // A live table update can reorder banks without changing the selected slot.
      const followSelection=keepSelectedVisible&&selectedId&&!dragSourceId;
      if(followSelection){
        const containsSelection=tab=>tab&&selectedId>=tab.range[0]&&selectedId<=tab.range[1];
        if(!containsSelection(nextTabs[index])){
          const selectedTab=nextTabs.findIndex(containsSelection);
          if(selectedTab>=0)index=selectedTab;
        }
      }
      sampleTabs=nextTabs;
      activeTab=index;
      renderTabs();render();
      if(followSelection)scrollSelectedIntoView();
    },
    setMutationsEnabled(enabled){
      const next=!!enabled;
      if(!next)dragIntent=null;
      if(next===mutationsEnabled)return;
      mutationsEnabled=next;render();
    },
    setPreviewing(id){previewingId=Number(id)||null;render();},
    refresh(){render();},
    selectSlots(ids,{activeId=null,preview=false,navigate=true}={}){setSelection(ids,activeId??ids?.[0],{preview,navigate});},
    getSelected(){return selectedId?slots[selectedId-1]:null;},
    getSelectedSlots(){return[...selectedIds].sort((a,b)=>a-b).map(id=>slots[id-1]).filter(Boolean);},
    getSlot(id){return slots[Number(id)-1]||null;},
    getSlots(){return slots;},
    getActiveTab(){return activeTab;}
  };
}
