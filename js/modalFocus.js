// Static desktop dialogs share the document with global keyboard shortcuts.
export function installModalFocus(){
  const dialogs=[...document.querySelectorAll(
    '#ep133-backup-dialog,#ep133-project-editor-dialog,#ep133-sequencer-dialog,#ep133-confirm-dialog,#error-dialog'
  )];
  const openers=new Map();
  const controls=box=>[...box.querySelectorAll('button,input,select,textarea,a[href],[tabindex]')]
    .filter(el=>el.tabIndex>=0&&!el.matches(':disabled')&&el.getClientRects().length&&getComputedStyle(el).visibility==='visible');
  const visible=box=>box.id==='error-dialog'?box.style.display==='flex':!box.hidden;
  const current=()=>dialogs.findLast(visible);
  const remember=(box,from)=>{
    if(!openers.has(box))openers.set(box,from);
  };
  // Confirmation and error handlers focus OK synchronously, before mutation delivery.
  document.addEventListener('focusin',event=>{
    const box=current();
    if(box?.contains(event.target))remember(box,event.relatedTarget);
  });
  for(const box of dialogs){
    box.tabIndex=-1;
    new MutationObserver(()=>{
      if(visible(box)){
        remember(box,document.activeElement);
        if(box===current()&&!box.contains(document.activeElement))(controls(box)[0]||box).focus();
      }else{
        const from=openers.get(box);
        openers.delete(box);
        const next=current();
        if(from?.isConnected&&(!next||next.contains(from)))from.focus();
      }
    }).observe(box,{attributes:true,attributeFilter:[box.id==='error-dialog'?'style':'hidden']});
    box.addEventListener('keydown',event=>{
      if(event.key!=='Escape'||box.id==='error-dialog')event.stopPropagation();
      if(event.key==='Escape'&&box.id==='error-dialog')box.querySelector('#error-close').click();
    });
  }
  document.addEventListener('keydown',event=>{
    const box=current();
    if(!box||document.getElementById('waveform-editor')&&box.id!=='error-dialog')return;
    if(event.key!=='Tab'&&box.contains(event.target))return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const items=controls(box);
    const index=items.indexOf(document.activeElement);
    const next=event.shiftKey?(index<=0?items.length-1:index-1):(index+1)%items.length;
    (items[next]||box).focus();
  },true);
}
