import {test,expect} from '@playwright/test';

const studio='.fx-mic-window';
const body=studio+' .fx-body';
const css=async(page,selector,props)=>page.locator(selector).evaluate((element,props)=>{
 const c=getComputedStyle(element);return Object.fromEntries(props.map(k=>[k,c[k]]));
},props);
const open=async(page,size={width:1280,height:800},closeConverter=false)=>{
 await page.setViewportSize(size);
 await page.goto('/');
 // The existing converter opens over desktop icons at narrow widths.
 // Close it through its real button, rather than bypassing pointer input.
 if(closeConverter||size.width<=520)await page.locator('#main-window .title-bar .close').click();
 await page.getByRole('button',{name:'Open FX-MIC Studio'}).click();
 await expect(page.getByRole('dialog',{name:'FX-MIC Studio'})).toBeVisible();
};
test.beforeEach(async({page})=>{
 await page.addInitScript(()=>{
  window.__fxThemeDeviceAttempts=0;
  Object.defineProperty(navigator,'serial',{configurable:true,value:{
   requestPort(){window.__fxThemeDeviceAttempts++;throw Error('Local FX theme test forbids real Serial.');},getPorts:async()=>[]
  }});
  Object.defineProperty(navigator,'requestMIDIAccess',{configurable:true,value:async()=>{
   window.__fxThemeDeviceAttempts++;throw Error('Local FX theme test forbids Web MIDI.');
  }});
 });
});
test.afterEach(async({page})=>{
 expect(await page.evaluate(()=>window.__fxThemeDeviceAttempts)).toBe(0);
});

test('FX-MIC adopts the existing classic titlebar, bevels, selected state and accessible danger/focus states',async({page})=>{
 await open(page);
 const shell=['backgroundColor','color','borderTopWidth','borderTopStyle','borderTopColor','borderLeftColor','borderRightColor','borderBottomColor','borderRadius','fontFamily'];
 const title=['backgroundColor','color','fontFamily','fontSize','fontWeight','padding','letterSpacing'];
 expect.soft(await css(page,studio,shell)).toEqual(await css(page,'#main-window',shell));
 expect.soft(await css(page,studio+' > .title-bar',title)).toEqual(await css(page,'#main-window > .title-bar',title));
 expect.soft(await css(page,body,['backgroundColor','backgroundImage','color'])).toEqual({backgroundColor:'rgb(192, 192, 192)',backgroundImage:'none',color:'rgb(0, 0, 0)'});
 const control=['backgroundColor','color','borderTopStyle','borderTopWidth','borderRadius'];
 const raised={backgroundColor:'rgb(192, 192, 192)',color:'rgb(0, 0, 0)',borderTopStyle:'outset',borderTopWidth:'2px',borderRadius:'0px'};
 const selected={...raised,backgroundColor:'rgb(0, 0, 128)',color:'rgb(255, 255, 255)',borderTopStyle:'inset'};
 expect.soft(await css(page,'[data-workspace="samples"]',control)).toEqual(raised);
 expect.soft(await css(page,'[data-workspace="presets"]',control)).toEqual(selected);
 expect.soft(await css(page,'[data-select-preset="0"]',control)).toEqual(selected);
 expect.soft(await css(page,'[data-select-preset="0"] small',['color'])).toEqual({color:'rgb(255, 255, 255)'});
 expect.soft(await css(page,'[data-select-preset="1"]',control)).toEqual(raised);
 expect.soft(await css(page,'[data-fx-pane="presets"]',['backgroundColor','borderTopStyle','borderRadius','backgroundImage'])).toEqual({backgroundColor:'rgb(255, 255, 255)',borderTopStyle:'inset',borderRadius:'0px',backgroundImage:'none'});
 for(const selector of ['[data-pack-name]','[data-preset-comment]','[data-preset]']){
  expect.soft(await css(page,selector,control)).toEqual({...raised,backgroundColor:'rgb(255, 255, 255)',borderTopStyle:'inset'});
 }
 const disabled=page.getByRole('button',{name:'Undo edit'});
 await expect(disabled).toBeDisabled();
 expect.soft(await css(page,'[data-action="undo"]',['color','opacity','cursor'])).toEqual({color:'rgb(102, 102, 102)',opacity:'1',cursor:'not-allowed'});
 const danger='[data-action="reset-preset"]';
 expect.soft(await css(page,danger,['color','borderTopStyle'])).toEqual({color:'rgb(128, 0, 0)',borderTopStyle:'outset'});
 // Native mouse and keyboard state checks; actual navigation remains functional.
 const samples=page.getByRole('button',{name:'Samples',exact:true});
 await samples.hover();
 expect.soft(await css(page,'[data-workspace="samples"]',['backgroundColor'])).toEqual({backgroundColor:'rgb(223, 223, 223)'});
 await page.mouse.down();
 expect.soft(await css(page,'[data-workspace="samples"]',['borderTopStyle'])).toEqual({borderTopStyle:'inset'});
 await page.mouse.up();
 await expect(samples).toHaveAttribute('aria-pressed','true');
 await expect(page.locator('[data-fx-slot]')).toHaveCount(4);
 await samples.focus();
 await page.keyboard.press('Tab');
 expect.soft(await page.evaluate(()=>{
  const s=getComputedStyle(document.activeElement);
  return{focus:document.activeElement.matches(':focus-visible'),outline:s.outlineStyle,width:s.outlineWidth,color:s.outlineColor};
 })).toEqual({focus:true,outline:'solid',width:'3px',color:'rgb(0, 0, 128)'});
 await page.getByRole('button',{name:'Live',exact:true}).click();
 await expect(page.getByRole('button',{name:'Connect EP-2350'})).toBeDisabled();
 await expect(page.getByRole('button',{name:'Samples',exact:true})).toBeHidden();
 await page.getByRole('button',{name:'Emulation',exact:true}).click();
 await expect(page.getByRole('button',{name:'Samples',exact:true})).toBeVisible();
});

