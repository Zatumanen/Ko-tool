export function createFeedbackController({
  globalProgress,
  globalProgressLabel,
  globalProgressFill,
  globalProgressText,
  confirmDialog,
  confirmMessage,
  confirmOk,
  confirmCancel
}={}){
  let confirmResolver=null,progressRevision=0;
  const getGlobalProgressRevision=()=>progressRevision;

  const setGlobalProgress=(label,progress)=>{
    progressRevision++;
    if(!globalProgress)return;
    const value=Math.max(0,Math.min(100,Number(progress)||0));
    globalProgress.hidden=false;
    if(globalProgressLabel)globalProgressLabel.textContent=String(label||'WORKING').toUpperCase();
    if(globalProgressFill)globalProgressFill.style.width=value.toFixed(1)+'%';
    if(globalProgressText)globalProgressText.textContent=Math.round(value)+'%';
  };

  const hideGlobalProgress=()=>{
    progressRevision++;
    if(globalProgress)globalProgress.hidden=true;
    if(globalProgressFill)globalProgressFill.style.width='0%';
    if(globalProgressText)globalProgressText.textContent='0%';
  };

  const confirmAction=(message,{confirmLabel='OK',cancelLabel='CANCEL',signal}={})=>new Promise(resolve=>{
    if(signal?.aborted){resolve(false);return;}
    if(!confirmDialog||!confirmMessage||!confirmOk||!confirmCancel){
      resolve(window.confirm(message));
      return;
    }
    if(confirmResolver)confirmResolver(false);
    const finish=value=>{
      signal?.removeEventListener('abort',abort);
      resolve(value);
    };
    const abort=()=>{if(confirmResolver===finish)resolveConfirm(false);};
    confirmResolver=finish;
    signal?.addEventListener('abort',abort,{once:true});
    confirmMessage.textContent=message;
    confirmOk.textContent=String(confirmLabel);
    confirmCancel.textContent=String(cancelLabel);
    confirmDialog.hidden=false;
    confirmOk.focus();
  });

  const resolveConfirm=value=>{
    if(!confirmResolver)return;
    const resolve=confirmResolver;
    confirmResolver=null;
    if(confirmDialog)confirmDialog.hidden=true;
    resolve(!!value);
  };

  confirmOk?.addEventListener('click',()=>resolveConfirm(true));
  confirmCancel?.addEventListener('click',()=>resolveConfirm(false));

  return{setGlobalProgress,hideGlobalProgress,getGlobalProgressRevision,confirmAction,resolveConfirm};
}
