// Step response from normal flight logs by Wiener deconvolution.
//
// Follows Plasmatree PID-Analyzer (github.com/plasmatree/pid-analyzer):
//   * setpoint is the input, gyro the output
//   * Hann windowed segments, deconvolved in the frequency domain with a noise term
//     that suppresses everything above the 25 Hz "input" band
//   * cumulative sum of the impulse response gives the step response
//   * a weighted mode average (2D histogram) across segments picks the typical curve,
//     split by stick input size (500 deg/s threshold) and ignoring tiny inputs (< 20 deg/s)
// Segment length / shift use the project rulebook values (1.5 s windows, 0.2 s shift).
// On top of that we weight out segments corrupted by crashes (gyro saturation, disarmed
// tumbling) and segments that disagree wildly with the typical response.

import { fft, hann, tukey, nextPow2, gaussianSmoothNearest } from './fft.js';

export const STEP_CONFIG = {
  frameLenS: 1.5,
  shiftS: 0.2,
  respLenS: 0.5,
  cutFreqHz: 25,
  highInputThreshold: 500, // deg/s, PID-Analyzer "threshold"
  minInput: 20, // deg/s, PID-Analyzer "toolow" mask
  maxAnalysisRateHz: 2000,
  gyroSaturation: 1900, // deg/s, near the 2000 deg/s gyro range
  histMin: -1.5,
  histMax: 3.5,
  histBins: 500,
  histSigma: 3.5, // bins (PID-Analyzer uses 7 at 1000 bins)
  minWindows: 6,
  tukeyAlpha: 1, // 1 = Hann (PID-Analyzer default)
};

/** Builds uniform, possibly decimated arrays for each contiguous log segment. */
export function prepareSegments(log, maxRate = STEP_CONFIG.maxAnalysisRateHz) {
  const decim = Math.max(1, Math.round(log.rateHz / maxRate));
  const fs = log.rateHz / decim;
  const out = [];
  for (const seg of log.segments) {
    const len = Math.floor((seg.end - seg.start) / decim);
    if (len < 16) continue;
    const mk = () => new Float64Array(len);
    const sp = [mk(), mk(), mk()];
    const gy = [mk(), mk(), mk()];
    const thr = mk();
    const motorMax = mk();
    for (let k = 0; k < len; k++) {
      const base = seg.start + k * decim;
      for (let a = 0; a < 3; a++) {
        let s = 0, g = 0;
        for (let d = 0; d < decim; d++) {
          s += log.setpoint[a][base + d];
          g += log.gyro[a][base + d];
        }
        sp[a][k] = s / decim;
        gy[a][k] = g / decim;
      }
      let t = 0;
      let mm = 0;
      for (let d = 0; d < decim; d++) {
        t += log.throttle[base + d];
        for (let m = 0; m < log.motors.length; m++) mm = Math.max(mm, log.motors[m][base + d]);
      }
      thr[k] = t / decim;
      motorMax[k] = mm;
    }
    out.push({ fs, len, setpoint: sp, gyro: gy, throttle: thr, motorMax, t0: log.time[seg.start] });
  }
  return { fs, segments: out };
}

/** Frequency-dependent signal to noise term used by PID-Analyzer's wiener_deconvolution. */
function snTerm(nfft, fs, cutFreq) {
  const mask = new Float64Array(nfft);
  let lowCount = 0;
  for (let i = 0; i < nfft; i++) {
    const f = Math.abs(i <= nfft / 2 ? i : i - nfft) * (fs / nfft);
    mask[i] = f >= cutFreq ? 1 : 0;
    if (!mask[i]) lowCount++;
  }
  const sm = gaussianSmoothNearest(mask, lowCount / 6);
  let min = Infinity, max = -Infinity;
  for (const v of sm) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min || 1;
  const invSn = new Float64Array(nfft);
  for (let i = 0; i < nfft; i++) {
    const norm = (sm[i] - min) / span;
    const sn = 10 * (1 - norm + 1e-9);
    invSn[i] = 1 / sn;
  }
  return invSn;
}

/** Deconvolves one windowed segment. Returns the step response (cumulative impulse). */
function deconvolve(inp, out, nfft, invSn, rlen, buffers) {
  const { hr, hi, gr, gi } = buffers;
  hr.fill(0); hi.fill(0); gr.fill(0); gi.fill(0);
  hr.set(inp);
  gr.set(out);
  fft(hr, hi);
  fft(gr, gi);
  // G * conj(H) / (|H|^2 + 1/sn)
  for (let i = 0; i < nfft; i++) {
    const denom = hr[i] * hr[i] + hi[i] * hi[i] + invSn[i];
    const re = (gr[i] * hr[i] + gi[i] * hi[i]) / denom;
    const im = (gi[i] * hr[i] - gr[i] * hi[i]) / denom;
    gr[i] = re;
    gi[i] = im;
  }
  fft(gr, gi, true);
  const step = new Float64Array(rlen);
  let acc = 0;
  for (let i = 0; i < rlen; i++) {
    acc += gr[i];
    step[i] = acc;
  }
  return step;
}

