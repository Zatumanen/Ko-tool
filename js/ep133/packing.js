export function unpackInPlace(packedBytes){
  let written=0;
  for(let header=0;header<packedBytes.length;header+=8){
    const flags=packedBytes[header];
    const count=Math.min(7,packedBytes.length-header-1);
    // Output trails the read position, so the group can be compacted in place.
    for(let offset=0;offset<count;offset++){
      const low=packedBytes[header+1+offset]&0x7f;
      const high=((flags>>>offset)&1)<<7;
      packedBytes[written++]=low|high;
    }
  }
  return packedBytes.subarray(0,written);
}
export function packToBuffer(data,out){
  for(let start=0,header=0;start<data.length;start+=7,header+=8){
    const count=Math.min(7,data.length-start);
    let flags=0;
    for(let offset=0;offset<count;offset++){
      const value=data[start+offset];
      out[header+1+offset]=value&0x7f;
      flags|=(value>>>7)<<offset;
    }
    out[header]=flags;
  }
}
export function packedLength(n){return n? n+Math.ceil(n/7):0}
export function parseNullTerminatedString(buffer,start){
  let end=start;
  while(end<buffer.length&&buffer[end]!==0)end++;
  return new TextDecoder().decode(buffer.subarray(start,end));
}
export function metadataStringToObject(s){
  const out={};
  for(const entry of s.split(';')){const i=entry.indexOf(':');if(i>0)out[entry.slice(0,i)]=entry.slice(i+1);}
  return out;
}
