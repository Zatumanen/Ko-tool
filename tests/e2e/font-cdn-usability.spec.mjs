import{test,expect}from '@playwright/test';
import{fileURLToPath}from 'node:url';

test('daily controls retain text and accessible names without Font Awesome CDN',async({page})=>{
  await page.addInitScript({path:fileURLToPath(new URL('./fake-ep-browser.js',import.meta.url))});
  let blocked=0;
  await page.route('https://cdnjs.cloudflare.com/ajax/libs/font-awesome/**',route=>{
    blocked++;return route.abort();
  });
  await page.goto('/');
  expect(blocked).toBeGreaterThan(0);
  await expect(page.locator('#app-icon .fas')).toHaveCSS('font-family',/^(?!.*Font Awesome).*$/i);
  const openConverter=page.getByRole('button',{name:'Open SpeedUpperCut'});
  await expect(openConverter).toHaveText('SpeedUpperCut');
  const labels=await page.locator(".app-icon").evaluateAll(icons=>icons.filter(icon=>{
    const range=document.createRange();range.selectNodeContents(icon.querySelector("span"));
    const box=icon.getBoundingClientRect();
    return [...range.getClientRects()].some(r=>r.left<box.left-1||r.right>box.right+1||r.bottom>box.bottom+1);
  }).map(e=>e.id));
  expect(labels,"UX-05 icon text must stay in its own target").toEqual([]);
  await openConverter.click();
  await expect(page.getByRole('button',{name:'Select Files',exact:true})).toBeVisible();
  await page.locator('#main-window').getByRole('button',{name:'Close window',exact:true}).click();

  const openEP=page.getByRole('button',{name:'Open My EP'});
  await expect(openEP).toHaveText('My EP');
  await openEP.click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED');
  await page.getByRole('textbox',{name:'Search all 999 sample slots'}).fill('kick808');
  await expect(page.locator('[data-slot="7"]')).toBeVisible();
  await expect(page.getByRole('button',{name:'Clear search'})).toHaveText('×');
  await page.locator('#ep133-close').click();

  await page.getByRole('button',{name:'Open Visuals'}).click();
  await expect(page.locator('.vis-toolbar [data-action="start"]')).toHaveText('▶ START');
  await expect(page.getByRole('button',{name:'WAV Recorder'})).toBeVisible();
  await page.locator('[data-action="close"][title="Закрыть Visuals"]').click();

  await page.evaluate(async()=>{
    const {openPreview}=await import('/js/player.js');
    openPreview({file:{name:'smoke.wav'}},{
      state:{},saveBlob(){},esc:String,createAudioContext:()=>new AudioContext()
    });
  });
  await expect(page.getByRole('button',{name:'▶',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Download WAV',exact:true})).toHaveText('↓');
  await page.locator('#preview-window').getByRole('button',{name:'Close',exact:true}).click();
});
