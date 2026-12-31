import test from 'node:test';
import assert from 'node:assert/strict';
import {createProjectReadOnlyController} from '../js/ep133/ui/projectReadOnlyController.js';
const noop=()=>{};
const element=()=>({hidden:false,innerHTML:'',textContent:'',classList:{toggle:noop},setAttribute:noop,querySelectorAll:()=>[],addEventListener(key,fn){this[key]=fn;}});
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};};
function fixture(){
  const projects=[{project:'01',active:false},{project:'02',active:false}];
  let listing={projects,profile:{id:'ep133'}},session='EP1',read=null,list=null,editor=null,explicitAllowed=true;
  const pendingStates=[];let listRequests=0;
  const samplesPanel=element(),projectsPanel=element(),projectList=element(),projectInspector=element(),autoRefreshButton=element();
  const loadProject=id=>({project:id,active:!!listing.projects.find(p=>p.project===id)?.active,profile:listing.profile,model:{}});
  const reads=[],actions=[];
  const controller=createProjectReadOnlyController({samplesPanel,projectsPanel,projectList,projectInspector,autoRefreshButton,samplesButton:element(),projectsButton:element(),
    isConnected:()=>true,getDeviceSession:()=>session,canAutoRefresh:()=>true,canReadProjects:()=>explicitAllowed,
    onReadPendingChange:value=>pendingStates.push(value),
    listProjectArchivesReadOnly:()=>{listRequests++;return list?list.promise:Promise.resolve(listing);},
    readProjectArchiveReadOnly:id=>{reads.push(id);return read?read.promise:Promise.resolve(loadProject(id));},
    onProjectCleared:()=>{editor=null;actions.push('clear');},onProjectLoaded:value=>{editor=value;actions.push('load:'+value.project);}
  });
  return{controller,projectInspector,reads,actions,pendingStates,get listRequests(){return listRequests;},get editor(){return editor;},
    allowExplicit:value=>{explicitAllowed=value;},toggleAuto:()=>autoRefreshButton.click(),setList:value=>{listing=value;},
    holdList:()=>list=deferred(),holdRead:()=>read=deferred(),resumeRead:()=>{read=null;},resumeList:()=>{list=null;},
    changeSession:()=>{session='EP2';controller.reset();},polling:()=>{controller.setMode('projects');autoRefreshButton.click();},loadProject};
}

test('manual refresh invalidates the previously actionable editor before a failing list read',async()=>{
  const f=fixture();assert.equal(await f.controller.refresh(),true);assert.equal(f.editor.project,'01');
  const hold=f.holdList(),pending=f.controller.refresh();
  assert.equal(f.controller.getCurrentResult(),null);assert.equal(f.editor,null);
  hold.reject(new Error('timeout'));assert.equal(await pending,false);
  assert.equal(f.controller.getState().selectedProject,null);assert.equal(f.editor,null);
  f.resumeList();assert.equal(await f.controller.refresh(),true);assert.equal(f.editor.project,'01');
});
for(const listing of [{projects:[],profile:{id:'ep133'}},{projects:[{project:'01'}],profile:{id:'ep1320'}}])
  test('manual refresh clears old editor for empty/unsupported listing: '+listing.profile.id,async()=>{
    const f=fixture();await f.controller.refresh();assert.equal(f.editor.project,'01');
    f.setList(listing);await f.controller.refresh();
    assert.equal(f.controller.getCurrentResult(),null);assert.equal(f.editor,null);assert.equal(f.reads.length,1);
  });
test('new explicit selection never leaves old editor actionable while its read is pending',async()=>{
  const f=fixture();await f.controller.refresh();const hold=f.holdRead(),pending=f.controller.selectProject('02');
  assert.equal(f.controller.getState().selectedProject,'02');assert.equal(f.editor,null);
  hold.resolve(f.loadProject('02'));assert.equal(await pending,true);assert.equal(f.editor.project,'02');
});
test('a confirmed missing project in an automatic list invalidates the old editor; transient polling error does not',async()=>{
  const f=fixture();await f.controller.refresh();f.polling();const hold=f.holdList(),failed=f.controller.refreshIfChanged();
  hold.reject(Error('timeout'));assert.equal(await failed,false);assert.equal(f.editor.project,'01');f.resumeList();
  f.setList({projects:[{project:'02',active:false}],profile:{id:'ep133'}});
  assert.equal(await f.controller.refreshIfChanged(),true);assert.equal(f.controller.getState().selectedProject,null);
  assert.equal(f.controller.getCurrentResult(),null);assert.equal(f.editor,null);
});
test('automatic list confirming selected project became active removes old editable result even if the following read fails',async()=>{
  const f=fixture();await f.controller.refresh();f.polling();assert.equal(f.editor.active,false);
  f.setList({projects:[{project:'01',active:true}],profile:{id:'ep133'}});
  const hold=f.holdRead(),pending=f.controller.refreshIfChanged();await Promise.resolve();
  assert.equal(f.editor,null);hold.reject(new Error('temporary archive read failure'));await pending;
  assert.equal(f.controller.getCurrentResult(),null);assert.equal(f.editor,null);
  f.resumeRead();assert.equal(await f.controller.refreshIfChanged(),true);assert.equal(f.editor.active,true);
});

