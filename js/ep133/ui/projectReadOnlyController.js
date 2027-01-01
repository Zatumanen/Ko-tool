import{buildProjectDependencyReport}from '../projectDependencies.js?v=20261001-1';

const GROUPS=['a','b','c','d'];
const safeNumber=value=>Number.isFinite(Number(value))?Number(value):null;
const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
}[char]));
const formatBytes=value=>{
  const bytes=Number(value)||0;
  if(bytes>=1024*1024)return(bytes/(1024*1024)).toFixed(1)+' MB';
  if(bytes>=1024)return(bytes/1024).toFixed(1)+' KB';
  return bytes+' B';
};
const displayNumber=value=>Number.isFinite(Number(value))
  ?Number(value).toFixed(2).replace(/\.00$/,'')
  :'—';
const slotLabel=slot=>String(slot).padStart(3,'0');

export function summarizeProjectReadOnly(result,{getSampleSlot}={}){
  const model=result?.model||{};
  const pads=GROUPS.flatMap(group=>Array.isArray(model?.pads?.[group])?model.pads[group]:[]);
  const assignedPads=pads.filter(pad=>pad?.sampleSlot||pad?.supertone);
  const sampleSlots=[...new Set(
    assignedPads.map(pad=>Number(pad.sampleSlot))
      .filter(slot=>Number.isInteger(slot)&&slot>=1&&slot<=999)
  )].sort((a,b)=>a-b);
  const synthPads=assignedPads.filter(pad=>pad?.supertone).length;
  const patterns=Array.isArray(model.patterns)?model.patterns:[];
  const usedScenes=(model.scenes?.entries||[]).filter(scene=>scene?.used);
  const scenePatternIds=new Set();
  for(const scene of usedScenes){
    for(const group of GROUPS){
      const pattern=Number(scene?.groupPatterns?.[group]);
      if(pattern>0)scenePatternIds.add(group.toUpperCase()+String(pattern).padStart(2,'0'));
    }
  }
  const usedPatterns=patterns.filter(pattern=>scenePatternIds.has(pattern.id));
  const noteCount=patterns.reduce((sum,pattern)=>sum+(pattern.notes?.length||0),0);
  const automationCount=patterns.reduce((sum,pattern)=>sum+(pattern.automation?.length||0),0);
  const bpm=safeNumber(model.settings?.bpm);
  const fx=model.fxSettings||null;
  const dependencies=buildProjectDependencyReport(
    result?.dependencies||{
      referencedSampleSlots:sampleSlots,
      missingSampleSlots:[]
    },
    {getSampleSlot}
  );
  return Object.freeze({
    project:String(result?.project??'').padStart(2,'0'),
    nodeId:result?.nodeId??null,
    active:!!result?.active,
    size:Number(result?.size)||0,
    profileId:String(result?.profile?.id||model?.profile?.id||'').toUpperCase(),
    sku:String(result?.profile?.sku||model?.profile?.sku||''),
    firmware:String(result?.profile?.firmware||model?.profile?.firmware||''),
    bpm,
    scenes:{
      used:usedScenes.length,
      current:Number(model.scenes?.currentScene)||0,
      songLength:Number(model.scenes?.songLength)||0,
      entries:usedScenes.map(scene=>({
        index:scene.index,
        groups:{...scene.groupPatterns},
        timeSignature:scene.timeSignature?{...scene.timeSignature}:null
      }))
    },
    patterns:{
      total:patterns.length,
      used:usedPatterns.length,
      notes:noteCount,
      automation:automationCount,
      entries:patterns.map(pattern=>({
        id:pattern.id,
        group:pattern.group,
        pattern:pattern.pattern,
        bars:pattern.bars,
        notes:pattern.notes?.length||0,
        automation:pattern.automation?.length||0,
        unknown:pattern.unknownRecords?.length||0,
        sceneReferenced:scenePatternIds.has(pattern.id)
      }))
    },
    pads:{
      present:pads.length,
      assigned:assignedPads.length,
      synth:synthPads,
      sampleSlots
    },
    dependencies,
    fx:fx?{
      type:fx.effectType,
      name:fx.effectName||'unknown',
      parameter1:fx.parameter1,
      parameter2:fx.parameter2,
      compressor:fx.outputCompressor?{...fx.outputCompressor}:null,
      sidechain:fx.sidechain
        ?{length:fx.sidechain.length,shapeObserved:fx.sidechain.shapeObserved}
        :null
    }:null,
    missingPatternReferences:[...(model.missingPatternReferences||[])],
    unknownMembers:model.unknownMembers?.length||0
  });
}

