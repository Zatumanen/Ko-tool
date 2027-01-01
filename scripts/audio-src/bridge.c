void begin_bank(int);void end_bank(void);
#include <math.h>
#include <stdint.h>
#include <string.h>
#include <samplerate.h>

// The reference calls SRC with 4096 interleaved float samples per block.
int resample(const float *input, int frames, int channels, double ratio,
             float *output, int capacity) {
    if (frames < 1 || (channels != 1 && channels != 2) ||
        !src_is_valid_ratio(ratio) || capacity < 1) return -1;
    const int block_frames = 4096 / channels;
    float block[4096];
    int error = 0, consumed = 0, generated = 0;
    SRC_STATE *state = src_new(SRC_SINC_BEST_QUALITY, channels, &error);
    if (!state) return -2;
    begin_bank(frames);

    int remaining;
    do {
        remaining = frames - consumed;
        if (remaining > block_frames) remaining = block_frames;
        const int end_of_input = remaining < block_frames;
        do {
            SRC_DATA data = {
                .data_in = input + consumed * channels, .data_out = block,
                .input_frames = remaining, .output_frames = block_frames,
                .end_of_input = end_of_input, .src_ratio = ratio
            };
            error = src_process(state, &data);
            if (error || data.output_frames_gen > capacity - generated) goto failed;
            memcpy(output + generated * channels, block,
                   data.output_frames_gen * channels * sizeof(float));
            consumed += data.input_frames_used;
            generated += data.output_frames_gen;
            remaining -= data.input_frames_used;
            if (remaining && !data.input_frames_used && !data.output_frames_gen) goto failed;
            if (end_of_input && !remaining && !data.output_frames_gen) goto complete;
        } while (remaining || end_of_input);
    } while (1);

complete:
    end_bank();
    src_delete(state);
    return generated;
failed:
    end_bank();
    src_delete(state);
    return -3;
}

void quantize(const float *output, int16_t *pcm, int samples) {
    float peak = 1.0f;
    for (int i = 0; i < samples; i++) peak = fmaxf(peak, fabsf(output[i]));
    const float scale = (float)(1.0 / peak);
    for (int i = 0; i < samples; i++) {
        const float x = output[i] * scale;
        pcm[i] = x >= 1.0f ? 32767 : x <= -1.0f ? -32768 : (int16_t)floorf(x * 32768.0f);
    }
}
