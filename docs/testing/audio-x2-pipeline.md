# SpeedUppercut x2 audio pipeline (ZAT-12)

Status: canonical processing contract, synthetic golden fixture suite v1.

## Scope and entry points

The desktop SpeedUppercut converter uses **one** authoritative path for a
selected file or a directory batch:

- `js/app.js` calls `processAudioInputs(files, options, hooks)`;
- `processAudioInputs` iterates in source order and calls **the same**
  `processAudio` once per file;
- the results are previewed/exported as EP-ready, s16 PCM WAV;
- `processAudio` can also be called directly (including by the tests).

Do not add a second DSP implementation inside the folder UI, ZIP writer, or
single-file UI. ZIP only packages the already-processed WAV blobs.

**My EP's direct upload is a separate device-transport path.** With REPITCH OFF,
it fast-paths compatible PCM WAV or resamples to the device rate without x2.
With REPITCH ON, unprepared audio delegates x2 to the same `processAudio`;
WAV with verified K.O. Tool RIFF KORP provenance bypasses repeat processing.
Old TE `sound.pitch=-12` is ambiguous and needs a single explicit batch choice.
A **raw, unprepared** WAV with authored `sound.pitch` other than zero is rejected before x2 because the required fixed `-12` compensation would otherwise silently overwrite the user's prior pitch. Use REPITCH OFF for that source unless a future verified mapping is explicitly approved. Provenance-verified or explicitly accepted legacy `-12` files keep their separate bypass behavior.
Corrupt provenance or metadata must be rejected before FILE PUT.
Direct imports and REPITCH share RIFF/WAVE chunk and PCM frame validation,
including every INFO subentry rather than only the first TNGE position.
REPITCH admission retains its strict padding checks; the direct metadata
reader retains its existing legacy terminator tolerance.
For raw REPITCH, eligible standard WAV root note and BPM supplement missing
TNGE fields; explicit valid TNGE values retain precedence. Declared standard
SMPL loops are refused before batch conversion because their ×2 remapping
is not established. Use REPITCH OFF for the existing direct-import rate
and metadata rules; device playmode and write-authorization gates still apply.
Already prepared, provenance-verified WAVs and explicitly approved legacy
−12 bypasses retain their existing direct path.

SpeedUpperCut also refuses a verified, already prepared KORP-marked output
before decoding or applying ×2 again. An unmarked WAV with a legacy −12 tag
is ambiguous, not proof of prior processing; standalone SpeedUpperCut refuses
automatic conversion of that input as well. Choose the original unprocessed
audio or use My EP's separate explicit legacy confirmation where appropriate.
The existing input is untouched. Each refusal is reported per file without
discarding other successful results.
Malformed input is rejected before decoder fallback, x2 processing or FILE PUT.
Both products delegate actual resampling and WAV encoding to the shared
`js/audio/audioEngine.js` reference ABI.

Audio imports check a 256 MiB limit per file before reading. Inputs without
a validated WAV PCM layout are limited to 64 MiB before calling Web Audio.
The 256 MiB Float32
budget matches the resampler's transfer ceiling and applies before known
allocations, including WAV buffers, declared FLAC output and channel
expansion. Browser output is checked again before processing. Web Audio
allocates internally for compressed streams whose decoded size is unknown.
These limits apply to individual inputs, and the folder pipeline continues
to handle files sequentially with its existing per-file failure policy.
My EP retains the 40-second limit and validates imported technical fields,
whole PCM frames and the local PCM checksum before FILE PUT. The checksum
is for the prepared PCM and does not substitute for device readback.

## My EP sample metadata contract

The WAV metadata helper uses the existing FILE/TNGE behavior and a recorded
EP-133 metadata reply as evidence. The recorded fields include numeric
channels, sample rate, pitch, pan and amplitude, string format and playmode,
and the two `-1` loop sentinels. The capture exposes those field values and
does not establish the types or bounds of fields it does not show.
[Recorded FILE trace](../../tests/fixtures/ep-series/file-traces/v1/real/ep133-official-metadata-001.json)

- Root note is an integer from 1 to 127. TNGE BPM, pitch, pan, amplitude and
  envelope values retain their existing bounds. Finite decimals, including
  decimal strings, are supported. JSON preserves those strings. Blank
  strings, booleans, arrays and nonfinite numbers cannot stand in for
  numeric fields.
- Loop markers form an ordered pair of nonnegative integer positions within
  the signed 32-bit sample offset range. A missing, reversed or collapsed
  pair is omitted. The `-1` loop values mean absence. Sample trim offsets
  still allow `-1`. Region arrays retain their contents.