export function createProjectReadOnlyController({
  samplesPanel,projectsPanel,samplesButton,projectsButton,
  projectList,projectInspector,refreshButton,autoRefreshButton,
  listProjectArchivesReadOnly,readProjectArchiveReadOnly,
  getSampleSlot=()=>null,
  onProjectLoaded=()=>{},
  onProjectCleared=()=>{},onModeChange=()=>{},
  isConnected=()=>false,
  setStatus=()=>{},
  setGlobalProgress=()=>{},
  hideGlobalProgress=()=>{},
  reportError=()=>{},
  // Read-only 20s reconciliation; caller gates unsafe/busy/hidden sessions.
  canAutoRefresh=()=>false,
  canReadProjects=()=>true,onReadPendingChange=()=>{},
  getDeviceSession=()=>null,
  logAutoError=()=>{},
  setIntervalFn=null,
  clearIntervalFn=null,
  autoRefreshMs=20000
}={}){
  if(typeof listProjectArchivesReadOnly!=='function'||typeof readProjectArchiveReadOnly!=='function')
    throw new TypeError('Project read-only controller requires project read APIs.');
  let mode='samples',listing=null,selectedProject=null,loading=false,pendingProject=null,currentResult=null;
  let generation=0,autoRefreshTimer=null,autoRefreshEnabled=false;
  let queuedRefresh=null;
  const updateReadPending=()=>{
    const pending=loading||!!queuedRefresh;
    onReadPendingChange(pending);
    if(refreshButton){
      refreshButton.disabled=!!queuedRefresh;
      refreshButton.textContent=queuedRefresh?'REFRESH QUEUED':'REFRESH';
      refreshButton.title=queuedRefresh?'Refresh will run after the current project read.':'';
      refreshButton.setAttribute?.('aria-busy',String(pending));
    }
  };
  const setLoading=value=>{loading=!!value;updateReadPending();};
  const cancelQueuedRefresh=()=>{
    const queued=queuedRefresh;queuedRefresh=null;queued?.resolve(false);
  };
  const queueRefresh=()=>{
    const session=getDeviceSession();
    if(queuedRefresh&&queuedRefresh.session===session)return queuedRefresh.promise;
    cancelQueuedRefresh();
    let resolve;
    const promise=new Promise(done=>{resolve=done;});
    queuedRefresh={session,promise,resolve};updateReadPending();
    return promise;
  };
  const drainQueuedRefresh=()=>{
    if(!queuedRefresh)return false;
    const queued=queuedRefresh;queuedRefresh=null;
    if(!isConnected()||queued.session!==getDeviceSession()||!canReadProjects()){
      queued.resolve(false);updateReadPending();return false;
    }
    void refresh().then(queued.resolve,()=>queued.resolve(false));
    return true;
  };
  const allowExplicitRead=()=>{
    if(canReadProjects())return true;
    setStatus('FINISH OR CANCEL THE OPEN EDITOR BEFORE READING ANOTHER PROJECT.');
    return false;
  };
  const updateAutoRefreshButton=()=>{
    if(!autoRefreshButton)return;
    autoRefreshButton.textContent=autoRefreshEnabled?'AUTO: ON':'AUTO: OFF';
    autoRefreshButton.setAttribute('aria-pressed',String(autoRefreshEnabled));
    autoRefreshButton.title=autoRefreshEnabled
      ?'Automatic project reads every 20 seconds. Turn off before playing EP pads.'
      :'Background project reads are off to avoid interrupting EP pad performance.';
  };
  // Results are parsed from the device archive on every scan: list sizes by
  // themselves cannot detect changes to a project whose length is unchanged.
  const visibleSnapshot=(nextListing,result)=>JSON.stringify({
    projects:nextListing?.projects||[],
    active:result?.active||false,
    profile:result?.profile||null,
    dependencies:result?.dependencies||null,
    model:result?.model||null
  });

  const renderEmpty=message=>{
    if(projectInspector)projectInspector.innerHTML='<div class="ep-project-empty">'+escapeHtml(message)+'</div>';
  };
  const renderList=()=>{
    if(!projectList)return;
    const projects=listing?.projects||[];
    if(!projects.length){
      projectList.innerHTML='<div class="ep-project-empty">NO PROJECTS FOUND</div>';
      return;
    }
    projectList.innerHTML=projects.map(project=>
      '<button type="button" class="ep-project-row'+
      (project.project===selectedProject?' selected':'')+
      '" data-project="'+escapeHtml(project.project)+'">'+
      '<span class="ep-project-number">P'+escapeHtml(project.project)+'</span>'+
      '<span>'+(project.active?'ACTIVE':'PROJECT')+'</span>'+
      '<span>'+formatBytes(project.size)+'</span></button>'
    ).join('');
    projectList.querySelectorAll('[data-project]').forEach(button=>{
      button.addEventListener('click',()=>{void selectProject(button.dataset.project);});
    });
  };
  const renderInspector=summary=>{
    if(!projectInspector)return;
    const sceneRows=summary.scenes.entries.slice(0,12).map(scene=>{
      const refs=GROUPS.map(group=>{
        const value=Number(scene.groups[group])||0;
        return group.toUpperCase()+(value?String(value).padStart(2,'0'):'—');
      }).join(' · ');
      const signature=scene.timeSignature
        ?scene.timeSignature.numerator+'/'+scene.timeSignature.denominator
        :'—';
      return '<tr><td>'+scene.index+'</td><td>'+refs+'</td><td>'+signature+'</td></tr>';
    }).join('');
    const patternRows=summary.patterns.entries.slice(0,24).map(pattern=>
      '<tr class="'+(pattern.sceneReferenced?'used':'')+'">'+
      '<td>'+escapeHtml(pattern.id)+'</td><td>'+pattern.bars+'</td>'+
      '<td>'+pattern.notes+'</td><td>'+pattern.automation+'</td></tr>'
    ).join('');
    const dependencyRows=summary.dependencies.entries.length
      ?summary.dependencies.entries.map(entry=>
        '<div class="ep-project-dependency '+entry.status+'" data-dependency-slot="'+slotLabel(entry.slot)+'">'+
        '<span class="ep-project-dependency-slot">'+slotLabel(entry.slot)+'</span>'+
        '<span class="ep-project-dependency-name">'+escapeHtml(entry.name||('SLOT '+slotLabel(entry.slot)))+'</span>'+
        '<span class="ep-project-dependency-meta">'+
          (entry.channels?entry.channels+'CH ':'')+
          (entry.sampleRate?entry.sampleRate+'HZ':'')+
        '</span>'+
        '<b>'+entry.status.toUpperCase()+'</b></div>'
      ).join('')
      :'<div class="ep-project-empty">NO SAMPLE DEPENDENCIES</div>';
    const missingPatterns=(summary.missingPatternReferences||[])
      .map(path=>String(path).replace(/^patterns\//,'').toUpperCase());
    projectInspector.innerHTML=[
      missingPatterns.length?'<div class="ep-project-warning" role="status">SCENE REFERENCES MISSING PATTERNS: '+
        escapeHtml(missingPatterns.join(', '))+'. READ ONLY. PROJECT WRITES BLOCKED.</div>':'',
      '<div class="ep-project-inspector-head"><div><strong>P',escapeHtml(summary.project),'</strong>',
      summary.active?'<b>ACTIVE</b>':'',
      '</div><span>READ ONLY · ',escapeHtml(summary.profileId||'EP'),' ',escapeHtml(summary.firmware),'</span></div>',
      '<div class="ep-project-kpis">',
      '<div><span>BPM</span><strong>',summary.bpm==null?'—':displayNumber(summary.bpm),'</strong></div>',
      '<div><span>SCENES</span><strong>',summary.scenes.used,'</strong></div>',
      '<div><span>PATTERNS</span><strong>',summary.patterns.total,'</strong></div>',
      '<div><span>PADS</span><strong>',summary.pads.assigned,'</strong></div></div>',
      '<section class="ep-project-section"><h3>FX</h3><div class="ep-project-fx">',
      '<b>',escapeHtml(summary.fx?.name?.toUpperCase()||'OFF'),'</b>',
      '<span>TYPE ',summary.fx?.type??0,'</span>',
      '<span>P1 ',displayNumber(summary.fx?.parameter1),'</span>',
      '<span>P2 ',displayNumber(summary.fx?.parameter2),'</span></div></section>',
      '<section class="ep-project-section ep-project-dependencies"><h3>SAMPLE DEPENDENCIES · ',
      summary.dependencies.available,'/',summary.dependencies.referenced,' AVAILABLE',
      summary.dependencies.missing?' · '+summary.dependencies.missing+' MISSING':' · COMPLETE',
      '</h3><div class="ep-project-dependency-summary">',
      '<strong class="',summary.dependencies.allAvailable?'complete':'missing','">',
      summary.dependencies.allAvailable?'ALL AVAILABLE':'MISSING SAMPLES',
      '</strong><span>',summary.dependencies.referenced,' REFERENCED</span></div>',
      '<div class="ep-project-dependency-list">',dependencyRows,'</div>',
      summary.pads.synth?'<div class="ep-project-note">'+summary.pads.synth+' SYNTH/SUPERTONE PAD(S) · NOT SAMPLE DEPENDENCIES</div>':'',
      '</section>',
      '<section class="ep-project-section"><h3>SCENES · ',summary.scenes.used,' USED · CURRENT ',summary.scenes.current||'—','</h3>',
      '<div class="ep-project-table-wrap"><table><thead><tr><th>#</th><th>A/B/C/D</th><th>SIG</th></tr></thead><tbody>',
      sceneRows||'<tr><td colspan="3">NO USED SCENES</td></tr>',
      '</tbody></table></div></section>',
      '<section class="ep-project-section"><h3>PATTERNS · ',summary.patterns.notes,' NOTES · ',summary.patterns.automation,' AUTOMATION</h3>',
      '<div class="ep-project-table-wrap"><table><thead><tr><th>ID</th><th>BARS</th><th>NOTES</th><th>AUTO</th></tr></thead><tbody>',
      patternRows||'<tr><td colspan="4">NO PATTERNS</td></tr>',
      '</tbody></table></div></section>'
    ].join('');
  };

  const captureRead=()=>{
    const revision=generation,session=getDeviceSession();
    const ownsView=()=>revision===generation;
    return{ownsView,canPublish:()=>ownsView()&&isConnected()&&getDeviceSession()===session};
  };

  const clearCurrentResult=()=>{
    if(!currentResult)return;
    currentResult=null;
    onProjectCleared();
  };

  const refresh=async()=>{
    if(!isConnected()||!allowExplicitRead())return false;
    if(loading)return queueRefresh();
    const {ownsView,canPublish}=captureRead();
    setLoading(true);
    let initialProject=null,drained=false;
    // Explicit Refresh invalidates the previous editor/Sequencer authority;
    // a failed list must not leave the old project actionable behind the error.
    clearCurrentResult();
    renderEmpty('READING PROJECT LIST...');
    setGlobalProgress('READING PROJECT LIST',20);
    try{
      const preferredProject=selectedProject;
      const nextListing=await listProjectArchivesReadOnly();
      if(!canPublish())return false;
      listing=nextListing;
      const requestedProject=pendingProject||preferredProject;
      pendingProject=null;
      selectedProject=
        listing.projects.find(project=>project.project===requestedProject)?.project||
        listing.projects.find(project=>project.active)?.project||
        listing.projects[0]?.project||
        null;
      initialProject=selectedProject;
      renderList();
      if(listing.profile?.id!=='ep133'&&listing.profile?.id!=='ep40'){
        renderEmpty('PROJECT SEMANTIC READER IS NOT VERIFIED FOR '+String(listing.profile?.id||'THIS DEVICE').toUpperCase()+'.');
        setStatus('PROJECTS · READ ONLY · SEMANTIC READER UNAVAILABLE');
        initialProject=null;
      }else if(!selectedProject){
        renderEmpty('NO PROJECTS FOUND.');
      }
    }catch(error){
      if(!canPublish())return false;
      listing=null;selectedProject=null;pendingProject=null;initialProject=null;renderList();
      renderEmpty('COULD NOT READ PROJECTS. CHECK THE DEVICE STATUS AND PRESS REFRESH TO RETRY.');
      setStatus('PROJECT LIST READ FAILED · CHECK LOGS');
      reportError('COULD NOT READ PROJECTS.',error);
      return false;
    }finally{
      if(ownsView()){
        setLoading(false);
        hideGlobalProgress();
        drained=drainQueuedRefresh();
      }
    }
    if(drained||!canPublish())return false;
    return initialProject?selectProject(initialProject,{skipListRender:true}):true;
  };

  async function selectProject(project,{skipListRender=false}={}){
    if(!isConnected()||!allowExplicitRead())return false;
    const id=String(project||'').padStart(2,'0');
    clearCurrentResult();
    selectedProject=id;
    if(!skipListRender)renderList();
    if(loading){
      pendingProject=id;
      return false;
    }
    pendingProject=null;
    const {ownsView,canPublish}=captureRead();
    setLoading(true);
    setGlobalProgress('READING PROJECT P'+id,45);
    renderEmpty('READING PROJECT P'+id+'...');
    try{
      const result=await readProjectArchiveReadOnly(id);
      if(canPublish()&&selectedProject===id){
        currentResult=result;
        renderInspector(summarizeProjectReadOnly(result,{getSampleSlot}));
        onProjectLoaded(result);
        setStatus('PROJECT P'+id+' · READ ONLY');
        return true;
      }
    }catch(error){
      if(canPublish()&&selectedProject===id){
        currentResult=null;
        onProjectCleared();
        renderEmpty('COULD NOT READ PROJECT P'+id+'. CHECK THE DEVICE STATUS AND PRESS REFRESH TO RETRY.');
        setStatus('PROJECT P'+id+' READ FAILED · CHECK LOGS');
        reportError('COULD NOT READ PROJECT P'+id+'.',error);
      }
    }finally{
      if(ownsView()){
        setLoading(false);
        hideGlobalProgress();
        if(!drainQueuedRefresh()){
          const queued=pendingProject;
          pendingProject=null;
          if(queued&&queued!==id&&canPublish())void selectProject(queued);
        }
      }
    }
    return false;
  }

  /** Quiet background reconciliation. No FILE writes, no progress takeover,
   *  no transient inspector blanking and no error modal on polling failures.
   *  Manual Refresh remains the explicit immediate retry path.
   */
  const refreshIfChanged=async()=>{
    if(!autoRefreshEnabled||loading||mode!=='projects'||!selectedProject||!isConnected()||!canAutoRefresh())return false;
    const currentId=selectedProject;
    const {ownsView,canPublish}=captureRead();
    const oldSnapshot=visibleSnapshot(listing,currentResult);
    setLoading(true);
    try{
      const latestListing=await listProjectArchivesReadOnly();
      // A completed authoritative list remains evidence for the selected
      // project in this session even if AUTO or visibility changed meanwhile.
      if(!canPublish()||selectedProject!==currentId)return false;
      const match=latestListing?.projects?.find(item=>item.project===currentId);
      const supported=['ep133','ep40'].includes(latestListing?.profile?.id);
      if(!match||!supported){
        // Unlike a transient transport failure, a successful list that no
        // longer contains this project is evidence that the old result is stale.
        listing=latestListing;
        selectedProject=null;
        clearCurrentResult();renderList();
        renderEmpty(supported?'SELECTED PROJECT IS NO LONGER AVAILABLE. SELECT A PROJECT OR REFRESH.':'PROJECT SEMANTIC READER IS UNAVAILABLE. REFRESH TO RECHECK.');
        setStatus('PROJECTS · READ ONLY · PREVIOUS PROJECT UNAVAILABLE');
        return true;
      }
      let retired=false;
      if(match.active&&currentResult&&!currentResult.active){
        // The list already withdrew the inactive-project prerequisite for
        // editing. Do not retain it if the following archive read times out.
        listing=latestListing;
        clearCurrentResult();renderList();
        renderEmpty('PROJECT P'+currentId+' IS NOW ACTIVE. READING CURRENT SAVED PROJECT...');
        setStatus('PROJECT P'+currentId+' · ACTIVE · READ ONLY');
        retired=true;
      }
      // Don't start another speculative read when polling has been paused or
      // a user explicitly queued Refresh. Its real list/selection comes next.
      if(queuedRefresh||!autoRefreshEnabled||mode!=='projects'||!canAutoRefresh())return retired;
      const latest=await readProjectArchiveReadOnly(currentId);
      if(!canPublish()||selectedProject!==currentId)return false;
      // No new editable draft can open during this read. A completed archive
      // can replace the last presentation, even if polling was stopped mid-read.
      if(!canReadProjects())return false;
      const freshSnapshot=visibleSnapshot(latestListing,latest);
      if(freshSnapshot===oldSnapshot)return false;
      listing=latestListing;
      currentResult=latest;
      renderList();
      renderInspector(summarizeProjectReadOnly(latest,{getSampleSlot}));
      onProjectLoaded(latest);
      setStatus('PROJECT P'+currentId+' · UPDATED FROM EP');
      return true;
    }catch(error){
      // A busy project runtime, MIDI timeout or a transient archive write may
      // be normal during device use; keep the last verified snapshot.
      if(canPublish())logAutoError('AUTO PROJECT REFRESH',error);
      return false;
    }finally{
      if(ownsView()){
        setLoading(false);
        if(!drainQueuedRefresh()){
          const queued=pendingProject;
          pendingProject=null;
          if(queued&&canPublish()&&mode==='projects')void selectProject(queued);
        }
      }
    }
  };

  const setMode=next=>{
    const nextMode=next==='projects'?'projects':'samples';
    if(mode!==nextMode)onModeChange();
    mode=nextMode;
    samplesPanel.hidden=mode!=='samples';
    projectsPanel.hidden=mode!=='projects';
    samplesButton.classList.toggle('selected',mode==='samples');
    projectsButton.classList.toggle('selected',mode==='projects');
    samplesButton.setAttribute('aria-selected',String(mode==='samples'));
    projectsButton.setAttribute('aria-selected',String(mode==='projects'));
    if(mode==='projects'){
      setStatus('PROJECTS · READ ONLY');
      if(!listing&&isConnected())void refresh();
    }
  };

  samplesButton?.addEventListener('click',()=>setMode('samples'));
  projectsButton?.addEventListener('click',()=>setMode('projects'));
  refreshButton?.addEventListener('click',()=>{if(isConnected())void refresh();});
  autoRefreshButton?.addEventListener('click',()=>{
    autoRefreshEnabled=!autoRefreshEnabled;
    updateAutoRefreshButton();
  });
  updateAutoRefreshButton();

  const reset=()=>{
    generation++;
    autoRefreshEnabled=false;
    updateAutoRefreshButton();
    cancelQueuedRefresh();
    listing=null;selectedProject=null;pendingProject=null;currentResult=null;
    setLoading(false);
    onProjectCleared();
    if(projectList)projectList.innerHTML='<div class="ep-project-empty">CONNECT EP SERIES</div>';
    renderEmpty('SELECT PROJECT TO INSPECT.');
  };

  reset();
  setMode('samples');
  if(typeof setIntervalFn==='function'){
    autoRefreshTimer=setIntervalFn(()=>{void refreshIfChanged();},Math.max(5000,Number(autoRefreshMs)||20000));
  }
  const dispose=()=>{
    generation++;
    cancelQueuedRefresh();setLoading(false);
    if(autoRefreshTimer!=null&&typeof clearIntervalFn==='function')clearIntervalFn(autoRefreshTimer);
    autoRefreshTimer=null;
  };
  return Object.freeze({
    setMode,refresh,selectProject,reset,refreshIfChanged,dispose,
    getCurrentResult:()=>currentResult,
    getState:()=>Object.freeze({
      mode,selectedProject,loading,autoRefreshEnabled,
      projectCount:listing?.projects?.length||0,
      hasCurrentResult:!!currentResult
    })
  });
}
