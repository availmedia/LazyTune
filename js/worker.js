// Runs decoding and analysis off the main thread.

import { findLogs, parseHeader } from './blackbox/decoder.js';
import { buildFlightLog, readConfig } from './blackbox/flightlog.js';
import { analyzeLog } from './analysis/analyze.js';

let bytes = null;
let logs = [];

function overviewTraces(log, maxPoints = 3000) {
  const step = Math.max(1, Math.floor(log.n / maxPoints));
  const count = Math.floor(log.n / step);
  const t = new Float32Array(count);
  const thr = new Float32Array(count);
  const sp = [new Float32Array(count), new Float32Array(count), new Float32Array(count)];
  const gy = [new Float32Array(count), new Float32Array(count), new Float32Array(count)];
  for (let k = 0; k < count; k++) {
    const i = k * step;
    t[k] = log.time[i];
    // Keep the extremes of each block visible.
    let thrMax = 0;
    const spPick = [0, 0, 0];
    const gyPick = [0, 0, 0];
    for (let j = i; j < Math.min(log.n, i + step); j++) {
      thrMax = Math.max(thrMax, log.throttle[j]);
      for (let a = 0; a < 3; a++) {
        if (Math.abs(log.setpoint[a][j]) > Math.abs(spPick[a])) spPick[a] = log.setpoint[a][j];
        if (Math.abs(log.gyro[a][j]) > Math.abs(gyPick[a])) gyPick[a] = log.gyro[a][j];
      }
    }
    thr[k] = thrMax;
    for (let a = 0; a < 3; a++) {
      sp[a][k] = spPick[a];
      gy[a][k] = gyPick[a];
    }
  }
  return { t, throttle: thr, setpoint: sp, gyro: gy };
}

self.onmessage = (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'load') {
      bytes = new Uint8Array(msg.buffer);
      logs = findLogs(bytes);
      if (!logs.length) {
        throw new Error('No Betaflight blackbox log found in this file. Make sure it is a .BBL or .BFL file straight off the flight controller or SD card.');
      }
      const list = logs.map((range, index) => {
        try {
          const { headers } = parseHeader(bytes, range.start, range.end);
          const cfg = readConfig(headers);
          return { index, bytes: range.end - range.start, firmware: cfg.firmware.text, craft: cfg.craftName, logStart: cfg.logStart };
        } catch (err) {
          return { index, bytes: range.end - range.start, error: err.message };
        }
      });
      self.postMessage({ type: 'logs', list });
    } else if (msg.type === 'analyze') {
      const range = logs[msg.index];
      if (!range) throw new Error('That log index does not exist.');
      const log = buildFlightLog(bytes, range, (f) => self.postMessage({ type: 'progress', stage: 'Decoding', frac: f * 0.5 }));
      const analysis = analyzeLog(log, {
        onProgress: (stage, f) => self.postMessage({ type: 'progress', stage, frac: 0.5 + f * 0.5 }),
      });
      const summary = {
        headers: log.headers,
        config: log.config,
        warnings: log.warnings,
        stats: log.stats,
        n: log.n,
        rateHz: log.rateHz,
        duration: log.duration,
        segments: log.segments.length,
        fieldNames: log.fieldNames,
        setpointSource: log.setpointSource,
        unfiltSource: log.unfiltSource,
        hasERpm: !!log.motorHz,
        motorCount: log.motors.length,
        rx: log.rx,
        events: log.events.length,
        disarms: log.events.filter((ev) => ev.type === 15).length,
      };
      self.postMessage({ type: 'result', index: msg.index, summary, analysis, overview: overviewTraces(log) });
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
  }
};
