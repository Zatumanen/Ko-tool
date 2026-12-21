import {test,expect} from '@playwright/test';

test('a source read failing after Cancel does not report a conversion error',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.addInitScript(()=>{
  const read=File.prototype.arrayBuffer;
  window.__cancelReadNames=[];
  File.prototype.arrayBuffer=function(){
   if(!['Disconnected.wav','Unstarted.wav'].includes(this.name))return read.call(this);
   window.__cancelReadNames.push(this.name);
   if(this.name==='Disconnected.wav')return new Promise((_,reject)=>{
    window.failCancelledRead=()=>reject(new DOMException('Source disappeared','NotReadableError'));
   });
   return read.call(this);
  };
 });
 await page.goto('/');
 const files=['Disconnected.wav','Unstarted.wav'].map(name=>({
  name,mimeType:'audio/wav',buffer:Buffer.from('in-flight source')
 }));
 await page.locator('#audio-upload').setInputFiles(files);
 await page.waitForFunction(()=>typeof window.failCancelledRead==='function');
 await page.locator('#cancel-button').click();
 await expect(page.locator('#status-bar')).toContainText('Cancelling');
 await page.evaluate(()=>window.failCancelledRead());
 await expect(page.locator('#overlay')).toBeHidden();
 await expect(page.locator('#status-bar')).toHaveText('Processing cancelled; completed files remain available.');
 await expect(page.getByRole('alertdialog')).toBeHidden();
 await expect(page.locator('#results-list .result-item')).toHaveCount(0);
 expect(await page.evaluate(()=>window.__cancelReadNames)).toEqual(['Disconnected.wav']);
});
