// On-device sample labels are names, not source file paths or arbitrary extensions.
export function sampleExportBaseName(value){
  return String(value||'sample').trim()
    .replace(/\.wav$/i,'')
    .replace(/[\\/:*?"<>|]/g,'_')
    .trim()||'sample';
}