- On direct compatible WAV import, explicit valid TNGE values take
  precedence; valid standard sampler root, BPM and a complete bounded loop
  pair supplement missing fields. A TNGE `-1` loop sentinel still means
  absence and is not replaced by standard loop coordinates. This applies to
  ordinary direct import and to trusted or explicitly approved REPITCH
  bypass; PCM bytes remain unchanged. When WAV sampler chunks are read on
  the conversion path, a complete
  valid `smpl` pair scaled to the target rate, root note and eligible
  `acid` BPM override their embedded fields. Invalid overrides leave
  valid embedded metadata in place.
- Import retains ordinary unknown own TNGE keys for consumers. Prototype
  control names are discarded. Device-write authorization and the writable
  field list are separate. Download keeps its existing TNGE allowlist
  and emits numeric `smpl` and `acid` fields. ACID can still represent a
  positive Float32 tempo outside the TNGE window.

The validators were written from the repository contracts, fixture evidence
and regression cases. No U02 implementation was imported.


### Reference WAV descriptor provenance (ZAT-70)

31 December 2026: replace only the converter-facing descriptor adapter in
`js/audio/audioEngine.js` with the separately authored
`js/audio/referenceWavMetadata.js` implementation. The author worked in a
fresh task with the functional input/output requirements, including field
names/types, PCM16 descriptor dimensions, tag serialization order and
synthetic project-contract examples, but without the previous adapter body,
U02/P01 source, or their implementation history. The integration reviewer
used black-box calls to the existing public project API and unchanged writer;
the independent helper and its own test file are imported unmodified.

- Authored V2 patch SHA-256:
  `18b86dd1fa6497a1f20ef9732fefbfb5ef0a1652c60e9425a226b074cac678c7`.
- Authored helper SHA-256:
  `55008ba3b1eae1e9682b4039e2843c0d1305a0487676c9a1bc102d3d7f79a424`.
  Authored tests SHA-256:
  `8c7c1d66260143bbcfacf75b6fb018597e47787cd890200ae481b8a23b987c64`.
- The independent comparison at main `73ad05046fc19011adac0988ec39425ca138a986`
  found 96/96 valid descriptor cases deep-equal with identical public key
  order and serialized tags, and 90/90 synthetic WAVs byte-identical using
  the actual encoder's injected descriptor/PCM and the unchanged real writer.
  `tests/reference-wav-metadata-integration.test.mjs` verifies the public
  export and injected output after integration. The existing golden PCM,
  WAV metadata and direct My EP fixtures remain authoritative.
- The standalone descriptor now refuses non-callable channel access and
  missing, nonpositive, nonintegral or nonfinite frame counts instead of
  constructing metadata for an invalid buffer. The previous standalone API
  accepted some malformed shapes; the actual encoder rejected the tested
  malformed channel access/frame counts before reaching the writer.
  Valid numeric strings, positive finite fractional rates and musical tags
  retain prior compatibility. Unsupported Boolean, object and BigInt dimension
  coercions are now refused, even where an undocumented old-shaped argument
  could previously reach the writer. Real AudioBuffer dimensions are numeric.
  This is not a claim of equivalence for all undocumented invalid arguments.

No change to the encoder invocation, PCM quantization, DSP/resampling,
quality, module provider, My EP direct download descriptor, or independent
WASM bytes/notices is intended. This records a scoped provenance replacement
and synthetic software compatibility evidence, not a clean-room attestation,
license/legal conclusion, physical proof or distribution clearance.
`distributionRights` remains BLOCKED; historical materials and published Pages
are unchanged.

### My EP sample rate selection

