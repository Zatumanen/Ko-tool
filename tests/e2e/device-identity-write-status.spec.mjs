import{test,expect}from '@playwright/test';
import{readFile}from 'node:fs/promises';

test('My EP visibly explains a firmware-scoped sample write restriction',async({page})=>{
  const fixture=await readFile(new URL('./fake-ep-browser.js',import.meta.url),'utf8');
  await page.addInitScript({content:fixture.replace("sku='TE032AS001'","sku='TE032AS006'").replace("osVersion='2.5.1'","osVersion='2.6.1'")});
  await page.goto('/');
  await page.locator('#my-ep-icon').click();
  await expect(page.locator('#ep133-status')).toContainText('SYNCED',{timeout:12000});
  await page.setViewportSize({width:390,height:844});
  const identity=page.locator('.ep133-device-identity-status');
  await expect(identity).toBeVisible();
  await expect(identity).toHaveText(/OS 2\.6\.1.*SAMPLE TRANSFER WRITES UNVERIFIED FOR FIRMWARE/);
  await expect(identity).toHaveAttribute('title',/outside the verified firmware evidence/);
  await page.evaluate(()=>window.__fakeEp.disconnect());
  await expect(identity).toBeHidden();
  await expect(page.locator('#ep133-connection-overlay')).toHaveText('DEVICE DISCONNECTED');
});
