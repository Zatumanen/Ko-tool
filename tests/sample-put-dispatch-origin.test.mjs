import test from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';

// Each fixture owns its passive native MIDI session and journal. Process
// isolation prevents request IDs, listeners, and runtime from leaking cases.
const run=promisify(execFile),fixture=fileURLToPath(new URL('./helpers/sample-put-dispatch-origin-fixture.mjs',import.meta.url));
for(const mode of ['copy','copy-matching','copy-source','upload','rollback','upload-post-put','copy-ownership','upload-ownership','unexpected-fid','unexpected-fid-outside','unexpected-fid-short','invalid-guard'])
  test('native '+mode+' refuses stale observed origin or unsafe cleanup',async()=>{
    await run(process.execPath,[fixture,mode]);
  });
