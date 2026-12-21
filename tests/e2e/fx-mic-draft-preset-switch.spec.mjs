import{test,expect}from '@playwright/test';

test('an edited FX preset name commits without swallowing the click to switch presets',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 await page.locator('#fx-mic-icon').click();
 const studio=page.getByRole('dialog',{name:'FX-MIC Studio'});
 const name=studio.getByRole('textbox',{name:'Preset name'});
 await name.fill('First draft');
 await studio.getByRole('button',{name:'Edit FX preset 2'}).click();
 await expect(studio.getByRole('button',{name:'Edit FX preset 2'})).toHaveAttribute('aria-pressed','true');
 await studio.getByRole('button',{name:'Edit FX preset 1'}).click();
 await expect(name).toHaveValue('First draft');
});

test('preset notes commit when Close is clicked and reopen with Undo available',async({page})=>{
 await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
 await page.goto('/');
 const icon=page.locator('#fx-mic-icon');
 await icon.click();
 const studio=page.getByRole('dialog',{name:'FX-MIC Studio'});
 const notes=studio.getByRole('textbox',{name:'Preset notes'});
 await notes.fill('Keep the tail short');
 await studio.getByRole('button',{name:'Close FX-MIC Studio'}).click();
 await expect(studio).toBeHidden();
 await icon.click();
 await expect(notes).toHaveValue('Keep the tail short');
 await studio.getByRole('button',{name:'Undo edit'}).click();
 await expect(notes).toHaveValue('');
});
