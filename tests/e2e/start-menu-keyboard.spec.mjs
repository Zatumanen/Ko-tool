import{test,expect}from '@playwright/test';

test('Start supports keyboard entry, navigation, Escape, and mouse dismissal',async({page})=>{
  await page.goto('/');
  const start=page.getByRole('button',{name:'Start',exact:true});
  const menu=page.locator('#start-menu');
  await expect(start).toHaveAttribute('aria-expanded','false');
  await page.keyboard.press('Tab');
  // Reach Start without focusing it through JavaScript.
  for(let i=0;i<20&&!await start.evaluate(el=>el===document.activeElement);i++)await page.keyboard.press('Tab');
  await expect(start).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(start).toHaveAttribute('aria-expanded','true');
  const items=menu.getByRole('menuitem');
  await expect(items.nth(0)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.locator('#errors-tab')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(start).toBeFocused();
  await expect(start).toHaveAttribute('aria-expanded','false');
  await page.keyboard.press('Space');
  await expect(items.nth(0)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(menu).toBeHidden();
  await expect(start).not.toBeFocused();
  await start.click();
  await expect(menu).toBeVisible();
  await items.nth(2).click();
  await expect(page.locator('#stats-tab')).toBeVisible();
  await page.locator('#status-bar').click();
  await expect(start).toHaveAttribute('aria-expanded','false');
});
