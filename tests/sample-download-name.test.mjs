import test from 'node:test';
import assert from 'node:assert/strict';
import {sampleDownloadName} from '../js/ep133/ui/sampleReadController.js';

test('My EP WAV export preserves dots in actual device sample names',()=>{
  assert.equal(sampleDownloadName({meta:{name:'biggie .nz intro'}}),'biggie .nz intro.wav');
  assert.equal(sampleDownloadName({file:{name:'Kick v1.2'}}),'Kick v1.2.wav');
});

test('My EP WAV export does not double an existing WAV suffix and sanitizes path separators',()=>{
  assert.equal(sampleDownloadName({meta:{name:'Kit.v2/808.WAV  '}}),'Kit.v2_808.wav');
  assert.equal(sampleDownloadName({}, {name:'Hat.Wav'}),'Hat.wav');
});
