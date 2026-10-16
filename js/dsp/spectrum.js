// Noise spectra, throttle spectrograms, peak finding and closed-loop frequency response.

import { fft, hann, nextPow2, movingMedian } from './fft.js';

/** Welch power spectral density, one-sided, units^2/Hz. Works across log segments. */
export function welch(signal, segments, fs, nfft, overlap = 0.5) {
  const w = hann(nfft);
  let wPow = 0;
  for (let i = 0; i < nfft; i++) wPow += w[i] * w[i];
  const step = Math.max(1, Math.floor(nfft * (1 - overlap)));
  const half = nfft / 2 + 1;
  const acc = new Float64Array(half);
  const re = new Float64Array(nfft);
  const im = new Float64Array(nfft);
  let count = 0;
  for (const seg of segments) {
    for (let s = seg.start; s + nfft <= seg.end; s += step) {
      let m = 0;
      for (let i = 0; i < nfft; i++) m += signal[s + i];
      m /= nfft;
      for (let i = 0; i < nfft; i++) {
        re[i] = (signal[s + i] - m) * w[i];
        im[i] = 0;
      }
      fft(re, im);
      for (let k = 0; k < half; k++) acc[k] += re[k] * re[k] + im[k] * im[k];
      count++;
    }
  }
  const psd = new Float64Array(half);
  if (count) {
    for (let k = 0; k < half; k++) {
      const twoSided = k === 0 || k === nfft / 2 ? 1 : 2;
      psd[k] = (twoSided * acc[k]) / (count * fs * wPow);
    }
  }
  const freq = new Float64Array(half);
  for (let k = 0; k < half; k++) freq[k] = (k * fs) / nfft;
  return { freq, psd, count, df: fs / nfft };
}

export function toDb(psd) {
  const out = new Float64Array(psd.length);
  for (let i = 0; i < psd.length; i++) out[i] = 10 * Math.log10(psd[i] + 1e-12);
  return out;
}

/** RMS of the signal content between f1 and f2, from a PSD. */
export function bandRms(spec, f1, f2) {
  let p = 0;
  for (let k = 0; k < spec.freq.length; k++) {
    if (spec.freq[k] >= f1 && spec.freq[k] <= f2) p += spec.psd[k] * spec.df;
  }
  return Math.sqrt(p);
}

export function chooseNfft(fs, resolutionHz = 4) {
  return Math.max(64, nextPow2(Math.round(fs / resolutionHz)));
}

/**
 * Spectrum versus throttle (like PID-Analyzer / PIDtoolbox noise plots).
 * Returns { freq, bins: [{throttle, count, psd: Float64Array, motorHz}], binWidth }.
 */
export function throttleSpectrogram(signal, log, nfft, binCount = 20) {
  const fs = log.rateHz;
  const w = hann(nfft);
  let wPow = 0;
  for (let i = 0; i < nfft; i++) wPow += w[i] * w[i];
  const half = nfft / 2 + 1;
  const step = Math.max(1, Math.floor(nfft / 2));
  const bins = Array.from({ length: binCount }, (_, b) => ({
    throttle: (b + 0.5) / binCount,
    count: 0,
    acc: new Float64Array(half),
    motorHzSum: 0,
    motorHzCount: 0,
  }));
  const re = new Float64Array(nfft);
  const im = new Float64Array(nfft);
  for (const seg of log.segments) {
    for (let s = seg.start; s + nfft <= seg.end; s += step) {
      let thr = 0;
      let m = 0;
      for (let i = 0; i < nfft; i++) {
        thr += log.throttle[s + i];
        m += signal[s + i];
      }
      thr /= nfft;
      m /= nfft;
      const b = Math.min(binCount - 1, Math.max(0, Math.floor(thr * binCount)));
      for (let i = 0; i < nfft; i++) {
        re[i] = (signal[s + i] - m) * w[i];
        im[i] = 0;
      }
      fft(re, im);
      const bin = bins[b];
      for (let k = 0; k < half; k++) bin.acc[k] += re[k] * re[k] + im[k] * im[k];
      bin.count++;
      if (log.motorHz) {
        let hz = 0;
        for (const mh of log.motorHz) hz += mh[s + (nfft >> 1)];
        hz /= log.motorHz.length;
        if (hz > 0) {
          bin.motorHzSum += hz;
          bin.motorHzCount++;
        }
      }
    }
  }
  const freq = new Float64Array(half);
  for (let k = 0; k < half; k++) freq[k] = (k * fs) / nfft;
  return {
    freq,
    binWidth: 1 / binCount,
    bins: bins.map((b) => {
      const psd = new Float64Array(half);
      if (b.count) for (let k = 0; k < half; k++) psd[k] = ((k === 0 || k === nfft / 2 ? 1 : 2) * b.acc[k]) / (b.count * fs * wPow);
      return {
        throttle: b.throttle,
        count: b.count,
        psd,
        motorHz: b.motorHzCount ? b.motorHzSum / b.motorHzCount : null,
      };
    }),
  };
}