/**
 * Most-common-trace average (PID-Analyzer weighted_mode_avr).
 * responses: Float64Array[], weights: number[]. Returns Float64Array(rlen) or null.
 */
export function weightedModeAverage(responses, weights, cfg = STEP_CONFIG) {
  const rlen = responses[0]?.length ?? 0;
  let total = 0;
  for (const w of weights) total += w;
  if (!rlen || total <= 0) return null;
  const bins = cfg.histBins;
  const lo = cfg.histMin;
  const hi = cfg.histMax;
  const scale = (bins - 1) / (hi - lo);
  const result = new Float64Array(rlen);
  const col = new Float64Array(bins);
  for (let t = 0; t < rlen; t++) {
    col.fill(0);
    for (let r = 0; r < responses.length; r++) {
      const w = weights[r];
      if (!w) continue;
      const v = responses[r][t];
      if (!(v >= lo && v <= hi)) continue;
      col[Math.round((v - lo) * scale)] += w;
    }
    const sm = gaussianSmoothNearest(col, cfg.histSigma);
    let max = 0;
    for (let b = 0; b < bins; b++) if (sm[b] > max) max = sm[b];
    if (max <= 0) {
      result[t] = NaN;
      continue;
    }
    let num = 0, den = 0;
    for (let b = 0; b < bins; b++) {
      const w = (sm[b] / max) ** 2;
      num += w * (lo + b / scale);
      den += w;
    }
    result[t] = num / den;
  }
  return result;
}

/** Summary numbers that the rule engine reads. Times in ms. */
export function stepMetrics(resp, fs) {
  if (!resp) return null;
  const dt = 1000 / fs;
  const idx = (ms) => Math.min(resp.length - 1, Math.max(0, Math.round(ms / dt)));
  const i200 = idx(200);
  const i500 = resp.length;
  let steady = 0;
  for (let i = i200; i < i500; i++) steady += resp[i];
  steady /= Math.max(1, i500 - i200);
  // Everything is measured against the setpoint (1.0), not the late "steady" value. Windowed
  // deconvolution makes slow responses droop a few percent at the tail (checked against
  // simulated second-order systems), and measuring against that droop invents overshoot.
  const ref = 1;

  let peak = -Infinity, iPeak = 0;
  const iSearch = idx(300);
  for (let i = 0; i <= iSearch; i++) {
    if (resp[i] > peak) {
      peak = resp[i];
      iPeak = i;
    }
  }
  const overshootPct = Math.max(0, (peak / ref - 1) * 100);

  const crossTime = (level) => {
    for (let i = 1; i < resp.length; i++) {
      if (resp[i] >= level && resp[i - 1] < level) {
        const f = (level - resp[i - 1]) / (resp[i] - resp[i - 1]);
        return (i - 1 + f) * dt;
      }
    }
    return NaN;
  };
  const t10 = crossTime(0.1 * ref);
  const t50 = crossTime(0.5 * ref);
  const t90 = crossTime(0.9 * ref);
  const riseMs = t90 - t10;

  // Settling: last time outside +-5 % of the reference
  let settleMs = 0;
  for (let i = resp.length - 1; i >= 0; i--) {
    if (Math.abs(resp[i] - ref) > 0.05 * ref) {
      settleMs = (i + 1) * dt;
      break;
    }
  }

  // Ringing: after the peak, count crossings through a +-3 % band around the reference
  // (hysteresis so noise wiggles do not count). 0 = single overshoot, 1+ = bounce or ringing.
  let ringCount = 0;
  const iEnd = idx(250);
  const band = 0.03 * ref;
  let side = resp[iPeak] > ref + band ? 1 : resp[iPeak] < ref - band ? -1 : 0;
  for (let i = iPeak + 1; i < iEnd; i++) {
    const s = resp[i] > ref + band ? 1 : resp[i] < ref - band ? -1 : 0;
    if (s !== 0 && side !== 0 && s !== side) ringCount++;
    if (s !== 0) side = s;
  }

  // Undershoot after the peak (bounce)
  let minAfter = Infinity;
  for (let i = iPeak; i < iEnd; i++) minAfter = Math.min(minAfter, resp[i]);
  const undershootPct = Math.max(0, (1 - minAfter / ref) * 100);

  // Slow overshoot: how long the response stays above 103 % after the peak, without ringing
  let slowMs = 0;
  if (peak > ref * 1.03) {
    let i = iPeak;
    while (i < resp.length && resp[i] > ref * 1.03) i++;
    slowMs = (i - iPeak) * dt;
  }

  return {
    steady,
    peak,
    peakMs: iPeak * dt,
    overshootPct,
    riseMs,
    delayMs: t50,
    settleMs,
    ringCount,
    undershootPct,
    slowOvershootMs: slowMs,
  };
}

/**
 * Full step response analysis. Returns per-axis results:
 * { fs, timeMs, axes: [{ all, low, high, belowTpa, aboveTpa, metrics..., windows, used }] }
 */
