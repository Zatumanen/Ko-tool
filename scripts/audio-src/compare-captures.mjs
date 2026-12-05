import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const [phase1,candidate]=process.argv.slice(2);
if(!phase1||!candidate)throw new Error('Usage: node compare-captures.mjs <private-reference.json> <candidate.json>');
const [reference,actual]=await Promise.all([phase1,candidate].map(async path=>JSON.parse(await readFile(path,'utf8'))));
assert.equal(reference.cases.length,56);
assert.deepEqual(actual.cases.map(row=>row.id),reference.cases.map(row=>row.id));
assert.deepEqual(actual.wasmRequests,[['/js/audio/independent/src.wasm',200]]);

const diagnostics=new Set([
  'ms','resampleMs','pipelineMs','decodeMs','wasmHeapBytes','wasmCalls','src','cCalls',
  // getAudioMeta's raw internal object was removed. Compare the application
  // outputs (prepared metadata, WAV chunks, PCM, and export flags) instead.
  'audioMeta'
]);
const output=row=>Object.fromEntries(Object.entries(row).filter(([key])=>!diagnostics.has(key)));
for(const [index,expected] of reference.cases.entries()){
  const result=actual.cases[index];
  if(expected.id==='slow-wav-40-point-1-seconds'){
    assert.equal(expected.actualInputDuration,40.1);
    assert.deepEqual(result.wasmCalls,[]);
    assert.match(result.error,/40 seconds/);
  }else{
    assert.deepEqual(output(result),output(expected),expected.id);
  }
}
console.log('56/56 private capture cases matched their required outcomes, including rejection of 40.1-second WAV.');
