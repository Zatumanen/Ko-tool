import {test,expect} from '@playwright/test';
import {mkdir,writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';

function wav(frames=4800){
 const b=Buffer.alloc(44+frames*2);
 b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);
 b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
 b.writeUInt32LE(48000,24);b.writeUInt32LE(96000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);
 b.write('data',36);b.writeUInt32LE(frames*2,40);
 for(let i=0;i<frames;i++)b.writeInt16LE(Math.round(8000*Math.sin(i*.14)),44+i*2);
 return b;
}

async function holdFolderDrop(page){
 await page.locator('#drop-zone').evaluate((drop,bytes)=>{
  const file=new File([new Uint8Array(bytes)],'old.wav',{type:'audio/wav'});
  let first=true;
  const directory={name:'OLD PACK',isFile:false,isDirectory:true,createReader:()=>({
   readEntries:resolve=>{
    if(!first){resolve([]);return;}
    first=false;
    window.releaseOldFolder=()=>resolve([{name:file.name,isFile:true,file:read=>read(file)}]);
   }
  })};
  const dropEvent=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(dropEvent,'dataTransfer',{value:{items:[{webkitGetAsEntry:()=>directory}],files:[]}});
  drop.dispatchEvent(dropEvent);
 },Array.from(wav()));
 await page.waitForFunction(()=>typeof window.releaseOldFolder==='function');
}
async function releaseFolderDrop(page){
 await page.evaluate(async()=>{
  window.releaseOldFolder();
  // Drain callbacks plus the drop handler continuation before asserting absence.
  await new Promise(resolve=>setTimeout(resolve,0));
 });
}
for(const latest of ['Clear','Select Files']){
 test(`${latest} supersedes a slow older folder drop`,async({page})=>{
  await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
  await page.goto('/');
  await holdFolderDrop(page);
  if(latest==='Clear'){
   await page.locator('#clear-button').click();
  }else{
   await page.locator('#audio-upload').setInputFiles({name:'new.wav',mimeType:'audio/wav',buffer:wav()});
   await expect(page.locator('#results-list .result-item')).toHaveCount(1);
   await expect(page.locator('#overlay')).not.toBeVisible();
  }
  await releaseFolderDrop(page);
  await expect(page.locator('#log-tab')).not.toContainText('from folder');
  await expect(page.locator('#folder-download-area button')).toHaveCount(0);
  await expect(page.locator('#results-list .result-item')).toHaveCount(latest==='Clear'?0:1);
 });
}

test('native Chromium file drop can fall back to its FileList when entries are unavailable',async({page,context},testInfo)=>{
 const path=testInfo.outputPath('native-fallback.wav');
 const empty=testInfo.outputPath('empty-folder');
 await mkdir(empty,{recursive:true});
 await mkdir(dirname(path),{recursive:true});
 await writeFile(path,wav());
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.addInitScript(()=>{
  // Keep real async directory traversal, but expose the WAV only through FileList.
  const getEntry=DataTransferItem.prototype.webkitGetAsEntry;
  DataTransferItem.prototype.webkitGetAsEntry=function(){
   const entry=getEntry.call(this);
   return entry?.isDirectory?entry:null;
  };
  window.addEventListener('drop',event=>{
   const data=event.dataTransfer;
   window.dropFileEvidence={trusted:event.isTrusted,during:data.files.length};
   setTimeout(()=>{window.dropFileEvidence.after=data.files.length;},0);
  },true);
 });
 await page.goto('/');
 const box=await page.locator('#drop-zone').boundingBox();
 const point={x:box.x+box.width/2,y:box.y+box.height/2};
 const data={items:[],files:[empty,path],dragOperationsMask:1};
 const cdp=await context.newCDPSession(page);
 try{
  for(const type of ['dragEnter','dragOver','drop'])await cdp.send('Input.dispatchDragEvent',{type,...point,data});
 }finally{await cdp.detach();}
 await expect.poll(()=>page.evaluate(()=>window.dropFileEvidence)).toEqual({trusted:true,during:2,after:0});
 await expect(page.locator('#results-list .result-item')).toHaveText(/native-fallback\.wav/);
 await expect(page.locator('#folder-download-area button')).toBeVisible();
});