test('manual refresh honors the most recent explicit project selection made while its list was pending',async()=>{
  const f=fixture();await f.controller.refresh();const hold=f.holdList(),pending=f.controller.refresh();
  assert.equal(await f.controller.selectProject('02'),false);assert.equal(f.editor,null);
  hold.resolve({projects:[{project:'01'},{project:'02'}],profile:{id:'ep133'}});
  assert.equal(await pending,true);assert.equal(f.editor.project,'02');
  assert.deepEqual(f.reads,['01','02']);
});
test('a stale manual refresh cannot restore its editor after device reset',async()=>{
  const f=fixture();await f.controller.refresh();const hold=f.holdList(),pending=f.controller.refresh();
  f.changeSession();hold.resolve({projects:[{project:'01'}],profile:{id:'ep133'}});
  assert.equal(await pending,false);assert.equal(f.controller.getCurrentResult(),null);assert.equal(f.editor,null);
});


test('manual Refresh queued during AUTO is performed once even if the earlier poll fails',async()=>{
  const f=fixture();await f.controller.refresh();f.polling();const hold=f.holdList(),auto=f.controller.refreshIfChanged();
  const before=f.listRequests;const manual=f.controller.refresh(),duplicate=f.controller.refresh();
  assert.equal(f.listRequests,before);
  f.resumeList();hold.reject(Error('temporary automatic list error'));
  assert.equal(await auto,false);assert.equal(await manual,true);assert.equal(await duplicate,true);
  assert.equal(f.listRequests,before+1);assert.equal(f.editor.project,'01');
});
test('automatic reconciliation disables new edit entry without dropping the previously presented result',async()=>{
  const f=fixture();await f.controller.refresh();f.polling();const previous=f.editor;
  const hold=f.holdList(),auto=f.controller.refreshIfChanged();
  assert.equal(f.pendingStates.at(-1),true);assert.equal(f.editor,previous);
  f.resumeList();hold.reject(Error('temporary automatic list error'));await auto;
  assert.equal(f.pendingStates.at(-1),false);assert.equal(f.editor,previous);
});
test('an existing unsaved editor draft prevents explicit project refresh/switch rather than being cleared',async()=>{
  const f=fixture();await f.controller.refresh();const previous=f.editor,clears=f.actions.filter(a=>a==='clear').length;
  f.allowExplicit(false);const before=f.listRequests;
  assert.equal(await f.controller.refresh(),false);assert.equal(await f.controller.selectProject('02'),false);
  assert.equal(f.listRequests,before);assert.equal(f.editor,previous);assert.equal(f.actions.filter(a=>a==='clear').length,clears);
});
for(const change of ['auto-off','samples'])test('confirmed missing project is retired even while stopping the pending AUTO poll: '+change,async()=>{
  const f=fixture();await f.controller.refresh();f.polling();const hold=f.holdList(),auto=f.controller.refreshIfChanged();
  if(change==='auto-off')f.toggleAuto();else f.controller.setMode('samples');
  const before=f.reads.length;f.resumeList();hold.resolve({projects:[{project:'02'}],profile:{id:'ep133'}});
  await auto;assert.equal(f.editor,null);assert.equal(f.controller.getCurrentResult(),null);assert.equal(f.reads.length,before);
});
test('queued explicit refresh is cancelled on device reset, never replayed on replacement session',async()=>{
  const f=fixture();await f.controller.refresh();f.polling();const hold=f.holdList(),auto=f.controller.refreshIfChanged();
  const manual=f.controller.refresh(),before=f.listRequests;
  f.changeSession();f.resumeList();hold.resolve({projects:[{project:'01'}],profile:{id:'ep133'}});
  await auto;assert.equal(await manual,false);assert.equal(f.listRequests,before);assert.equal(f.editor,null);
});
