import { readAiff } from './containers.js';
import { resampleS16 } from './src.js?v=20261204-1';
import { writeWav } from './wav.js';

export const independentAudioEngine = {
  resampleAudioData(input, sourceRate, targetRate, inputFormat, outputFormat, bits, channels) {
    if (outputFormat !== 'pcm' || bits !== 16) throw new Error('Expected s16 PCM output.');
    if (inputFormat === 'pcm') return resampleS16(new Float32Array(input), channels, sourceRate, targetRate);
    if (inputFormat === 'aiff') {
      const decoded = readAiff(new Uint8Array(input), { decode: true });
      if (decoded && decoded.channels === channels && decoded.rate === sourceRate)
        return resampleS16(decoded.output, channels, sourceRate, targetRate);
    }
    throw new Error('Unsupported resampler input.');
  },
  createWav(_name, meta, pcm) { return writeWav(meta, pcm); }
};
