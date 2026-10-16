// Runs every analysis on a FlightLog and returns a plain object (typed arrays only) that
// can be posted from the worker to the UI.

import { analyzeStepResponse } from '../dsp/stepresponse.js';
import { welch, toDb, bandRms, chooseNfft, throttleSpectrogram, findPeaks, classifyPeak, frequencyResponse, frMetrics } from '../dsp/spectrum.js';
import { nextPow2, percentile } from '../dsp/fft.js';
import { NOISE_LEVELS } from '../engine/thresholds.js';

const HF_START_HZ = 80;

function level(value, t) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'unknown';
  if (value >= t.high) return 'high';
  if (value >= t.moderate) return 'moderate';
  return 'clean';
}

function sumSignals(a, b) {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] + b[i];
  return out;
}

function combinePsd(list) {
  const out = new Float64Array(list[0].length);
  for (const p of list) for (let i = 0; i < out.length; i++) out[i] += p[i] / list.length;
  return out;
}

function spectrogramDb(sg, maxHz) {
  const kMax = sg.freq.findIndex((f) => f > maxHz);
  const len = kMax > 0 ? kMax : sg.freq.length;
  return {
    freq: sg.freq.slice(0, len),
    bins: sg.bins.map((b) => ({
      throttle: b.throttle,
      count: b.count,
      motorHz: b.motorHz,
      db: b.count ? toDb(b.psd.slice(0, len)) : null,
    })),
  };
}