/**
 * Finds resonance peaks in a dB spectrum. A peak must stand at least minProminenceDb above
 * the local median baseline (+-40 Hz).
 */
export function findPeaks(freq, db, { fMin = 60, fMax = Infinity, minProminenceDb = 6, mergeHz = 20, maxPeaks = 5 } = {}) {
  const df = freq[1] - freq[0];
  const win = Math.max(5, Math.round(80 / df) | 1);
  const base = movingMedian(db, win);
  const found = [];
  for (let k = 1; k < freq.length - 1; k++) {
    const f = freq[k];
    if (f < fMin || f > fMax) continue;
    if (db[k] >= db[k - 1] && db[k] > db[k + 1]) {
      const prom = db[k] - base[k];
      if (prom >= minProminenceDb) found.push({ freq: f, db: db[k], prominence: prom, k });
    }
  }
  found.sort((a, b) => b.prominence - a.prominence);
  const kept = [];
  for (const p of found) {
    if (kept.every((q) => Math.abs(q.freq - p.freq) > mergeHz)) kept.push(p);
    if (kept.length >= maxPeaks) break;
  }
  return kept.sort((a, b) => a.freq - b.freq);
}

/**
 * Decides whether a peak is a fixed-frequency resonance (frame) or follows throttle (motors),
 * by tracking it through the throttle spectrogram.
 */
export function classifyPeak(peak, spectrogram, { searchHz = 40 } = {}) {
  const { freq } = spectrogram;
  const df = freq[1] - freq[0];
  const track = [];
  for (const bin of spectrogram.bins) {
    if (bin.count < 3) continue;
    const db = bin.psd.map((v) => 10 * Math.log10(v + 1e-12));
    const kLo = Math.max(1, Math.round((peak.freq - searchHz) / df));
    const kHi = Math.min(freq.length - 2, Math.round((peak.freq + searchHz) / df));
    let best = kLo;
    for (let k = kLo; k <= kHi; k++) if (db[k] > db[best]) best = k;
    // Needs to be a real bump in this bin, not just the edge of the search window.
    const sorted = Array.from(db.slice(Math.max(1, kLo - 20), Math.min(freq.length, kHi + 20))).sort((a, b) => a - b);
    const med = sorted[sorted.length >> 1];
    if (db[best] - med >= 4 && best > kLo && best < kHi) {
      track.push({ throttle: bin.throttle, freq: freq[best], motorHz: bin.motorHz });
    }
  }
  if (track.length < 3) return { kind: 'unknown', track, slopeHzPerThrottle: null };
  // Linear regression freq = a + b * throttle
  const n = track.length;
  const mx = track.reduce((s, p) => s + p.throttle, 0) / n;
  const my = track.reduce((s, p) => s + p.freq, 0) / n;
  let sxy = 0, sxx = 0;
  for (const p of track) {
    sxy += (p.throttle - mx) * (p.freq - my);
    sxx += (p.throttle - mx) ** 2;
  }
  const slope = sxx > 0 ? sxy / sxx : 0;
  const spread = Math.sqrt(track.reduce((s, p) => s + (p.freq - my) ** 2, 0) / n);
  const throttleSpan = track[track.length - 1].throttle - track[0].throttle;
  const freqChange = Math.abs(slope * throttleSpan);

  // Motor harmonic match when eRPM is available
  let motorHarmonic = null;
  const withMotor = track.filter((p) => p.motorHz);
  if (withMotor.length >= 3) {
    for (const h of [1, 2, 3]) {
      const err = withMotor.reduce((s, p) => s + Math.abs(p.freq - h * p.motorHz) / (h * p.motorHz), 0) / withMotor.length;
      if (err < 0.12) {
        motorHarmonic = h;
        break;
      }
    }
  }

  let kind;
  if (motorHarmonic) kind = 'motor';
  else if (freqChange < 30 && spread < 15) kind = 'frame';
  else if (slope > 0 && freqChange >= 30) kind = 'motor';
  else kind = 'unknown';
  return { kind, track, slopeHzPerThrottle: slope, spreadHz: spread, motorHarmonic };
}

/**
 * Closed-loop frequency response setpoint -> gyro via cross spectra (H1 estimator),
 * with coherence. Best on CHIRP logs, rough on freestyle logs.
 */
