#!/usr/bin/env bash
set -euo pipefail
# Usage: build.sh libsamplerate-0.2.2.tar.gz wasi-sdk-25.0-x86_64-linux.tar.gz [output.wasm]
root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
source_archive=$(realpath -- "$1")
sdk_archive=$(realpath -- "$2")
output=$(realpath -m -- "${3:-"$root/js/audio/independent/src.wasm"}")
printf '%s  %s\n' 16e881487f184250deb4fcb60432d7556ab12cb58caea71ef23960aec6c0405a "$source_archive" 52640dde13599bf127a95499e61d6d640256119456d1af8897ab6725bcf3d89c "$sdk_archive" | sha256sum -c --status
staging=$(mktemp -d)
trap 'rm -rf -- "$staging"' EXIT
tar -xf "$source_archive" -C "$staging"
tar -xf "$sdk_archive" -C "$staging"
cd "$staging/libsamplerate-0.2.2"
# Only patch the verified upstream archive in staging. Keep stock kernels as fallback.
grep -q '^calc_output_single ' <(sed -n '371p' src/src_sinc.c)
grep -q '^calc_output_stereo ' <(sed -n '524p' src/src_sinc.c)
sed -i '370i#include "phase-cache.h"
376i\    double sums[2]; if (cached_output(filter, increment, start_filter_index, 1, sums)) return sums[0];
529i\    double sums[2]; if (cached_output(filter, increment, start_filter_index, 2, sums)) { output[0] = (float)(scale * sums[0]); output[1] = (float)(scale * sums[1]); return; }
' src/src_sinc.c
"$staging/wasi-sdk-25.0-x86_64-linux/bin/clang" -O3 -ffp-contract=off -DNDEBUG -DHAVE_STDBOOL_H \
  -DENABLE_SINC_BEST_CONVERTER '-DPACKAGE="libsamplerate"' '-DVERSION="0.2.2"' -Iinclude -I"$root/scripts/audio-src" \
  -nostartfiles -Wl,--no-entry,--export=malloc,--export=free,--export=resample,--export=quantize,--strip-all \
  src/samplerate.c src/src_sinc.c src/src_linear.c src/src_zoh.c "$root/scripts/audio-src/bridge.c" -o "$output"
sha256sum "$output"
