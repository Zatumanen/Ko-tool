import test from 'node:test';
import{execFile}from'node:child_process';
import{promisify}from'node:util';
import{fileURLToPath}from'node:url';
const run=promisify(execFile),fixture=fileURLToPath(new URL('./helpers/sample-put-continuation-fixture.mjs',import.meta.url));
for(const mode of ['copy-data-gap','upload-data-gap','copy-eof-gap','upload-eof-gap','copy-finalize-change','copy-positive','upload-positive','copy-duplicate-add','upload-duplicate-add','raw-stream'])
  test('native '+mode+' observes exact stream and completion authority',async()=>{await run(process.execPath,[fixture,mode]);});
