import { describe, it, expect } from './runner.js';
import { fft, hann, gaussianSmoothNearest } from '../js/dsp/fft.js';
import { welch, bandRms, findPeaks, toDb, frequencyResponse, frMetrics } from '../js/dsp/spectrum.js';
import { stepMetrics, weightedModeAverage } from '../js/dsp/stepresponse.js';

describe('FFT and windows', () => {
  it('matches a direct DFT', () => {
    const n = 64;
    const re = new Float64Array(n), im = new Float64Array(n);
    const x = [];
    for (let i = 0; i < n; i++) {
      x[i] = Math.sin(i * 0.7) + 0.3 * Math.cos(i * 2.1) + (i % 5) * 0.1;
      re[i] = x[i];
    }
    fft(re, im);
    for (let k = 0; k < n; k++) {
      let sr = 0, si = 0;
      for (let t = 0; t < n; t++) {
        sr += x[t] * Math.cos((2 * Math.PI * k * t) / n);
        si -= x[t] * Math.sin((2 * Math.PI * k * t) / n);
      }
      expect.near(re[k], sr, 1e-9, `re[${k}]`);
      expect.near(im[k], si, 1e-9, `im[${k}]`);
    }
  });

  it('inverse FFT restores the signal', () => {
    const n = 256;
    const re = new Float64Array(n), im = new Float64Array(n);
    for (let i = 0; i < n; i++) re[i] = Math.random();
    const orig = re.slice();
    fft(re, im);
    fft(re, im, true);
    for (let i = 0; i < n; i++) expect.near(re[i], orig[i], 1e-12);
  });

  it('rejects non power of two lengths', () => {
    expect.throws(() => fft(new Float64Array(10), new Float64Array(10)));
  });

  it('builds a symmetric Hann window like numpy.hanning', () => {
    const w = hann(5);
    expect.near(w[0], 0, 1e-12);
    expect.near(w[2], 1, 1e-12);
    expect.near(w[1], 0.5, 1e-12);
  });

  it('gaussian smoothing keeps the total', () => {
    const d = new Float64Array(101);
    d[50] = 1;
    const s = gaussianSmoothNearest(d, 4);
    const total = s.reduce((a, b) => a + b, 0);
    expect.near(total, 1, 1e-9);
  });
});

describe('Spectra', () => {
  const fs = 2000;
  const n = fs * 10;
  const seg = [{ start: 0, end: n }];

  it('Welch finds a sine at the right frequency with the right RMS', () => {
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = 10 * Math.sin((2 * Math.PI * 185 * i) / fs);
    const s = welch(x, seg, fs, 512);
    let best = 0;
    for (let k = 1; k < s.psd.length; k++) if (s.psd[k] > s.psd[best]) best = k;
    expect.near(s.freq[best], 185, s.df, 'peak frequency');
    // RMS of a 10 amplitude sine is 7.07
    expect.near(bandRms(s, 100, 300), 10 / Math.SQRT2, 0.3, 'band RMS');
  });

  it('finds resonance peaks above the floor', () => {
    const x = new Float32Array(n);
    let seed = 1;
    const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    for (let i = 0; i < n; i++) x[i] = r() * 2 + 4 * Math.sin((2 * Math.PI * 240 * i) / fs) + 3 * Math.sin((2 * Math.PI * 420 * i) / fs);
    const s = welch(x, seg, fs, 512);
    const peaks = findPeaks(s.freq, toDb(s.psd), { fMin: 60, fMax: 950 });
    const freqs = peaks.map((p) => Math.round(p.freq));
    expect.ok(peaks.some((p) => Math.abs(p.freq - 240) < 6), `240 Hz peak in ${freqs}`);
    expect.ok(peaks.some((p) => Math.abs(p.freq - 420) < 6), `420 Hz peak in ${freqs}`);
  });

  it('frequency response of a pure delay is flat with linear phase', () => {
    const x = new Float32Array(n);
    const y = new Float32Array(n);
    let seed = 3;
    const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    let lp = 0;
    for (let i = 0; i < n; i++) {
      lp += (r() * 100 - lp) * 0.2;
      x[i] = lp;
    }
    const delay = 8; // 4 ms at 2 kHz
    for (let i = delay; i < n; i++) y[i] = x[i - delay];
    const fr = frequencyResponse(x, y, seg, fs, 2048);
    const m = frMetrics(fr);
    expect.ok(m.valid);
    expect.near(m.peakDb, 0, 0.5, 'flat magnitude');
    expect.near(m.delayMs, 4, 0.3, 'delay from phase slope');
  });
});

describe('Step response maths', () => {
  it('measures overshoot, rise and settling on an ideal second-order step', () => {
    const fs = 2000;
    const zeta = 0.5;
    const wn = 2 * Math.PI * 15;
    const len = fs / 2;
    const resp = new Float64Array(len);
    const wd = wn * Math.sqrt(1 - zeta * zeta);
    for (let i = 0; i < len; i++) {
      const t = i / fs;
      resp[i] = 1 - Math.exp(-zeta * wn * t) * (Math.cos(wd * t) + (zeta / Math.sqrt(1 - zeta * zeta)) * Math.sin(wd * t));
    }
    const m = stepMetrics(resp, fs);
    expect.near(m.overshootPct, 16.3, 0.3, 'overshoot');
    expect.near(m.peakMs, (Math.PI / wd) * 1000, 1, 'peak time');
    expect.ok(m.riseMs > 5 && m.riseMs < 30, `rise ${m.riseMs}`);
    expect.near(m.steady, 1, 0.01, 'steady');
  });

  it('weighted mode average picks the common curve, not the outlier', () => {
    const len = 100;
    const good = Float64Array.from({ length: len }, (_, i) => Math.min(1, i / 30));
    const responses = [];
    for (let k = 0; k < 20; k++) responses.push(Float64Array.from(good, (v) => v + (k % 3 - 1) * 0.01));
    responses.push(Float64Array.from({ length: len }, () => 2.8)); // crash-like junk
    const avg = weightedModeAverage(responses, responses.map(() => 1));
    expect.near(avg[60], 1, 0.03, 'mode at steady state');
    expect.near(avg[15], 0.5, 0.03, 'mode during rise');
  });
});
