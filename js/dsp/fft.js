// Small, dependency free DSP helpers: radix-2 FFT, windows, smoothing.

const twiddleCache = new Map();

function twiddles(n) {
  let t = twiddleCache.get(n);
  if (!t) {
    t = { cos: new Float64Array(n / 2), sin: new Float64Array(n / 2) };
    for (let i = 0; i < n / 2; i++) {
      t.cos[i] = Math.cos((2 * Math.PI * i) / n);
      t.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
    twiddleCache.set(n, t);
  }
  return t;
}

export function isPow2(n) {
  return n > 0 && (n & (n - 1)) === 0;
}

export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/** In-place iterative complex FFT. re/im are Float64Array of power-of-two length. */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (!isPow2(n)) throw new Error(`FFT length must be a power of two, got ${n}`);
  // Bit reversal
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  const { cos, sin } = twiddles(n);
  const sign = inverse ? 1 : -1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step];
        const wi = sign * sin[k * step];
        const a = start + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

const windowCache = new Map();

/** Symmetric Hann window (same as numpy.hanning). */
export function hann(n) {
  const key = `hann${n}`;
  let w = windowCache.get(key);
  if (!w) {
    w = new Float64Array(n);
    if (n === 1) w[0] = 1;
    else for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    windowCache.set(key, w);
  }
  return w;
}

/** Tukey (tapered cosine) window. alpha = 1 is Hann, alpha = 0 is rectangular. */
export function tukey(n, alpha) {
  const key = `tukey${n}_${alpha}`;
  let w = windowCache.get(key);
  if (!w) {
    w = new Float64Array(n);
    const edge = (alpha * (n - 1)) / 2;
    for (let i = 0; i < n; i++) {
      if (alpha <= 0) w[i] = 1;
      else if (i < edge) w[i] = 0.5 * (1 + Math.cos(Math.PI * (i / edge - 1)));
      else if (i > n - 1 - edge) w[i] = 0.5 * (1 + Math.cos(Math.PI * ((n - 1 - i) / edge - 1)));
      else w[i] = 1;
    }
    windowCache.set(key, w);
  }
  return w;
}

/** Gaussian smoothing with reflect-free zero padding (like scipy gaussian_filter1d mode='constant'). */
export function gaussianSmooth(data, sigma) {
  const n = data.length;
  if (sigma <= 0) return Float64Array.from(data);
  const radius = Math.max(1, Math.ceil(sigma * 4));
  const kernel = new Float64Array(2 * radius + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + radius] = v;
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    const lo = Math.max(0, i - radius);
    const hi = Math.min(n - 1, i + radius);
    for (let j = lo; j <= hi; j++) acc += data[j] * kernel[j - i + radius];
    out[i] = acc;
  }
  return out;
}

/** Scipy-style gaussian_filter1d with mode 'nearest' (edge values repeat). */
export function gaussianSmoothNearest(data, sigma) {
  const n = data.length;
  if (sigma <= 0) return Float64Array.from(data);
  const radius = Math.max(1, Math.ceil(sigma * 4));
  const kernel = new Float64Array(2 * radius + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + radius] = v;
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let k = -radius; k <= radius; k++) {
      const j = Math.min(n - 1, Math.max(0, i + k));
      acc += data[j] * kernel[k + radius];
    }
    out[i] = acc;
  }
  return out;
}

export function mean(arr, start = 0, end = arr.length) {
  let s = 0;
  for (let i = start; i < end; i++) s += arr[i];
  return end > start ? s / (end - start) : 0;
}

export function percentile(arr, p) {
  if (!arr.length) return NaN;
  const s = Float64Array.from(arr).sort();
  const idx = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
  return s[idx];
}

/** Sliding median over an array (window in samples, odd). Used for spectral baselines. */
export function movingMedian(arr, win) {
  const n = arr.length;
  const half = Math.floor(win / 2);
  const out = new Float64Array(n);
  const buf = [];
  for (let i = 0; i < n; i++) {
    buf.length = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) buf.push(arr[j]);
    buf.sort((a, b) => a - b);
    out[i] = buf[buf.length >> 1];
  }
  return out;
}

/**
 * Resamples a (possibly irregular) signal onto a uniform grid by linear interpolation.
 * time must be increasing. Returns Float64Array of length count starting at t0 with step dt.
 */
export function resampleLinear(time, values, start, end, t0, dt, count) {
  const out = new Float64Array(count);
  let j = start;
  for (let k = 0; k < count; k++) {
    const t = t0 + k * dt;
    while (j < end - 2 && time[j + 1] < t) j++;
    const ta = time[j];
    const tb = time[j + 1];
    const va = values[j];
    const vb = values[j + 1];
    if (tb <= ta) out[k] = va;
    else {
      const f = Math.min(1, Math.max(0, (t - ta) / (tb - ta)));
      out[k] = va + (vb - va) * f;
    }
  }
  return out;
}
