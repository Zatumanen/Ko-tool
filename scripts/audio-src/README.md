# Standalone browser resampler

The only distributed WASM, `js/audio/independent/src.wasm`, is built from
[libsamplerate 0.2.2](https://github.com/libsndfile/libsamplerate/tree/c96f5e3de9c4488f4e6c97f59f5245f22fda22f7)
and this project's `phase-cache.h` and `bridge.c`. It has no WASM imports. The browser requests it
at the first resampling call. WAV containers and AIFF/AIFC decoding use project
JavaScript. The only JavaScript dependency for other audio decoding is the
browser's Web Audio API.

## Rebuild

Obtain the [libsamplerate 0.2.2 archive](https://github.com/libsndfile/libsamplerate/archive/refs/tags/0.2.2.tar.gz)
and the [wasi-sdk 25 x86_64 Linux archive](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-25).
The script verifies both SHA-256 values before extracting or running anything.
Run in the repository with Bash, GNU tar and coreutils on x86_64 Linux.

```sh
bash scripts/audio-src/build.sh /path/to/0.2.2.tar.gz /path/to/wasi-sdk-25.0-x86_64-linux.tar.gz /tmp/ko-src.wasm
cmp /tmp/ko-src.wasm js/audio/independent/src.wasm
```

- libsamplerate sources SHA-256
  `16e881487f184250deb4fcb60432d7556ab12cb58caea71ef23960aec6c0405a`.
- wasi-sdk archive SHA-256
  `52640dde13599bf127a95499e61d6d640256119456d1af8897ab6725bcf3d89c`.
- Clang and LLD 19.1.5, LLVM
  [ab4b5a2](https://github.com/llvm/llvm-project/tree/ab4b5a2db582958af1ee308a790cfdb42bd24720).
  The flags are in `build.sh`, including `-O3`, `-ffp-contract=off`, and
  standalone linking. The two observed output builds matched byte-for-byte.
- Output SHA-256
  `ea61a9e4b376e0811b68423808ceeb0447ab319c8b5454d98bcc2302df2f8679`.

The bridge uses `SRC_SINC_BEST_QUALITY` and blocks of 4096 interleaved samples.
A full last block is followed by the empty end-of-input call and the bridge
drains the resulting tail. Before s16 conversion it scans the complete output
for peak magnitude and scales the whole output down if that peak exceeds 1.

## Distributed code and notices

| Linked component | License and source |
| --- | --- |
| libsamplerate 0.2.2 | BSD-2-Clause. [Upstream COPYING](https://github.com/libsndfile/libsamplerate/blob/c96f5e3de9c4488f4e6c97f59f5245f22fda22f7/COPYING) |
| wasi-libc `574b88da481569b65a237cb80daf9a2d5aeaf82d` | Multi-licensed Apache-2.0 with LLVM exception, Apache-2.0, and MIT. Its linked musl, cloudlibc, and dlmalloc portions carry the upstream MIT, BSD-2-Clause, and CC0 notices respectively. [Upstream license inventory](https://github.com/WebAssembly/wasi-libc/blob/574b88da481569b65a237cb80daf9a2d5aeaf82d/LICENSE) |

The link map lists only libsamplerate, the local bridge, and objects from
wasi-libc `libc.a`. No compiler-rt or SDK tooling was linked or shipped.
The notices under `js/audio/independent/notices/` travel with Pages-dist.
The JavaScript writer, container readers and adapter are project code. The
old loader, the five old WASM files, and the private fixtures and captures are
absent from the new bundle. This inventory applies to the replacement and
does not clear redistribution rights for historical artifacts or deployments.

## Exact coefficient reuse

The build inserts two guarded calls into the hash-pinned mono and stereo
kernels in staging. For at least 65536 frames the synchronous single-stream
bridge can reuse double weights for an identical integer phase and step.
The two sums retain upstream tap order and precision. No fast math or SIMD
requirement. Per instance the index occupies 32 KiB. Up to 4 MiB of scratch
is freed at the end of each stream, including errors. A miss with no space,
missing history, allocation failure or unsupported phase falls back to the
original calculation. Compare raw Float32 and s16 against #311 using
`node --test tests/converter-exact-src.test.mjs`.