for(const size of [{width:1280,height:800},{width:1061,height:626},{width:849,height:501},{width:707,height:417},{width:375,height:812}]){
 test('FX window and accessible controls remain within viewport and above taskbar '+size.width+'×'+size.height,async({page})=>{
  await open(page,size);
  const g=await page.evaluate(()=>{
   const w=document.querySelector('.fx-mic-window').getBoundingClientRect();
   const t=document.querySelector('.taskbar').getBoundingClientRect();
   const b=document.querySelector('.fx-body');
   return{left:w.left,right:w.right,bottom:w.bottom,top:w.top,taskY:t.top,vw:innerWidth,scrollWidth:b.scrollWidth,clientWidth:b.clientWidth};
  });
  expect.soft(g.left).toBeGreaterThanOrEqual(0);
  expect.soft(g.right).toBeLessThanOrEqual(g.vw+.5);
  expect.soft(g.top).toBeGreaterThanOrEqual(0);
  expect.soft(g.bottom).toBeLessThanOrEqual(g.taskY+.5);
  expect.soft(g.scrollWidth).toBeLessThanOrEqual(g.clientWidth+1);
  await page.getByRole('button',{name:'Samples',exact:true}).click();
  await expect(page.getByLabel('WAV slot 4')).toBeVisible();
  await page.getByRole('button',{name:'Audition',exact:true}).click();
  await page.getByRole('button',{name:'Stop audio'}).click();
  await expect(page.locator('[data-fx-status]')).toContainText('Stopped');
  await page.getByRole('button',{name:'Close FX-MIC Studio'}).click();
  await expect(page.getByRole('dialog',{name:'FX-MIC Studio'})).toBeHidden();
 });
}

