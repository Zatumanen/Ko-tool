import{test,expect}from '@playwright/test';

test('UX-09 conversion errors contain keyboard actions and restore focus',async({page})=>{
  await page.goto('/');
  const opener=page.locator('#select-file-button');
  await opener.focus();
  await page.locator('#audio-upload').setInputFiles({name:'broken.wav',mimeType:'audio/wav',buffer:Buffer.from('RIFFbad')});
  const ok=page.locator('#error-ok');
  await expect(ok).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#error-close')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(ok).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#error-dialog')).toBeHidden();
  await expect(page.locator('.start-button')).toHaveAttribute('aria-expanded','false');
  await expect(opener).toBeFocused();
});