export function analyzeStepResponse(log, options = {}) {
  const cfg = { ...STEP_CONFIG, ...options };
  const { fs, segments } = prepareSegments(log, cfg.maxAnalysisRateHz);
  const flen = Math.round(cfg.frameLenS * fs);
  const shift = Math.max(1, Math.round(cfg.shiftS * fs));
  const rlen = Math.round(cfg.respLenS * fs);
  const nfft = nextPow2(flen);
  const invSn = snTerm(nfft, fs, cfg.cutFreqHz);
  const win = cfg.tukeyAlpha >= 1 ? hann(flen) : tukey(flen, cfg.tukeyAlpha);
  const buffers = { hr: new Float64Array(nfft), hi: new Float64Array(nfft), gr: new Float64Array(nfft), gi: new Float64Array(nfft) };
  const tpaThrottle = options.tpaThrottle ?? 0.5;

  const timeMs = new Float64Array(rlen);
  for (let i = 0; i < rlen; i++) timeMs[i] = (i * 1000) / fs;

  const axes = [];
  for (let a = 0; a < 3; a++) {
    const responses = [];
    const info = [];
    const inp = new Float64Array(flen);
    const out = new Float64Array(flen);
    for (const seg of segments) {
      if (seg.len < flen) continue;
      for (let s = 0; s + flen <= seg.len; s += shift) {
        let maxIn = 0;
        let maxGyro = 0;
        let thrSum = 0;
        let lowThr = 0;
        let satCount = 0;
        for (let i = 0; i < flen; i++) {
          const w = win[i];
          const sp = seg.setpoint[a][s + i];
          const g = seg.gyro[a][s + i];
          inp[i] = sp * w;
          out[i] = g * w;
          const ai = Math.abs(inp[i]);
          if (ai > maxIn) maxIn = ai;
          const ag = Math.abs(g);
          if (ag > maxGyro) maxGyro = ag;
          const th = seg.throttle[s + i];
          thrSum += th;
          if (th < 0.02) lowThr++;
          if (seg.motorMax[s + i] >= 0.995) satCount++;
        }
        const thrMean = thrSum / flen;
        // Crash / saturation screening
        let corrupt = '';
        if (maxGyro > cfg.gyroSaturation) corrupt = 'gyro saturated';
        else if (lowThr / flen > 0.5 && maxGyro > 300) corrupt = 'tumbling at zero throttle';
        else if (satCount / flen > 0.5) corrupt = 'motors pinned at 100%';
        const step = deconvolve(inp, out, nfft, invSn, rlen, buffers);
        let finite = true;
        for (let i = 0; i < rlen; i++) if (!Number.isFinite(step[i])) { finite = false; break; }
        if (!finite) corrupt = 'numerical';
        responses.push(step);
        info.push({ maxIn, thrMean, corrupt, t: seg.t0 + (s + flen / 2) / fs });
      }
    }

    const baseWeights = info.map((w) => (w.corrupt || w.maxIn <= cfg.minInput ? 0 : 1));
    const first = responses.length ? weightedModeAverage(responses, baseWeights, cfg) : null;

    // Quality: segments whose mean deviation from the typical curve is >= 0.5 are dropped
    // (the binary quality mask PID-Analyzer applies).
    const quality = responses.map((r, k) => {
      if (!first || !baseWeights[k]) return 0;
      let dev = 0, cnt = 0;
      for (let i = 0; i < rlen; i++) {
        if (Number.isFinite(first[i])) {
          dev += Math.abs(r[i] - first[i]);
          cnt++;
        }
      }
      return cnt && dev / cnt < 0.5 ? 1 : 0;
    });

    const group = (pred) => {
      const w = info.map((x, k) => (quality[k] && pred(x) ? 1 : 0));
      const used = w.reduce((s, v) => s + v, 0);
      if (used < cfg.minWindows) return { resp: null, used };
      const resp = weightedModeAverage(responses, w, cfg);
      return { resp, used, metrics: stepMetrics(resp, fs) };
    };

    const all = group(() => true);
    const low = group((x) => x.maxIn <= cfg.highInputThreshold);
    const high = group((x) => x.maxIn > cfg.highInputThreshold);
    const belowTpa = group((x) => x.thrMean < tpaThrottle);
    const aboveTpa = group((x) => x.thrMean >= tpaThrottle);

    const rejected = {};
    info.forEach((x, k) => {
      if (x.corrupt) rejected[x.corrupt] = (rejected[x.corrupt] ?? 0) + 1;
      else if (x.maxIn <= cfg.minInput) rejected['no stick input'] = (rejected['no stick input'] ?? 0) + 1;
      else if (!quality[k]) rejected['inconsistent (wind or bumps)'] = (rejected['inconsistent (wind or bumps)'] ?? 0) + 1;
    });

    axes.push({ all, low, high, belowTpa, aboveTpa, windows: responses.length, rejected });
  }

  return { fs, timeMs, axes, tpaThrottle };
}
