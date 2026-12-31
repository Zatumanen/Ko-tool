// Reflected CRC-32 (used by ZIP). Precompute the eight steps for one byte.
const CRC32_TABLE=Uint32Array.from({length:256},(_,byte)=>{
  let c=byte;
  for(let bit=0;bit<8;bit++)c=(c>>>1)^((c&1)?0xedb88320:0);
  return c;
});
export function crc32(bytes){
  let c=0xffffffff;
  for(let i=0;i<bytes.length;i++){
    const mixed=c^bytes[i];
    c=(mixed>>>8)^CRC32_TABLE[mixed&0xff];
  }
  return(c^0xffffffff)>>>0;
}
function u16(v){const a=new Uint8Array(2);new DataView(a.buffer).setUint16(0,v,true);return a;}function u32(v){const a=new Uint8Array(4);new DataView(a.buffer).setUint32(0,v>>>0,true);return a;}function cat(parts){let n=parts.reduce((s,p)=>s+p.length,0),o=new Uint8Array(n),i=0;for(const p of parts){o.set(p,i);i+=p.length;}return o;}
function text(s){return new TextEncoder().encode(s);}
/**
 * Deflate is optional. Legacy SpeedUpperCut archives remain byte-for-byte
 * stored ZIPs; only explicit official .pak export requests DEFLATE (method 8).
 */
export async function createZip(files,{compression='store',shouldCancel,strictPaths=false}={}){
  if(!['store','deflate'].includes(compression))throw new Error('Unsupported ZIP compression.');
  if(files.length>65535)throw new Error('ZIP64 entry counts are unsupported.');
  if(compression==='deflate'){
    try{new CompressionStream('deflate-raw');}
    catch{throw new Error('This browser does not support ZIP/Deflate export.');}
  }
  const checkCancel=()=>{if(shouldCancel?.())throw new DOMException('ZIP creation cancelled','AbortError');};
  // Converter names come from real local filenames. A backslash can be a
  // literal character on macOS, not a directory separator. Do not silently
  // reinterpret it (or another ambiguous component) when creating an archive.
  if(strictPaths){
    const paths=new Map();
    const unsafe=(path,reason='')=>new Error('Cannot create archive: unsafe ZIP path '+path+reason+'. Rename the source file or folder to export the ZIP. Individual WAVs remain available.');
    for(const {path} of files){
      checkCancel();
      if(typeof path!=='string')throw unsafe(JSON.stringify(path));
      // ZIP stores the encoded filename length in an unsigned 16-bit field.
      // Do not display a potentially enormous invalid filename in the dialog.
      if(text(path).length>65535)throw unsafe('(filename exceeds 65535 UTF-8 bytes)');
      const parts=path.split('/');
      if(/[\\:\x00-\x1f\x7f]/.test(path)||parts.some(part=>!part||/[ .]$/.test(part)))
        throw unsafe(JSON.stringify(path));
      // Test each component, not just complete names. A converted WAV must not
      // occupy an implied directory, or merge distinct directory spellings on
      // a case/normalization-insensitive filesystem. Preserve original names.
      let directory=paths;
      for(let index=0;index<parts.length;index++){
        const part=parts[index],file=index===parts.length-1;
        const key=part.normalize('NFC').toLocaleLowerCase('en-US').normalize('NFC');
        let entry=directory.get(key);
        if(entry&&(file||!entry.children||entry.part!==part))
          throw unsafe(JSON.stringify(path),' (file or folder name collision)');
        if(!entry){
          entry={part,children:file?null:new Map()};
          directory.set(key,entry);
        }
        directory=entry.children;
      }
    }
  }
  const locals=[],central=[];
  let offset=0;
  for(const file of files){
    checkCancel();
    const name=text(file.path.replace(/\\/g,'/'));
    const data=new Uint8Array(await file.blob.arrayBuffer());
    checkCancel();
    const crc=crc32(data);
    let encoded=data;
    if(compression==='deflate'){
      const stream=new Blob([data]).stream().pipeThrough(new CompressionStream('deflate-raw'));
      encoded=new Uint8Array(await new Response(stream).arrayBuffer());
    }
    const method=compression==='deflate'?8:0;
    const flags=0x800; // UTF-8; known sizes and CRC, no descriptor
    const local=cat([u32(0x04034b50),u16(20),u16(flags),u16(method),u16(0),u16(0),
      u32(crc),u32(encoded.length),u32(data.length),u16(name.length),u16(0),name,encoded]);
    locals.push(local);
    const cd=cat([u32(0x02014b50),u16(20),u16(20),u16(flags),u16(method),u16(0),u16(0),
      u32(crc),u32(encoded.length),u32(data.length),u16(name.length),u16(0),
      u16(0),u16(0),u16(0),u32(0),u32(offset),name]);
    central.push(cd);offset+=local.length;
    if(offset>0xffffffff)throw new Error('ZIP64 file size is unsupported.');
  }
  checkCancel();
  const centralBytes=cat(central);
  const end=cat([u32(0x06054b50),u16(0),u16(0),u16(central.length),u16(central.length),
    u32(centralBytes.length),u32(offset),u16(0)]);
  return new Blob([...locals,centralBytes,end],{type:'application/zip'});
}
