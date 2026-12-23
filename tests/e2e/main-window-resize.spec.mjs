import{test,expect}from '@playwright/test';

async function expectWindowTitleInViewport(page){
  const viewport=page.viewportSize();
  const bar=page.locator('#main-window .title-bar');
  await expect.poll(async()=>{
    const title=await bar.boundingBox();
    return !!title && title.x>=-1 && title.y>=-1 &&
      title.x+title.width<=viewport.width+1 && title.y<viewport.height;
  },{message:'SpeedUpperCut title must remain inside the resized viewport'}).toBe(true);
  const title=await bar.boundingBox();
  expect(title.x).toBeGreaterThanOrEqual(-1);
  expect(title.y).toBeGreaterThanOrEqual(-1);
  expect(title.x+title.width).toBeLessThanOrEqual(viewport.width+1);
  expect(title.y).toBeLessThan(viewport.height);
}

test('SpeedUpperCut stays reachable when docking and undocking DevTools',async({page})=>{
  await page.setViewportSize({width:1180,height:940});
  await page.goto('/');
  const win=page.locator('#main-window');
  await expect(win).toBeVisible();
  await expectWindowTitleInViewport(page);

  // Docked DevTools resize the page without a reload or a user drag.
  await page.setViewportSize({width:720,height:760});
  await expectWindowTitleInViewport(page);
  expect(await win.evaluate(element=>getComputedStyle(element).transform)).toBe('none');

  await page.setViewportSize({width:1180,height:940});
  await expectWindowTitleInViewport(page);
  await page.setViewportSize({width:440,height:690});
  await expectWindowTitleInViewport(page);
});

test('dragged SpeedUpperCut remains reachable across viewport changes',async({page})=>{
  await page.setViewportSize({width:1180,height:940});
  await page.goto('/');
  const bar=page.locator('#main-window .title-bar');
  const title=await bar.boundingBox();
  expect(title).not.toBeNull();

  await page.mouse.move(title.x+60,title.y+12);
  await page.mouse.down();
  await page.mouse.move(title.x+220,title.y+60,{steps:5});
  await page.mouse.up();
  await expectWindowTitleInViewport(page);

  await page.setViewportSize({width:620,height:760});
  await expectWindowTitleInViewport(page);
  await page.setViewportSize({width:1180,height:940});
  await expectWindowTitleInViewport(page);
});

test('UX-03 converter controls clear the taskbar at compact zoom-equivalent CSS sizes',async({page})=>{
  await page.setViewportSize({width:540,height:480});
  await page.goto('/');
  const edge=async()=>{
    const rect=await page.locator("#main-window").boundingBox();
    expect(rect.y+rect.height).toBeLessThanOrEqual((await page.locator(".taskbar").boundingBox()).y+1);
  };
  await expect(page.locator("#main-window")).toBeVisible();
  await edge();
  for(const [width,height] of [[849,501],[707,417],[853,480],[1061,626]]){
    await page.setViewportSize({width,height});
    for(const id of ['select-file-button','select-folder-button','clear-button']){
      const button=page.locator('#'+id);
      await button.focus();
      await expect(button).toBeInViewport({ratio:.99});
      await button.click({trial:true,timeout:4000});
      const rect=await button.boundingBox();
      expect(rect.y+rect.height).toBeLessThanOrEqual((await page.locator('.taskbar').boundingBox()).y+1);
    }
    await expectWindowTitleInViewport(page);
  }
});
