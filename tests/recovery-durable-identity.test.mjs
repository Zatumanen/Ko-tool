import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
const run=promisify(execFile),script=fileURLToPath(new URL('./helpers/recovery-durable-identity-runner.mjs',import.meta.url));
for(const mode of ['collision','missing','ambiguous','distinct','strong','missing-proof','ambiguous-proof','unavailable-proof','strong-foreign-collision','strong-firmware-drift','legacy-resolved','digest-epoch','digest-owner','native-owner-queue','malformed-utf8-a','malformed-utf8-b','unicode-strong'])test('fresh runtime durable identity: '+mode,async()=>{
  await run(process.execPath,[script,mode],{timeout:15000});
  assert.ok(true);
});
