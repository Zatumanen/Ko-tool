// WAV encoder descriptor for already-processed PCM. No sample data is needed here.
export function buildReferenceAudioMeta(audioBuffer, metadata) {
  function numeric(value) {
    return typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
  }

  if (typeof audioBuffer?.getChannelData !== 'function') {
    throw new TypeError('Expected PCM channel access');
  }

  const channels = numeric(audioBuffer.numberOfChannels);
  const rate = numeric(audioBuffer.sampleRate);
  const frames = numeric(audioBuffer.length);

  if (channels !== 1 && channels !== 2) throw new RangeError('Expected mono or stereo PCM');
  if (!Number.isFinite(rate) || rate <= 0) throw new RangeError('Expected a positive PCM sample rate');
  if (!Number.isInteger(frames) || frames < 1) throw new RangeError('Expected a positive PCM frame count');

  const tags = { ...metadata };
  return {
    channels,
    sample_rate: rate,
    format: 's16',
    length: frames / rate,
    bit_rate: 16 * channels * rate,
    container: '',
    extra: {
      midi_root_note: tags['sound.rootnote'],
      loop_start: tags['sound.loopstart'],
      loop_end: tags['sound.loopend'],
      bpm: tags['sound.bpm'],
      json: JSON.stringify(tags),
    },
  };
}
