// Checks against real flight logs placed in /logs (kept out of git). Each test skips with a
// note when its file is missing, so the suite still runs on a fresh checkout.
import { describe, it, expect } from './runner.js';
import { findLogs, buildFlightLog, snapRxRate } from '../js/blackbox/flightlog.js';
import { decodeLog } from '../js/blackbox/decoder.js';
import { analyzeLog } from '../js/analysis/analyze.js';
import { buildRecommendations, targetSampleRate } from '../js/engine/rules.js';
import { validate } from '../js/engine/validator.js';

async function load(name) {
  try {
    const r = await fetch(`../logs/${name}`, { cache: 'no-store' });
    if (!r.ok) return null;
    return new Uint8Array(await r.arrayBuffer());
  } catch {
    return null;
  }
}

describe('Real logs (logs/ folder)', () => {
  it('GEPRC F722, Betaflight 4.5.1: every log in the flash dump decodes cleanly', async () => {
    const buf = await load('real1.BBL');
    if (!buf) return console.log('logs/real1.BBL not present, skipped');
    const logs = findLogs(buf);
    expect.equal(logs.length, 8, 'logs in the dump');
    logs.forEach((l, i) => {
      const d = decodeLog(buf, l.start, l.end);
      const last = i === logs.length - 1;
      // The last log was still being written when the flash was read, so one cut frame is expected.
      expect.ok(d.stats.corruptFrames <= (last ? 1 : 0), `log ${i + 1} corrupt frames ${d.stats.corruptFrames}`);
      expect.equal(d.stats.desyncs, 0, `log ${i + 1} desyncs`);
      const it = d.fields.loopIteration;
      for (let k = 1; k < d.frameCount; k++) if (it[k] - it[k - 1] !== 4) throw new Error(`log ${i + 1}: iteration step ${it[k] - it[k - 1]} at frame ${k}`);
    });
  });

  it('GEPRC F722: the flight log makes physical sense', async () => {
    const buf = await load('real1.BBL');
    if (!buf) return console.log('logs/real1.BBL not present, skipped');
    const range = findLogs(buf)[7];
    const log = buildFlightLog(buf, range);
    expect.equal(log.config.craftName, 'Vapor-D6');
    expect.equal(log.config.firmware.text, 'Betaflight 4.5.1');
    expect.between(log.duration, 41, 42);
    expect.between(log.rateHz, 990, 1030);
    expect.equal(log.rx.hz, 500, 'link rate snapped to 500 Hz');
    // 6S pack: vbatLatest is in 0.01 V
    const d = decodeLog(buf, range.start, range.end);
    let vmin = Infinity, vmax = 0;
    for (const v of d.fields.vbatLatest) {
      vmin = Math.min(vmin, v);
      vmax = Math.max(vmax, v);
    }
    expect.between(vmin / 100, 19.8, 25.2, 'min voltage is 6S');
    expect.between(vmax / 100, 19.8, 25.2, 'max voltage is 6S');
    // The quad followed the sticks: setpoint and gyro strongly correlated on roll.
    const n = log.n;
    const a = log.setpoint[0], b = log.gyro[0];
    let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let sab = 0, saa = 0, sbb = 0;
    for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; sab += x * y; saa += x * x; sbb += y * y; }
    expect.ok(sab / Math.sqrt(saa * sbb) > 0.97, 'roll setpoint vs gyro correlation');
    // Motors stay inside the logged output range.
    for (const m of log.motors) for (let i = 0; i < n; i += 50) expect.between(m[i], -0.001, 1.001);
  });

  it('GEPRC F722: analysis runs and the step response is usable', async () => {
    const buf = await load('real1.BBL');
    if (!buf) return console.log('logs/real1.BBL not present, skipped');
    const log = buildFlightLog(buf, findLogs(buf)[7]);
    const a = analyzeLog(log);
    for (const ax of [0, 1]) {
      const g = a.step.axes[ax].all;
      expect.ok(g.used >= 30, `axis ${ax} windows ${g.used}`);
      expect.between(g.metrics.overshootPct, 0, 40);
      expect.between(g.metrics.riseMs, 5, 80);
    }
  });

  it('GEPRC F722: offers to switch logging from 1 kHz to 2 kHz, and the change passes the validator', async () => {
    const buf = await load('real1.BBL');
    if (!buf) return console.log('logs/real1.BBL not present, skipped');
    const log = buildFlightLog(buf, findLogs(buf)[7]);
    // Header: looptime 125 (8 kHz gyro), pid_process_denom 2, P interval 4 -> 4 kHz PID, 1 kHz log
    expect.equal(log.config.pidRateHz, 4000);
    expect.equal(log.config.blackboxSampleRate, '1/4');
    const { ctx, recs } = buildRecommendations(log, analyzeLog(log), { style: 'freestyle', size: '6', motorTemp: 'cool', linkRateHz: null });
    const r = recs.find((x) => x.changes.some((c) => c.name === 'blackbox_sample_rate'));
    expect.ok(r, 'logging rate change offered');
    expect.equal(r.kind, 'change');
    expect.ok(r.defaultOn);
    const c = r.changes[0];
    expect.equal(c.from, '1/4');
    expect.equal(c.to, '1/2');
    expect.ok(/2 kHz/.test(r.title), r.title);
    expect.ok(validate(recs, ctx, [r.id]).result.get(r.id).status !== 'blocked', 'not blocked');
    // Same 4 kHz loop picked as a whoop size: logs every loop (4 kHz)
    const w = buildRecommendations(log, analyzeLog(log), { style: 'freestyle', size: 'whoop65', motorTemp: 'cool', linkRateHz: null }).recs
      .flatMap((x) => x.changes).find((c) => c.name === 'blackbox_sample_rate');
    expect.equal(w?.to, '1/1');
  });

  it('picks the slowest sample rate that still logs at 2 kHz', () => {
    expect.equal(targetSampleRate(8000), '1/4');
    expect.equal(targetSampleRate(4000), '1/2');
    expect.equal(targetSampleRate(3200), '1/1', 'BMI270 at 3.2 kHz logs every loop');
    expect.equal(targetSampleRate(6400), '1/2');
    expect.equal(targetSampleRate(2000), '1/1');
    expect.equal(targetSampleRate(1000), null, 'a 1 kHz loop cannot log at 2 kHz');
    expect.equal(targetSampleRate(undefined), null);
  });

  it('link rate snapping', () => {
    expect.equal(snapRxRate(502), 500);
    expect.equal(snapRxRate(248), 250);
    expect.equal(snapRxRate(149), 150);
    expect.equal(snapRxRate(420), 420);
  });
});