test('wrapped long status and sticky tabs do not overlap; JSON apply remains reachable in long content',async({page})=>{
 await open(page,{width:1061,height:626});
 await page.getByRole('button',{name:'All sections'}).click();
 const packName='LONG PACK NAME '.repeat(8).trim();
 await page.getByLabel('Pack name').fill(packName);
 await page.getByLabel('Pack name').press('Tab');
 await page.getByRole('button',{name:'Save local pack'}).click();
 await expect(page.locator('[data-fx-status]')).toHaveText('Saved locally: '+packName);
 await page.locator(body).evaluate(el=>el.scrollTo({top:500,behavior:'instant'}));
 const header=await page.evaluate(()=>{
  const get=selector=>document.querySelector(selector).getBoundingClientRect().toJSON();
  return {nav:get('.fx-primary-nav'),tabs:get('.fx-workspace-tabs'),body:get('.fx-body')};
 });
 expect.soft(header.nav.height).toBeGreaterThan(52);
 expect.soft(header.tabs.top).toBeGreaterThanOrEqual(header.nav.bottom-.5);
 expect.soft(header.tabs.bottom).toBeLessThanOrEqual(header.body.bottom+.5);
 const disclosure=page.locator(body+' summary').filter({hasText:/^config\.json$/});
 await disclosure.click();
 await page.locator(body).evaluate(el=>el.scrollTo({top:el.scrollHeight,behavior:'instant'}));
 const apply=page.getByRole('button',{name:'Apply config'});
 await expect(apply).toBeVisible();
 expect(await apply.evaluate(e=>{
  const r=e.getBoundingClientRect(),at=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
  return e===at||e.contains(at);
 })).toBe(true);
});

test('dragging FX to the lower edge and resizing/reopening keeps its taskbar clearance',async({page})=>{
 await open(page);
 const bar=await page.locator(studio+' .title-bar').boundingBox();
 const x=bar.x+100,y=bar.y+bar.height/2;
 await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x,790,{steps:10});await page.mouse.up();
 const gap=()=>page.evaluate(()=>document.querySelector('.taskbar').getBoundingClientRect().top-document.querySelector('.fx-mic-window').getBoundingClientRect().bottom);
 expect.soft(await gap()).toBeGreaterThanOrEqual(-.5);
 await page.setViewportSize({width:1061,height:626});
 await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
 expect.soft(await gap()).toBeGreaterThanOrEqual(-.5);
 await page.getByRole('button',{name:'Close FX-MIC Studio'}).click();
 await page.getByRole('button',{name:'Open FX-MIC Studio'}).click();
 expect.soft(await gap()).toBeGreaterThanOrEqual(-.5);
});

async function sweepFxKeyboard(page){
 await page.locator(body).evaluate(el=>el.scrollTo({top:0,behavior:'instant'}));
 await page.getByRole('button',{name:'Emulation',exact:true}).focus();
 const visited=[];
 for(let i=0;i<100;i++){
  await page.keyboard.press('Tab');
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const control=await page.evaluate(()=>{
   const el=document.activeElement;
   if(!el.closest('#fx-mic-window .fx-body'))return null;
   const r=el.getBoundingClientRect(),at=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2),style=getComputedStyle(el);
   return {
    name:el.getAttribute('aria-label')||el.getAttribute('data-action')||el.textContent.trim().slice(0,40)||el.tagName,
    hit:el===at||el.contains(at),
    visibleFocus:el.matches(':focus-visible')&&style.outlineStyle!=='none'&&style.outlineWidth!=='0px'
   };
  });
  if(!control)break;
  visited.push(control);
 }
 return visited;
}
for(const size of [{width:707,height:417},{width:1061,height:626}]){
 test('keyboard focus is physically visible through a wrapped sticky header '+size.width+'×'+size.height,async({page})=>{
  await page.emulateMedia({reducedMotion:'reduce'});
  await open(page,size);
  await page.getByRole('button',{name:'All sections',exact:true}).click();
  const short=await sweepFxKeyboard(page);
  expect.soft(short.length).toBe(55);
  expect.soft(short.filter(control=>!control.hit||!control.visibleFocus)).toEqual([]);
  const packName='PACK-'+'A'.repeat(115);
  await page.getByLabel('Pack name').fill(packName);
  await page.getByLabel('Pack name').press('Tab');
  await page.getByRole('button',{name:'Save local pack'}).click();
  await expect(page.locator('[data-fx-status]')).toHaveText('Saved locally: '+packName);
  const long=await sweepFxKeyboard(page);
  expect.soft(long.length).toBe(57);
  expect.soft(long.filter(control=>!control.hit||!control.visibleFocus)).toEqual([]);
 });
}

