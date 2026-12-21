import{test,expect}from '@playwright/test';

test('a pending optional icon sheet does not block startup or the file picker',async({page})=>{
  let release,arrived;
  const held=new Promise(resolve=>release=resolve);
  const requested=new Promise(resolve=>arrived=resolve);
  await page.route('https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',async route=>{
    arrived();
    await held;
    await route.abort();
  });
  try{
    await page.goto('/',{waitUntil:'commit'});
    await requested;
    await expect(page.locator('#drop-zone')).toHaveAttribute('role','button');
    await expect(page.locator('#optional-icon-css')).toHaveAttribute('media','print');
    const [chooser]=await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('#select-file-button').click()
    ]);
    expect(chooser.isMultiple()).toBe(true);
  }finally{release();}
});