export function frequencyResponse(input, output, segments, fs, nfft) {
  const w = hann(nfft);
  const step = Math.max(1, Math.floor(nfft / 2));
  const half = nfft / 2 + 1;
  const sxx = new Float64Array(half);
  const syy = new Float64Array(half);
  const sxyRe = new Float64Array(half);
  const sxyIm = new Float64Array(half);
  const xr = new Float64Array(nfft), xi = new Float64Array(nfft);
  const yr = new Float64Array(nfft), yi = new Float64Array(nfft);
  let count = 0;
  for (const seg of segments) {
    for (let s = seg.start; s + nfft <= seg.end; s += step) {
      let mx = 0, my = 0;
      for (let i = 0; i < nfft; i++) {
        mx += input[s + i];
        my += output[s + i];
      }
      mx /= nfft;
      my /= nfft;
      for (let i = 0; i < nfft; i++) {
        xr[i] = (input[s + i] - mx) * w[i];
        yr[i] = (output[s + i] - my) * w[i];
        xi[i] = 0;
        yi[i] = 0;
      }
      fft(xr, xi);
      fft(yr, yi);
      for (let k = 0; k < half; k++) {
        sxx[k] += xr[k] * xr[k] + xi[k] * xi[k];
        syy[k] += yr[k] * yr[k] + yi[k] * yi[k];
        // conj(X) * Y
        sxyRe[k] += xr[k] * yr[k] + xi[k] * yi[k];
        sxyIm[k] += xr[k] * yi[k] - xi[k] * yr[k];
      }
      count++;
    }
  }
  const freq = new Float64Array(half);
  const magDb = new Float64Array(half);
  const phaseDeg = new Float64Array(half);
  const coherence = new Float64Array(half);
  for (let k = 0; k < half; k++) {
    freq[k] = (k * fs) / nfft;
    if (sxx[k] > 0) {
      const hRe = sxyRe[k] / sxx[k];
      const hIm = sxyIm[k] / sxx[k];
      magDb[k] = 20 * Math.log10(Math.hypot(hRe, hIm) + 1e-12);
      phaseDeg[k] = (Math.atan2(hIm, hRe) * 180) / Math.PI;
      coherence[k] = syy[k] > 0 ? (sxyRe[k] ** 2 + sxyIm[k] ** 2) / (sxx[k] * syy[k]) : 0;
    }
  }
  return { freq, magDb, phaseDeg, coherence, count };
}

/** Bandwidth, resonant peak and phase delay from a frequency response. */
export function frMetrics(fr, { fMin = 2, fMax = 150, minCoherence = 0.6 } = {}) {
  const pts = [];
  for (let k = 0; k < fr.freq.length; k++) {
    const f = fr.freq[k];
    if (f < fMin || f > fMax) continue;
    if (fr.coherence[k] >= minCoherence) pts.push({ f, db: fr.magDb[k], ph: fr.phaseDeg[k], coh: fr.coherence[k] });
  }
  if (pts.length < 5) return { valid: false, points: pts.length };
  // Reference level: average of the lowest few good points
  const ref = pts.slice(0, 3).reduce((s, p) => s + p.db, 0) / Math.min(3, pts.length);
  let peakDb = -Infinity, peakHz = null;
  for (const p of pts) if (p.db - ref > peakDb) {
    peakDb = p.db - ref;
    peakHz = p.f;
  }
  let bandwidthHz = null;
  for (const p of pts) {
    if (p.f > (peakHz ?? 0) && p.db - ref <= -3) {
      bandwidthHz = p.f;
      break;
    }
  }
  // Low-frequency latency from the phase slope well below the bandwidth (unwrapped). Fitting
  // up to the bandwidth would mix in the resonance's own phase drop and overstate the delay.
  const fitTop = Math.max(5, 0.5 * (bandwidthHz ?? 30));
  const low = pts.filter((p) => p.f <= fitTop);
  let delayMs = null;
  if (low.length >= 3) {
    const ph = [low[0].ph];
    for (let i = 1; i < low.length; i++) {
      let d = low[i].ph - low[i - 1].ph;
      while (d > 180) d -= 360;
      while (d < -180) d += 360;
      ph.push(ph[i - 1] + d);
    }
    const n = low.length;
    const mx = low.reduce((s, p) => s + p.f, 0) / n;
    const my = ph.reduce((s, v) => s + v, 0) / n;
    let sxy = 0, sxx = 0;
    for (let i = 0; i < n; i++) {
      sxy += (low[i].f - mx) * (ph[i] - my);
      sxx += (low[i].f - mx) ** 2;
    }
    const slopeDegPerHz = sxx ? sxy / sxx : 0;
    delayMs = (-slopeDegPerHz / 360) * 1000;
  }
  return { valid: true, points: pts.length, peakDb: Math.max(0, peakDb), peakHz, bandwidthHz, delayMs };
}