The ZAT-70 provenance review records the literal `samplerate.range` and
`samplerate.native` keys within each format descriptor. The independent
selector uses that description and the existing golden cases, and fake EP
advertises those same keys. The recorded FILE fixture above confirms the
sample's `samplerate` field. It does not contain a format descriptor.
[ZAT-70 decision](https://linear.app/clouded/issue/ZAT-70#comment-a7ca7b3f-e73c-4159-9329-76257677fd38)

Further public evidence: the registered EP-133 OS 2.0.5 capture
[sniffer-readmeta.jsonl, lines 15–19](https://github.com/icherniukh/ep133-krate/blob/6f2a85b844387418a98f948cbd61431365c344ae/captures/sniffer-readmeta.jsonl#L15-L19)
contains three complete `/sounds` metadata replies advertising PCM `format:["s16"]`,
channels `[1,2]`, `samplerate.range:[1,65535]`, and `samplerate.native:46875`
(capacity 62,853,120 bytes). Independent [kokoko OS 2.5.1 hardware report](https://github.com/lexfrei/kokoko/blob/4967ffbeaab19268f7c63797fb09b70b66127d52/docs/protocol.md#L256-L267)
reports the same rate bounds on a 127,801,344-byte device. It is not a trace of
this application's physical upload. Only the format facts, not source code,
raw captured PCM or other device metadata, are used by the synthetic tests.

- Use the first matching PCM entry that explicitly advertises `s16` as a
  string or in a nonempty string array and the requested channel count.
  A valid range keeps the source rate up to the upper endpoint. Rates below
  the lower endpoint fail before conversion. A native rate alone is a ceiling.
- The advertised range bounds are positive whole Hz within the supported
  descriptor domain (1–768,000 Hz). Source and selected output retain the
  separate application/FILE limits (3,000–768,000 Hz); a range with no valid
  output fails. Malformed applicable format, channels or rate fields fail
  closed. If no relevant advertised format/rate is provided, retain the
  existing 46,875 Hz fallback.
- Synthetic regressions cover direct WAV byte preservation at HI/MID/LO and
  the actual advertised array-form descriptor with a 46 kHz WAV, and no FILE
  PUT for an invalid advertised rate with My EP REPITCH enabled or disabled.
  This corrects reproduced unintended resampling in Fake EP and rejection of
  valid scalar-format range bounds; the historical physical import cause and
  physical compatibility remain HIL PENDING. In the synthetic array-format
  46 kHz case the old code selected the 46,875 Hz fallback, while the corrected
  direct path retains 46 kHz and every PCM byte. The owner’s reported physical
  preparation delay and any audible quality loss remain unproven.

## Ordered canonical stages

`EP_AUDIO_PIPELINE_STAGES` in `js/audio/processor.js` is the authoritative
stage list, in this order:

1. **Decode** — built-in PCM WAV decoder for RIFF/WAVE 8/16/24/32-bit integer
   and 32-bit float; Web Audio `decodeAudioData` for other supported inputs.
2. **Optional silence trim** — -60 dB threshold, 100 ms minimum quiet edge.
3. **Channel layout** — mono averages available source channels; stereo
   duplicates mono or uses source L/R.
4. **Speed ×2 and resample** — call the shared standalone
   `resampleAudioData`, with effective source rate `sourceRate * 2` and
   preset target rate `46875` (HI), `32000` (MID), or `26250` (LO).
5. **Peak normalization** — normalize to 1 only for non-silent peak below 1.
6. **s16 quantization** — saturate to [-1, 1] then round negative samples
   against 32768 and nonnegative samples against 32767.
7. **Reference WAV encoding** — s16 PCM little endian with TE metadata;
   `sound.pitch=-12`, `time.mode=off` and chosen playmode.

The reference resampler's own PCM/s16 round-trip is intentional and happens
inside step 4, **before** step 5. Reordering those steps changes sample bytes.

The x2 factor and -12 semitone compensation are fixed. UI does not accept an
arbitrary per-file speed override. Stage cancellation is checked between work
and in long-running CPU loops.

## Decoding, WASM, and equivalence rules

- **Production resampling:** the standalone browser build of libsamplerate
  0.2.2 is required. See [the build and license inventory](../../scripts/audio-src/README.md). `getReferenceAudioModule` fails on a missing/incompatible
  module. There is **no silent linear/interpolation substitute** in production.
  Source/binary/ABI integrity is separately pinned in
  `tests/resampler-zip.test.mjs`.
- **Browser decode fallback:** for codecs outside the built-in WAV decoder,
  browsers supply decoded PCM through `AudioContext.decodeAudioData`. Byte
  equivalence is required **only when the decoded PCM, sample rate, and channel
  layout are identical**. Lossy codecs and browser decoder variations may
  differ in PCM values, leading to different normalized/quantized WAV bytes;
  the test suite does **not** claim a cross-browser bit-exact MP3/AAC decode.
- **Deterministic test adapter:** `tests/helpers/reference-audio-module.mjs`
  implements a lightweight deterministic s16 test double for the reference
  module. It is deliberately **not** an accurate replacement for production
  libsamplerate and never becomes a runtime fallback.
- **Golden corpus:** `tests/fixtures/audio/x2-pipeline-v1.json` pins six
  small synthetic input vectors (WAV u8, s16, s24, s32 and float32; HI/MID/LO;
  mono/stereo) and their **literal expected PCM bytes**, frame counts, sample
  rates and playmodes. `tests/audio-pipeline-golden.test.mjs` generates those
  WAV inputs independently and checks the deterministic adapter's output
  byte-for-byte, including output WAV headers and TE metadata. It also compares
  single-file against batch results, checks order, and verifies a decoded-PCM
  equivalent browser path.
- **Not hardware evidence:** these are *synthetic* audio golden vectors,
  not recordings of an EP device or captured WASM output. Do not treat fake
  reference output as proof of actual libsamplerate/firmware bit identity.

## Updating the pipeline

1. Run `npm test`, `npm run build:pages`, and `npm run test:e2e`.
2. If a fixture changes, do not silently regenerate the expected bytes.
   Explain which DSP contract changed, why, and how it affects existing
   exported samples. Review both PCM and metadata separately.
3. For reference WASM changes, verify the pinned binary/ABI tests and add an
   explicit independent WASM output baseline before declaring byte equivalence.
4. For additional codecs, add a representative decoder fixture or browser test;
   distinguish PCM decode drift from resampling/quantization drift.
5. Avoid changing My EP direct-upload behavior as a side effect of x2 changes.

## Golden-test coverage limits

The suite detects output drift for the pinned *deterministic adapter* vectors,
including channel mixing and normalization. It does not currently prove
bitwise output identity of the real TE WASM reference implementation across
machines or across alternative browser decoders.

## Phase 2 browser comparison

The private Phase 1 corpus stays outside the repository and Pages-dist.
On Chromium 156.0.8078.79, all 56 scenarios produced the required outcomes.
When comparable, PCM bytes and frame counts matched, as did validated RIFF
chunks and metadata. The intentional difference is that a slow-path WAV of
40.1 seconds is rejected before conversion. The real WASM smoke test includes
a fresh synthetic vector independent of the private corpus and the fake
adapter.

The checked import paths include RIFF/WAV, AIFF and AIFC, MP3, raw AAC where
decoded, AAC in M4A, Ogg Vorbis and Opus, and FLAC. AIFC PCM, float, raw
unsigned 8-bit, μ-law, A-law and mono/stereo IMA4 were compared separately.
Codec support still depends on the actual container, bitstream and browser.
Playback on physical EP and other browser/host combinations require their
own evidence. A maintainer with the private captures can run
`node scripts/audio-src/compare-captures.mjs <reference.json> <candidate.json>`.

### Local performance evidence

Both engines ran on the same Linux host and Chromium version with separate
browser processes and the same inputs. Measurements include decoding, x2 and
WAV/KORP export. Renderer RSS was sampled from Linux and JS heap plus backing
storage from Chromium. Time uses the median and nearest-rank p95.

| Workload | Old p50 / p95 | New p50 / p95 | Peak renderer RSS, old → new | Peak JS memory, old → new |
| --- | ---: | ---: | ---: | ---: |
| 5 cold runs, 1 s stereo | 336 / 377 ms | 207 / 226 ms | 99 → 90 MiB | 19 → 13 MiB |
| 10 warm runs, 1 s stereo | 87 / 96 ms | 81 / 88 ms | 119 → 101 MiB | 36 → 27 MiB |
| 10 sequential warm runs, 40 s stereo | 3112 / 3200 ms | 3086 / 3326 ms | 213 → 197 MiB | 126 → 77 MiB |

The highest new/old ratios were 0.99 for p50 and 1.04 for p95. After GC, tracked
JS heap plus backing storage stabilized at 1.02 MiB for the new engine during
the long batch. The browser regression also checks ten cancellations with zero
exports, a failed WASM fetch and a successful retry.

### Pre-merge review

The Phase 2 comparison applies to the private 56-case corpus and the tested
head [cd5e0054](https://github.com/Zatumanen/Ko-tool/actions/runs/47433806575).
Follow-up probes confirmed identical import PCM for aligned SSND, 12/20-bit
AIFF, ID3-prefixed FLAC and leading-free-box M4A. Tagged MP3, FLAC, M4A
and Ogg and AIFF MARK/INST had empty effective My EP metadata with both
engines. The original names and protocol behavior remain independent of
these container checks.

**Owner decision, 2026-12-05.** The 0 LSB criterion remains in force. The
owner accepted one exception for the measured My EP direct-import MP3 with
a preamble on Chromium 156.0.8078.79, using the implementation tested at
[`d2ddfc6`](https://github.com/Zatumanen/Ko-tool/actions/runs/47534628992).

- Both engines received bit-identical decoded mono PCM at 44.1 kHz and
  produced 5,015 bit-identical Float32 samples after SRC to 32 kHz. Frame
  counts matched and the effective My EP metadata was empty for both.
- The only s16 differences were at zero-based frame indices 0, 2, 3, 4,
  5, 8, 9 and 11. The reference returned `0` and the candidate returned
  `-1` at each, with a maximum absolute difference of 1 LSB. The shared
  Float32 values at those indices were between `-2.21e-10` and
  `-3.04e-11`.
- The exception covers those eight near-zero quantization results. The
  other samples in this probe and all 56 original scenarios retain their
  earlier criteria. Any new PCM difference requires its own evidence and
  decision. The DSP and the comparator remain unchanged.

The registry checkpoint records verified merged main #218. The feature
rows retain their historical test SHA and CI when that is the recorded
evidence. Draft CI is separate from the merged and published checkpoints.
