import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {buildPages} from '../scripts/build-pages.mjs';
import {checkPagesArtifact} from '../scripts/check-pages-dist.mjs';

test('Pages rejects an exact blocked raster embedded in any allowed runtime text',async t=>{
  const distDir=await fs.mkdtemp(path.join(os.tmpdir(),'ko-pages-raster-'));
  t.after(()=>fs.rm(distDir,{recursive:true,force:true}));
  await buildPages({outDir:distDir,version:'raster-test'});
  const fixture=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
  const digest=createHash('sha256').update(fixture).digest('hex');
  const options={distDir,expectedVersion:'raster-test',additionalBlockedRasterDigests:[digest]};
  await checkPagesArtifact(options);
  await fs.writeFile(path.join(distDir,'css/fixture.css'),'.test{background:url(data:image/gif;base64,QQ==)}');
  await checkPagesArtifact(options);
  const payload=fixture.toString('base64');
  for(const [file,contents] of [
    ['css/fixture.css',".test{background:url('data:image/gif;base64,"+payload+"')}"],
    ['js/fixture.js','const x=`data:IMAGE/GIF;charset=ascii;BASE64,'+payload.replace(/\//g,'%2F')+'`;'],
    ['fixture.html','<img src="data:image/gif;base64,'+payload.slice(0,24)+'\n'+payload.slice(24)+'">']
  ]){
    const location=path.join(distDir,file);
    await fs.writeFile(location,contents);
    await assert.rejects(checkPagesArtifact(options),error=>
      error.message.includes('blocked historical raster')&&error.message.includes(file));
    await fs.unlink(location);
  }
});
