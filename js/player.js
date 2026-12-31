import{folderOutputFileName,outputFileName}from './output-name.js';

export function openPreview(item,{state,saveBlob,esc,createAudioContext}){
  // Reuse the close path so a replaced preview cannot keep playing.
  document.querySelector('#preview-window .preview-close')?.click();

  const w=document.createElement('div');
  w.id='preview-window';
  w.className='preview-window';
  const result=item.result||{};
  const downloadName=item.outputName??(item.fromFolder?folderOutputFileName:outputFileName)(item.file.name);
  const quality={hi:'HI',mid:'MID',lo:'LO'}[item.fidelity]||'HI';
  const ch=result.channels===1?'MONO':'STEREO';
  const rate=result.sampleRate||46875;
  const bits=result.bitDepth||16;
  const kbps=Math.round(rate*bits*(result.channels||2)/1000);
  const loop=item.playmode==='loop';
  const mode=loop?'LOOP':'ONE';

  w.innerHTML=`
    <div class="preview-title" title="Drag to move">
      <span class="preview-brand">K.O. Play II</span>
      <div class="window-controls">
        <button type="button" class="preview-minimize" aria-label="Minimize">_</button>
        
        <button type="button" class="preview-close" aria-label="Close">×</button>
      </div>
    </div>
    <div class="preview-menu">
      <button type="button" class="preview-menu-button preview-file-menu" aria-expanded="false" aria-controls="preview-save">File</button><button type="button" class="preview-menu-button preview-options-menu">Options</button>
    </div>
    <div class="preview-body">
      <div class="preview-file" title="${esc(item.file.name)}">${esc(downloadName)}</div>
      <div class="preview-main">
        <div class="preview-display">
          <div class="display-stat"><span>TRACK</span><b>1</b></div>
          <div class="display-stat"><span>MIN</span><b class="preview-min">00</b></div>
          <div class="display-stat"><span>SEC</span><b class="preview-sec">00</b></div>
          <div class="display-mode">
            <span>MODE</span>
            <b>${rate/1000}kHz ${kbps}Kbit/s</b>
            <b>${quality} ${ch} ${mode}</b>
          </div>
          <button type="button" class="preview-download display-download" title="Download WAV" aria-label="Download WAV">↓</button>
        </div>
        <div class="preview-progress" role="slider" aria-label="Playback position" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" tabindex="0">
          <div class="preview-progress-fill"></div>
        </div>
        <div class="preview-controls">
          <button type="button" class="preview-rewind" title="Go to beginning">|&lt;&lt;</button>
          <button type="button" class="preview-stop" title="Stop">■</button>
          <button type="button" class="preview-play" title="Play / pause">▶</button>
          <button type="button" class="preview-forward" title="Go to end">&gt;&gt;|</button>
          <button type="button" class="preview-back5" title="Rewind 5 seconds">◀ 5s</button>
          <button type="button" class="preview-forward5" title="Forward 5 seconds">5s ▶</button>
        </div>
        <div class="preview-play-status" role="status" hidden></div>
        <button type="button" id="preview-save" hidden>Save WAV…</button>
        <div class="preview-options-popup" hidden>
        <div class="preview-options-row"><b>PLAYBACK</b><button type="button" data-rate="1">1×</button><button type="button" data-rate="0.5" class="selected">0.5×</button></div>
        <div class="preview-options-row"><b>VOL</b><input type="range" min="0" max="1" step="0.01" value="1" aria-label="Volume"></div>
      </div>
      </div>

    </div>`;
  document.body.appendChild(w);

  const currentMin=w.querySelector('.preview-min');
  const currentSec=w.querySelector('.preview-sec');
  const fill=w.querySelector('.preview-progress-fill');
  const bar=w.querySelector('.preview-progress');
  const play=w.querySelector('.preview-play');
  const playStatus=w.querySelector('.preview-play-status');
  const volume=w.querySelector('.preview-options-popup input');
  const ctx=state.ctx||createAudioContext();
  state.ctx=ctx;

  let buffer=null;
  let source=null;
  let gain=null;
  let ratePlay=.5;
  let offset=0;
  let startedAt=0;
  let playing=false;
  let pendingStart=null;
  let raf=0;

  const fmt=s=>{
    s=Number.isFinite(s)?Math.max(0,s):0;
    return {m:String(Math.floor(s/60)).padStart(2,'0'),s:String(Math.floor(s%60)).padStart(2,'0')};
  };
  const pos=()=>{
    if(!buffer)return 0;
    if(!playing)return Math.min(buffer.duration,offset);
    const elapsed=offset+(ctx.currentTime-startedAt)*ratePlay;
    return loop&&buffer.duration>0?elapsed%buffer.duration:Math.min(buffer.duration,elapsed);
  };
  const sync=()=>{
    const p=fmt(pos());
    const d=buffer?.duration||0;
    const ratio=d?Math.min(1,pos()/d):0;
    currentMin.textContent=p.m;
    currentSec.textContent=p.s;
    fill.style.width=(ratio*100)+'%';
    bar.setAttribute('aria-valuenow',String(Math.round(ratio*100)));
    play.textContent=playing?'Ⅱ':'▶';
    play.title=playing?'Pause':pendingStart?'Cancel playback start':'Play';
    if(playing)raf=requestAnimationFrame(sync);
  };
  const stopSource=()=>{
    pendingStart=null;
    if(source){
      source.onended=null;
      try{source.stop()}catch(e){}
      source.disconnect();
      source=null;
    }
    if(gain){gain.disconnect();gain=null}
    playing=false;
    cancelAnimationFrame(raf);
  };
  const start=async()=>{
    if(!buffer||pendingStart)return;
    const request={};
    pendingStart=request;
    playStatus.hidden=true;
    try{
      if(ctx.state!=='running'){
        sync();
        await ctx.resume();
        // STOP, seek, close, or replacing the window can supersede this Play.
        if(pendingStart!==request)return;
        if(ctx.state!=='running')throw Error('Audio context is not running');
      }
      if(offset>=buffer.duration)offset=0;
      source=ctx.createBufferSource();
      source.buffer=buffer;
      // A native full-buffer loop does not wait for the main thread between passes.
      source.loop=loop;
      source.playbackRate.value=ratePlay;
      gain=ctx.createGain();
      gain.gain.value=Number(volume.value);
      source.connect(gain).connect(ctx.destination);
      startedAt=ctx.currentTime;
      source.onended=()=>{
        if(!playing)return;
        offset=buffer.duration;
        stopSource();
        sync();
      };
      source.start(0,offset);
      pendingStart=null;
      playing=true;
      sync();
    }catch{
      if(pendingStart!==request)return;
      stopSource();
      playStatus.textContent='Playback could not start. Press Play to try again.';
      playStatus.hidden=false;
      sync();
    }
  };
  const seek=p=>{
    if(!buffer)return;
    const was=playing;
    stopSource();
    offset=Math.max(0,Math.min(buffer.duration,p));
    sync();
    // Explicitly seeking to the endpoint stops there; a later Play restarts.
    if(was&&offset<buffer.duration)start();
  };
  const barSeek=e=>{
    if(!buffer)return;
    const r=bar.getBoundingClientRect();
    seek((e.clientX-r.left)/r.width*buffer.duration);
  };
  const pausePlayback=()=>{
    offset=pos();
    stopSource();
    sync();
  };
  const togglePlay=()=>{
    if(!buffer)return;
    if(playing||pendingStart)pausePlayback();
    else start();
  };
  const close=()=>{
    stopSource();
    w.remove();
    window.removeEventListener('keydown',onKey);
    window.removeEventListener('resize',keepInView);
    window.removeEventListener('pagehide',pausePlayback);
  };
  const onKey=e=>{
    // A focused control or another window may already have handled this key.
    if(e.defaultPrevented||!document.body.contains(w))return;
    if(e.key==='Escape'){e.preventDefault();close();return}
    if(e.target.matches('input,button'))return;
    if(e.code==='Space'){e.preventDefault();togglePlay();return}
    if(e.key==='ArrowLeft'){e.preventDefault();seek(pos()-5);return}
    if(e.key==='ArrowRight'){e.preventDefault();seek(pos()+5);return}
    if(e.key==='Home'){e.preventDefault();seek(0);return}
    if(e.key==='End'){e.preventDefault();seek(buffer?.duration||0)}
  };

  play.onclick=togglePlay;
  w.querySelector('.preview-stop').onclick=()=>{stopSource();offset=0;sync()};
  w.querySelector('.preview-rewind').onclick=()=>seek(0);
  w.querySelector('.preview-forward').onclick=()=>seek(buffer?.duration||0);
  w.querySelector('.preview-back5').onclick=()=>seek(pos()-5);
  w.querySelector('.preview-forward5').onclick=()=>seek(pos()+5);
  bar.onclick=barSeek;
  bar.onkeydown=e=>{
    if(e.key==='ArrowLeft'){e.preventDefault();seek(pos()-5)}
    if(e.key==='ArrowRight'){e.preventDefault();seek(pos()+5)}
    if(e.key==='Home'){e.preventDefault();seek(0)}
    if(e.key==='End'){e.preventDefault();seek(buffer?.duration||0)}
  };
  w.querySelectorAll('.preview-options-popup [data-rate]').forEach(b=>b.onclick=()=>{
    const p=pos(),was=playing;
    stopSource();
    offset=p;
    ratePlay=Number(b.dataset.rate);
    w.querySelectorAll('[data-rate]').forEach(x=>x.classList.toggle('selected',x===b));
    sync();
    if(was)start();
  });
  volume.oninput=e=>{if(gain)gain.gain.value=Number(e.target.value)};
  w.querySelector('.display-download').onclick=()=>saveBlob(item.result.blob,downloadName);
  w.querySelector('.preview-close').onclick=close;
  const position=(x,y)=>{
    w.style.left=Math.max(0,Math.min(window.innerWidth-w.offsetWidth,x))+'px';
    w.style.top=Math.max(0,Math.min(window.innerHeight-w.offsetHeight,y))+'px';
  };
  const keepInView=()=>{
    if(w.style.transform!=='none')return; // Untouched previews remain centered by CSS.
    position(w.offsetLeft,w.offsetTop);
  };
  window.addEventListener('resize',keepInView);
  w.querySelector('.preview-minimize').onclick=()=>{
    w.classList.toggle('preview-minimized');
    keepInView();
  };
  const optionsPopup=w.querySelector('.preview-options-popup');
  const fileMenu=w.querySelector('.preview-file-menu');
  const save=w.querySelector('#preview-save');
  const setFileOpen=open=>{
    save.hidden=!open;
    fileMenu.setAttribute('aria-expanded',String(open));
    if(open){optionsPopup.hidden=true;save.focus()}
  };
  fileMenu.onclick=()=>setFileOpen(save.hidden);
  save.onclick=()=>{
    setFileOpen(false);
    fileMenu.focus();
    w.querySelector('.display-download').click();
  };
  w.addEventListener('focusout',event=>{
    if(!save.hidden&&event.relatedTarget!==save&&event.relatedTarget!==fileMenu)setFileOpen(false);
  });
  w.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&!save.hidden){
      event.preventDefault();
      setFileOpen(false);
      fileMenu.focus();
    }
  });
  w.querySelector('.preview-options-menu').onclick=()=>{setFileOpen(false);optionsPopup.hidden=!optionsPopup.hidden};

  let drag=false,dx=0,dy=0;
  const title=w.querySelector('.preview-title');
  title.addEventListener('pointerdown',e=>{
    if(e.target.closest('button'))return;
    drag=true;
    const r=w.getBoundingClientRect();
    dx=e.clientX-r.left;dy=e.clientY-r.top;
    w.style.transform='none';
    position(r.left,r.top);
    title.setPointerCapture?.(e.pointerId);
  });
  title.addEventListener('pointermove',e=>{
    if(!drag)return;
    position(e.clientX-dx,e.clientY-dy);
  });
  title.addEventListener('pointerup',()=>drag=false);
  title.addEventListener('pointercancel',()=>drag=false);

  // A focused player handles Escape before other windows' document listeners.
  w.addEventListener('keydown',e=>{if(e.key==='Escape')onKey(e);});
  window.addEventListener('keydown',onKey);
  window.addEventListener('pagehide',pausePlayback);

  Promise.resolve(item.result?.buffer).then(decoded=>{
    if(!decoded)throw Error('Processed audio buffer is unavailable.');
    buffer=decoded;
    sync();
  }).catch(e=>{
    w.querySelector('.preview-display').setAttribute('data-error','Preview error: '+(e?.message||e));
  });
}
