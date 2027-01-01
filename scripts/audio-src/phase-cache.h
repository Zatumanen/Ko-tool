// Fixed-ratio, single-stream WASM bridge only. Memoize the exact two wings
// together. Keys are the original fixed-point integers, never rounded phases.
enum { BINS = 2048, DOUBLES = 512 * 1024 };
typedef struct { int phase, offset, left, right; } Entry;
static struct { int step, used; Entry bins[BINS]; double *values; } bank;

void begin_bank(int frames) {
    if (frames < 65536) return;
    bank.values = malloc(DOUBLES * sizeof(double));
    bank.step = 0;
    bank.used = 0;
    memset(bank.bins, 0, sizeof bank.bins);
}
void end_bank(void) {
    free(bank.values);
    bank.values = NULL;
}

static inline Entry *lookup(SINC_FILTER *f, int step, int phase) {
    if (!bank.values || phase < 0 || phase >= step) return NULL;
    if (!bank.step) bank.step = step;
    if (step != bank.step) return NULL;
    unsigned slot = ((unsigned)phase * 2654435761u) >> 21;
    for (int probe = 0; probe < 8; probe++) {
        Entry *e = &bank.bins[(slot + probe) % BINS];
        if (e->left) {
            if (e->phase == phase) return e;
            continue;
        }
        int last = int_to_fp(f->coeff_half_len);
        int nl = (last-phase)/step+1;
        int nr = (last-(step-phase))/step+1;
        if (nl+nr > DOUBLES-bank.used) return NULL;
        *e = (Entry){phase,bank.used,nl,nr};
        for (int wing=0; wing<2; wing++) {
            int count = wing ? nr : nl;
            int k = (wing ? step-phase : phase) + (count-1)*step;
            for (int j=0; j<count; j++,k-=step) {
                int i = fp_to_int(k);
                float diff = f->coeffs[i+1]-f->coeffs[i];
                bank.values[bank.used++] = f->coeffs[i]+fp_to_double(k)*diff;
            }
        }
        return e;
    }
    return NULL;
}

static inline void dot_wings(SINC_FILTER *f, Entry *e, int channels, double *out) {
    const double *weights = bank.values + e->offset;
    for (int wing=0; wing<2; wing++) {
        int n = wing ? e->right : e->left;
        int p = f->b_current + channels * (wing ? n : 1-n);
        int delta = wing ? -channels : channels;
        double a=0, b=0;
        #pragma clang loop unroll_count(4)
        for (int i=0; i<n; i++, p+=delta) {
            a += weights[i]*f->buffer[p];
            if (channels==2) b += weights[i]*f->buffer[p+1];
        }
        if (!wing) { out[0]=a;out[1]=b; }
        else { out[0]+=a;out[1]+=b; }
        weights += n;
    }
}

// Leave the original boundary handling intact on either side of the buffer.
static inline int cached_output(SINC_FILTER *f, int step, int phase, int channels, double *out) {
    Entry *e = lookup(f, step, phase);
    if (!e || f->b_current < channels * (e->left - 1) ||
        f->b_current + channels * (e->right + 1) > f->b_end) return 0;
    dot_wings(f, e, channels, out);
    return 1;
}
