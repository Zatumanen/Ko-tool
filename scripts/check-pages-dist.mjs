import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BANNED=['tests','fixtures','scratch','corpus','docs','node_modules','.github','.agents','.codex'];
const AUDIO_WASM='js/audio/independent/src.wasm';
const AUDIO_WASM_SHA256='143a4ca25791ade2889643a0b03299553b5e35d1050530fdbb97f4be486654c3';
const LEGACY_AUDIO=/^(?:libsamplerate|libsndfile|libtag(?:_c)?|resample)\.wasm$|^resample(?:r|Module)\.js$/i;
const LOCAL_TAG=/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"[^>]*>/gi;

const exists=async p=>fs.stat(p).then(x=>x.isFile(),()=>false);
const assert=(ok,message)=>{if(!ok)throw new Error('Pages artifact: '+message);};

async function checkAudioAssets(root,directory=''){
  for(const entry of await fs.readdir(path.join(root,directory),{withFileTypes:true})){
    const relative=directory?directory+'/'+entry.name:entry.name;
    assert(!BANNED.includes(entry.name)&&!LEGACY_AUDIO.test(entry.name),
      'source-only or legacy audio asset leaked: '+relative);
    if(entry.isDirectory()){
      await checkAudioAssets(root,relative);
      continue;
    }
    assert(entry.isFile()&&(relative==='build-version.json'||/\.(?:html|css|js|wasm)$/i.test(entry.name)||
      /^js\/audio\/independent\/notices\/[a-z0-9.-]+\.txt$/i.test(relative)),
      'non-runtime artifact leaked: '+relative);
    if(/\.wasm$/i.test(entry.name))assert(relative===AUDIO_WASM,'unexpected WASM asset: '+relative);
  }
}

export async function checkPagesArtifact({
  distDir=path.join(ROOT,'dist'),
  expectedVersion=process.env.SPEEDUPPERCUT_BUILD_VERSION||process.env.GITHUB_SHA||null
}={}){
  const root=path.resolve(distDir);
  const [manifest,html]=await Promise.all([
    fs.readFile(path.join(root,'build-version.json'),'utf8'),
    fs.readFile(path.join(root,'index.html'),'utf8')
  ]);
  const {version}=JSON.parse(manifest);
  assert(typeof version==='string'&&/^[a-zA-Z0-9._-]+$/.test(version),'missing or unsafe build version');
  if(expectedVersion!=null)assert(version===expectedVersion,
    'built version '+version+' differs from verified SHA '+expectedVersion);
  assert(/<base\s+href="\.\/">/.test(html),'relative base URL is missing');
  const localAssets=[];
  for(const [,href] of html.matchAll(LOCAL_TAG)){
    if(/^(?:https?:|data:|\/\/|#)/i.test(href))continue;
    const [file,query='']=href.split('?');
    if(!/\.(?:js|css)$/.test(file))continue;
    const parameters=new URLSearchParams(query);
    assert(parameters.get('v')===version,'unversioned asset in index.html: '+file);
    assert(!file.includes('..')&&!file.startsWith('/'),'unsafe asset reference '+file);
    assert(await exists(path.join(root,file)),'missing asset '+file);
    localAssets.push(file);
  }
  for(const required of [
    'css/base.css','css/my-ep.css','css/my-ep-projects.css','css/visuals.css',
    'js/app.js','js/visuals/app.js'
  ])assert(localAssets.includes(required),'index.html misses required asset '+required);
  for(const dirname of BANNED)assert(!(await fs.stat(path.join(root,dirname)).then(()=>true,()=>false)),
    'source-only directory leaked: '+dirname);
  await checkAudioAssets(root);
  const wasm=await fs.readFile(path.join(root,AUDIO_WASM));
  assert(createHash('sha256').update(wasm).digest('hex')===AUDIO_WASM_SHA256,'unexpected audio WASM digest');
  for(const name of ['libsamplerate-COPYING.txt','wasi-libc-LICENSE.txt','wasi-libc-LICENSE-APACHE-LLVM.txt',
    'wasi-libc-LICENSE-APACHE.txt','wasi-libc-LICENSE-MIT.txt','musl-COPYRIGHT.txt','cloudlibc-LICENSE.txt','dlmalloc-NOTICE.txt'])
    assert(await exists(path.join(root,'js/audio/independent/notices',name)),'missing audio license notice '+name);
  // Versioning must apply to the nested module graph, not just index.html.
  for(const file of ['js/app.js','js/visuals/app.js','js/audio/audioEngine.js','js/audio/independent/engine.js']){
    const js=await fs.readFile(path.join(root,file),'utf8');
    for(const [,asset,stamp] of js.matchAll(/["'](\.{1,2}\/[^"'?#]+\.(?:js|css))\?v=([^"'#]+)["']/g)){
      assert(stamp===version,'stale nested import in '+file+': '+asset);
      assert(await exists(path.resolve(path.dirname(path.join(root,file)),asset)),
        'missing nested import in '+file+': '+asset);
    }
  }
  return Object.freeze({version,localAssets:Object.freeze(localAssets),root});
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  checkPagesArtifact().then(r=>console.log('Pages artifact verified:',r.version,
    '('+r.localAssets.length+' versioned entry assets)'))
    .catch(error=>{console.error(error);process.exitCode=1});
}