test('sticky focus inset follows the current header, resize and reopen without accumulating observers',async({page})=>{
 await page.addInitScript(()=>{
  const Native=window.ResizeObserver;
  const observed=new Set();let maximum=0;
  window.__fxHeaderObservers=()=>({count:observed.size,maximum,connected:[...observed].every(e=>e.isConnected)});
  window.ResizeObserver=class{
   constructor(callback){this.native=new Native(callback);this.headers=new Set();}
   observe(element,options){
    if(element.matches('.fx-sticky-header')){
     this.headers.add(element);observed.add(element);maximum=Math.max(maximum,observed.size);
    }
    this.native.observe(element,options);
   }
   unobserve(element){this.headers.delete(element);observed.delete(element);this.native.unobserve(element);}
   disconnect(){for(const element of this.headers)observed.delete(element);this.headers.clear();this.native.disconnect();}
  };
 });
 await open(page,{width:707,height:417},true);
 const count=()=>page.evaluate(()=>window.__fxHeaderObservers());
 const assertCurrent=async()=>expect.poll(count).toEqual({count:1,maximum:1,connected:true});
 const inset=()=>page.evaluate(()=>{
  const header=document.querySelector('.fx-sticky-header');
  return {position:getComputedStyle(header).position,height:header.getBoundingClientRect().height,
   padding:parseFloat(getComputedStyle(document.querySelector('.fx-body')).scrollPaddingTop)};
 });
 const assertInset=async()=>{
  await expect.poll(async()=>{const r=await inset();return r.position==='sticky'&&r.padding===Math.ceil(r.height+5);}).toBe(true);
 };
 await assertCurrent();await assertInset();
 for(const name of ['Samples','Audition','All sections','Presets']){
  await page.getByRole('button',{name,exact:true}).click();
  await assertCurrent();await assertInset();
 }
 const short=await inset();
 // Status is also updated in place by the live/offline feedback code, not
 // solely through render(). Verify the existing observed header reacts.
 await page.evaluate(()=>{
  window.__sameFxHeader=document.querySelector('.fx-sticky-header');
  const status=document.querySelector('[data-fx-status]');
  window.__priorFxStatus=status.textContent;
  status.textContent='Local status: '+'A'.repeat(115);
 });
 await assertCurrent();await assertInset();
 expect((await inset()).padding).toBeGreaterThan(short.padding);
 expect(await page.evaluate(()=>window.__sameFxHeader===document.querySelector('.fx-sticky-header'))).toBe(true);
 await page.evaluate(()=>{document.querySelector('[data-fx-status]').textContent=window.__priorFxStatus;});
 await assertInset();
 expect((await inset()).padding).toBe(short.padding);
 const packName='LONG PACK NAME '.repeat(8).trim();
 await page.getByLabel('Pack name').fill(packName);await page.getByLabel('Pack name').press('Tab');
 await page.getByRole('button',{name:'Save local pack'}).click();
 await expect(page.locator('[data-fx-status]')).toHaveText('Saved locally: '+packName);
 await assertCurrent();await assertInset();
 expect((await inset()).padding).toBeGreaterThan(short.padding);
 await page.setViewportSize({width:375,height:812});
 await expect.poll(async()=>{const r=await inset();return [r.position,r.padding];}).toEqual(['static',0]);
 await page.setViewportSize({width:1061,height:626});
 await assertCurrent();await assertInset();
 await page.getByRole('button',{name:'Close FX-MIC Studio'}).click();
 await expect.poll(count).toEqual({count:0,maximum:1,connected:true});
 await page.getByRole('button',{name:'Open FX-MIC Studio'}).click();
 await assertCurrent();await assertInset();
});

test('older browser without ResizeObserver retains ordinary accessible navigation rather than hiding focus',async({page})=>{
 await page.addInitScript(()=>Object.defineProperty(window,'ResizeObserver',{value:undefined,configurable:true}));
 await page.emulateMedia({reducedMotion:'reduce'});
 await open(page,{width:707,height:417});
 expect(await css(page,'.fx-sticky-header',['position'])).toEqual({position:'static'});
 await page.getByRole('button',{name:'All sections',exact:true}).click();
 const controls=await sweepFxKeyboard(page);
 expect(controls.length).toBe(55);
 expect(controls.filter(control=>!control.hit||!control.visibleFocus)).toEqual([]);
});