export function analyzeLog(log, options = {}) {
  const report = (stage, frac) => options.onProgress?.(stage, frac);
  const fs = log.rateHz;
  const nyquist = fs / 2;
  const cfg = log.config;

  // ---------------------------------------------------------------- step response
  report('Step response', 0);
  const tpaBp = cfg.settings.tpaBreakpoint;
  const tpaThrottle = tpaBp && tpaBp > 1000 && tpaBp < 2000 ? (tpaBp - 1000) / 1000 : 0.5;
  const step = analyzeStepResponse(log, { tpaThrottle });

  // ---------------------------------------------------------------- noise
  report('Noise spectrum', 0.5);
  const nfft = chooseNfft(fs, 4);
  const segs = log.segments;
  const gyroFiltSpec = log.gyro.map((g) => welch(g, segs, fs, nfft));
  const gyroUnfiltSpec = log.gyroUnfilt ? log.gyroUnfilt.map((g) => welch(g, segs, fs, nfft)) : null;
  const dtermSpec = log.pidD.map((d) => (d ? welch(d, segs, fs, nfft) : null));
  const motorSpecs = log.motors.map((m) => welch(m, segs, fs, nfft));

  const hfHi = nyquist;
  const metrics = {
    gyroFiltHf: gyroFiltSpec.map((s) => bandRms(s, HF_START_HZ, hfHi)),
    gyroUnfiltHf: gyroUnfiltSpec ? gyroUnfiltSpec.map((s) => bandRms(s, HF_START_HZ, hfHi)) : null,
    // pidsum of 1000 is the full motor range, so D-term RMS / 10 is % of motor range.
    dtermHfPct: dtermSpec.map((s) => (s ? bandRms(s, HF_START_HZ, hfHi) / 10 : null)),
    motorHfPct: motorSpecs.length ? Math.max(...motorSpecs.map((s) => bandRms(s, HF_START_HZ, hfHi) * 100)) : null,
  };
  const rp = (arr) => (arr ? Math.max(arr[0] ?? 0, arr[1] ?? 0) : null);
  const levels = {
    motor: level(metrics.motorHfPct, NOISE_LEVELS.motorHfPct),
    dterm: level(rp(metrics.dtermHfPct), NOISE_LEVELS.dtermHfPct),
    gyroFilt: level(rp(metrics.gyroFiltHf), NOISE_LEVELS.gyroFiltHf),
    gyroUnfilt: level(rp(metrics.gyroUnfiltHf), NOISE_LEVELS.gyroUnfiltHf),
  };

  // Spectrograms vs throttle (roll + pitch combined)
  report('Throttle spectrogram', 0.65);
  const sgMaxHz = Math.min(nyquist, 1000);
  const unfiltRP = log.gyroUnfilt ? sumSignals(log.gyroUnfilt[0], log.gyroUnfilt[1]) : null;
  const filtRP = sumSignals(log.gyro[0], log.gyro[1]);
  const sgUnfilt = unfiltRP ? throttleSpectrogram(unfiltRP, log, nfft) : null;
  const sgFilt = throttleSpectrogram(filtRP, log, nfft);
  const sgDterm = log.pidD[0] && log.pidD[1] ? throttleSpectrogram(sumSignals(log.pidD[0], log.pidD[1]), log, nfft) : null;

  // Peaks in the unfiltered roll/pitch spectrum
  const peakSource = gyroUnfiltSpec ?? gyroFiltSpec;
  const rpPsd = combinePsd([peakSource[0].psd, peakSource[1].psd]);
  const rpDb = toDb(rpPsd);
  const filtRpDb = toDb(combinePsd([gyroFiltSpec[0].psd, gyroFiltSpec[1].psd]));
  const freq = peakSource[0].freq;
  const peaks = findPeaks(freq, rpDb, { fMin: 60, fMax: Math.min(nyquist * 0.95, 1000) }).map((p) => {
    const cls = classifyPeak(p, sgUnfilt ?? sgFilt);
    return {
      freq: p.freq,
      db: p.db,
      prominence: p.prominence,
      kind: cls.kind,
      slope: cls.slopeHzPerThrottle,
      spread: cls.spreadHz ?? null,
      motorHarmonic: cls.motorHarmonic ?? null,
      // How much the filter chain knocks this peak down (unfiltered vs filtered dB).
      attenuationDb: gyroUnfiltSpec ? rpDb[p.k] - filtRpDb[p.k] : null,
      residualDb: filtRpDb[p.k] - (percentile(Array.from(filtRpDb.slice(Math.max(1, p.k - 20), p.k + 20)), 50)),
    };
  });

  // ---------------------------------------------------------------- frequency response
  report('Frequency response', 0.8);
  const frNfft = nextPow2(Math.round(fs)); // ~1 Hz bins
  const fr = [0, 1, 2].map((a) => {
    const r = frequencyResponse(log.setpoint[a], log.gyro[a], segs, fs, frNfft);
    const kMax = r.freq.findIndex((f) => f > 150);
    const cut = (arr) => arr.slice(0, kMax > 0 ? kMax : arr.length);
    return {
      freq: cut(r.freq),
      magDb: cut(r.magDb),
      phaseDeg: cut(r.phaseDeg),
      coherence: cut(r.coherence),
      metrics: frMetrics(r),
    };
  });

  // ---------------------------------------------------------------- flight stats
  report('Flight stats', 0.95);
  const thrSamples = [];
  const cruise = [];
  const stride = Math.max(1, Math.floor(log.n / 50000));
  let maxRate = [0, 0, 0];
  for (let i = 0; i < log.n; i += stride) {
    const t = log.throttle[i];
    thrSamples.push(t);
    const calm = Math.abs(log.setpoint[0][i]) < 30 && Math.abs(log.setpoint[1][i]) < 30;
    if (calm && t > 0.08) cruise.push(t);
    for (let a = 0; a < 3; a++) maxRate[a] = Math.max(maxRate[a], Math.abs(log.setpoint[a][i]));
  }
  const stats = {
    throttleMedian: percentile(thrSamples, 50),
    cruiseThrottle: cruise.length > 100 ? percentile(cruise, 50) : null,
    maxRate,
    flightSeconds: log.duration,
  };

  const isChirp = /CHIRP/i.test(cfg.debugMode);

  report('Done', 1);
  return {
    fs,
    isChirp,
    step,
    noise: {
      nfft,
      freq,
      gyroFiltDb: gyroFiltSpec.map((s) => toDb(s.psd)),
      gyroUnfiltDb: gyroUnfiltSpec ? gyroUnfiltSpec.map((s) => toDb(s.psd)) : null,
      dtermDb: dtermSpec.map((s) => (s ? toDb(s.psd) : null)),
      metrics,
      levels,
      peaks,
      spectrograms: {
        unfiltered: sgUnfilt ? spectrogramDb(sgUnfilt, sgMaxHz) : null,
        filtered: spectrogramDb(sgFilt, sgMaxHz),
        dterm: sgDterm ? spectrogramDb(sgDterm, sgMaxHz) : null,
      },
    },
    fr,
    stats,
  };
}
