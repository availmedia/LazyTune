import { describe, it, expect } from './runner.js';
import { writeLog } from './bbl-writer.js';
import { simulateFlight, theoreticalOvershootPct } from './sim.js';
import { buildFlightLog, findLogs } from '../js/blackbox/flightlog.js';
import { analyzeLog } from '../js/analysis/analyze.js';
import { buildRecommendations } from '../js/engine/rules.js';
import { validate } from '../js/engine/validator.js';

function pipeline(simOpts, writeOpts = {}) {
  const sim = simulateFlight(simOpts);
  const bytes = writeLog(sim.frames, { headers: sim.headers, iInterval: Math.round(32 * (simOpts.fs ?? 2000) / 1000), pInterval: 1, ...writeOpts });
  const log = buildFlightLog(bytes, findLogs(bytes)[0]);
  const analysis = analyzeLog(log);
  return { sim, bytes, log, analysis };
}

const cache = {};
function get(name, opts) {
  if (!cache[name]) cache[name] = pipeline(opts);
  return cache[name];
}

const UNDERDAMPED = {
  seed: 3,
  seconds: 45,
  axes: [
    { wnHz: 11, zeta: 0.4, delayMs: 3 },
    { wnHz: 11, zeta: 0.4, delayMs: 3 },
    { wnHz: 8, zeta: 0.8, delayMs: 4 },
  ],
};

describe('End to end: simulated flights', () => {
  it('recovers the step response overshoot of a known underdamped quad', () => {
    const { analysis } = get('under', UNDERDAMPED);
    const m = analysis.step.axes[0].all.metrics;
    const truth = theoreticalOvershootPct(0.4); // 25.4 %
    console.log('underdamped roll metrics', m, 'used', analysis.step.axes[0].all.used, 'theory', truth);
    expect.ok(analysis.step.axes[0].all.used >= 50, `windows used ${analysis.step.axes[0].all.used}`);
    expect.near(m.overshootPct, truth, 6, 'overshoot vs theory');
    expect.near(m.steady, 1, 0.08, 'steady state');
  });

  it('recovers a well damped quad as near-zero overshoot', () => {
    const { analysis } = get('damped', { ...UNDERDAMPED, seed: 5, axes: [{ wnHz: 12, zeta: 0.95, delayMs: 3 }, { wnHz: 12, zeta: 0.95, delayMs: 3 }, { wnHz: 8, zeta: 0.9, delayMs: 4 }] });
    const m = analysis.step.axes[0].all.metrics;
    console.log('damped roll metrics', m);
    expect.ok(m.overshootPct < 4, `overshoot ${m.overshootPct}`);
  });

  it('finds the 185 Hz frame resonance and labels it as frame', () => {
    const { analysis } = get('under', UNDERDAMPED);
    const peaks = analysis.noise.peaks;
    console.log('peaks', peaks);
    const frame = peaks.find((p) => Math.abs(p.freq - 185) < 8);
    expect.ok(frame, `185 Hz peak in ${peaks.map((p) => Math.round(p.freq))}`);
    expect.equal(frame.kind, 'frame');
  });

  it('underdamped quad gets more D, all inside the safety rules', () => {
    const { log, analysis } = get('under', UNDERDAMPED);
    const { ctx, recs } = buildRecommendations(log, analysis, { style: 'freestyle', size: '5', motorTemp: 'cool', linkRateHz: 500 });
    const enabled = recs.filter((r) => r.kind === 'change' && r.defaultOn).map((r) => r.id);
    const v = validate(recs, ctx, enabled);
    const names = recs.filter((r) => enabled.includes(r.id) && v.result.get(r.id).status !== 'blocked').flatMap((r) => r.changes.map((c) => `${c.name}=${c.to}`));
    console.log('recs', recs.map((r) => r.title), names);
    expect.ok(names.some((n) => n.startsWith('simplified_d_gain=1')), `D slider up in ${names}`);
    for (let a = 0; a < 3; a++) {
      const before = log.config.axes[a];
      const after = v.predicted[a];
      expect.ok(Math.abs(after.P - before.P) / before.P <= 0.106, 'P within cap');
      if (before.D) expect.ok(Math.abs(after.D - before.D) / before.D <= 0.106, 'D within cap');
    }
  });

  it('sluggish quad gets more P', () => {
    const { log, analysis } = get('slow', { seed: 9, seconds: 45, axes: [{ wnHz: 5, zeta: 1.0, delayMs: 4 }, { wnHz: 5, zeta: 1.0, delayMs: 4 }, { wnHz: 5, zeta: 1, delayMs: 4 }] });
    const m = analysis.step.axes[0].all.metrics;
    console.log('slow roll metrics', m);
    const { recs } = buildRecommendations(log, analysis, { style: 'freestyle', size: '5', motorTemp: 'cool' });
    const names = recs.flatMap((r) => r.changes.map((c) => `${c.name}=${c.to}`));
    expect.ok(names.includes('simplified_pi_gain=105'), `P up in ${names}`);
  });

  it('4 kHz high resolution logs are decimated and still analysed', () => {
    const { analysis, log } = pipeline({ ...UNDERDAMPED, fs: 4000, seconds: 25, highRes: true, seed: 4 });
    expect.equal(log.rateHz, 4000);
    expect.equal(analysis.step.fs, 2000, 'step response runs at 2 kHz');
    const m = analysis.step.axes[0].all.metrics;
    expect.near(m.overshootPct, theoreticalOvershootPct(0.4), 7, 'overshoot');
    expect.ok(analysis.noise.freq[analysis.noise.freq.length - 1] >= 1999, 'spectrum reaches 2 kHz Nyquist');
  });

  it('runs through the real Web Worker and posts a cloneable result', async () => {
    const sim = simulateFlight({ ...UNDERDAMPED, seconds: 20, seed: 12 });
    const bytes = writeLog(sim.frames, { headers: sim.headers, iInterval: 64 });
    const worker = new Worker(new URL('../js/worker.js', import.meta.url), { type: 'module' });
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('worker timeout')), 60000);
      worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'logs') worker.postMessage({ type: 'analyze', index: 0 });
        if (m.type === 'result') {
          clearTimeout(timer);
          resolve(m);
        }
        if (m.type === 'error') {
          clearTimeout(timer);
          reject(new Error(m.message));
        }
      };
      worker.onerror = (e) => reject(new Error(e.message));
      const buf = bytes.buffer.slice(0);
      worker.postMessage({ type: 'load', buffer: buf }, [buf]);
    });
    worker.terminate();
    expect.equal(result.summary.config.craftName, 'TESTQUAD');
    expect.ok(result.analysis.step.axes[0].all.metrics, 'step metrics');
    expect.ok(result.overview.t.length > 100, 'overview traces');
    expect.equal(result.summary.rx.hz, 500, 'link rate from header');
  });

  it('worker reports a friendly error for a non-log file', async () => {
    const worker = new Worker(new URL('../js/worker.js', import.meta.url), { type: 'module' });
    const msg = await new Promise((resolve) => {
      worker.onmessage = (e) => resolve(e.data);
      const buf = new TextEncoder().encode('not a log at all').buffer;
      worker.postMessage({ type: 'load', buffer: buf }, [buf]);
    });
    worker.terminate();
    expect.equal(msg.type, 'error');
    expect.ok(/No Betaflight blackbox log/.test(msg.message));
  });
});
