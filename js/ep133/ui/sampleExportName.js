// On-device sample labels are names, not source file paths or arbitrary extensions.
export function sampleExportBaseName(value,{transportFilename=false}={}){
  return String(value||'sample').trim()
    .replace(transportFilename?/\.(?:wav|raw)$/i:/\.wav$/i,'')
    .replace(/[\\/:*?"<>|]/g,'_')
    .trim()||'sample';
}
