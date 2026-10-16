import { describe, it, expect } from './runner.js';
import { writeLog, standardFields, concatBytes } from './bbl-writer.js';
import { decodeLog, findLogs, parseHeader, ENC, PRED } from '../js/blackbox/decoder.js';
import { buildFlightLog, readConfig, parseFirmware, compareVersion } from '../js/blackbox/flightlog.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Random walk frames whose step sizes cover every encoding size class. */
function randomFrames(count, fields, seed = 7) {
  const r = rng(seed);
  const scales = [0, 1, 3, 7, 20, 100, 1000, 40000, 3000000];
  const state = {};
  for (const f of fields) state[f.name] = 0;
  state['motor[0]'] = 1000;
  const frames = [];
  let time = 5000000;
  for (let i = 0; i < count; i++) {
    time += 500 + Math.floor(r() * 3) - 1; // jittery 2 kHz
    const fr = { loopIteration: i, time };
    for (const f of fields) {
      if (f.name === 'loopIteration' || f.name === 'time') continue;
      const scale = scales[Math.floor(r() * scales.length)];
      let v = state[f.name] + Math.round((r() * 2 - 1) * scale);
      if (/^motor|^eRPM|vbat|rssi/.test(f.name)) v = Math.max(0, Math.min(f.name.startsWith('eRPM') ? 60000 : 2047, v));
      if (/^vbat/.test(f.name)) v = Math.max(0, Math.min(4000, v));
      // TAG8_4S16 carries 16-bit deltas, which the firmware never exceeds for these fields.
      if (/^rcCommand|^setpoint/.test(f.name)) v = Math.max(-15000, Math.min(15000, v));
      state[f.name] = v;
      fr[f.name] = v;
    }
    frames.push(fr);
  }
  return frames;
}

function decodeAll(bytes) {
  const logs = findLogs(bytes);
  return logs.map((l) => decodeLog(bytes, l.start, l.end));
}

function assertFramesMatch(decoded, frames, fields, label = '') {
  const iter = decoded.fields.loopIteration;
  const byIter = new Map(frames.map((f) => [f.loopIteration, f]));
  for (let k = 0; k < decoded.frameCount; k++) {
    const src = byIter.get(iter[k]);
    expect.ok(src, `${label} decoded an iteration (${iter[k]}) that was never written`);
    for (const f of fields) {
      const col = decoded.fields[f.name];
      if (!col) continue;
      if (col[k] !== (src[f.name] | 0)) {
        throw new Error(`${label} frame ${k} (iter ${iter[k]}) field ${f.name}: expected ${src[f.name]}, got ${col[k]}`);
      }
    }
  }
}

describe('Blackbox decoder', () => {
  it('round-trips every field across all encoding size classes', () => {
    const fields = standardFields({ motors: 4, erpm: true, debug: 8 });
    const frames = randomFrames(3000, fields);
    const bytes = writeLog(frames, { fields });
    const [d] = decodeAll(bytes);
    expect.equal(d.frameCount, frames.length, 'frame count');
    expect.equal(d.stats.corruptFrames, 0, 'corrupt frames');
    assertFramesMatch(d, frames, fields);
  });

  it('handles P interval > 1 (skipped iterations) with correct loopIteration', () => {
    const fields = standardFields();
    const frames = randomFrames(2048, fields, 11);
    const bytes = writeLog(frames, { fields, iInterval: 64, pInterval: 4 });
    const [d] = decodeAll(bytes);
    const expected = frames.filter((f) => (f.loopIteration % 64) % 4 === 0);
    expect.equal(d.frameCount, expected.length, 'logged frame count');
    assertFramesMatch(d, frames, fields);
    expect.arrayEqual(Array.from(d.fields.loopIteration.slice(0, 5)), [0, 4, 8, 12, 16], 'iterations');
  });

  it('decodes the 2/5-5-4/8-7-7/32 bit TAG2_3SVARIABLE layouts from the firmware encoder', () => {
    const fields = standardFields();
    for (const f of fields) if (f.name.startsWith('accSmooth')) f.pe = ENC.TAG2_3SVARIABLE;
    const frames = randomFrames(2500, fields, 99);
    const bytes = writeLog(frames, { fields });
    const [d] = decodeAll(bytes);
    expect.equal(d.frameCount, frames.length);
    assertFramesMatch(d, frames, fields);
  });

  it('finds and decodes several logs in one flash dump', () => {
    const fields = standardFields();
    const a = writeLog(randomFrames(500, fields, 1), { fields });
    const b = writeLog(randomFrames(800, fields, 2), { fields });
    const bytes = concatBytes(a, b);
    const logs = findLogs(bytes);
    expect.equal(logs.length, 2, 'log count');
    const ds = decodeAll(bytes);
    expect.equal(ds[0].frameCount, 500);
    expect.equal(ds[1].frameCount, 800);
  });

  it('recovers from corrupt bytes without inventing values', () => {
    const fields = standardFields();
    const frames = randomFrames(4000, fields, 5);
    const clean = writeLog(frames, { fields });
    const bytes = clean.slice();
    const r = rng(42);
    const dataStart = parseHeader(bytes, 0, bytes.length).dataStart;
    // Smash 40 random bytes in the data section
    for (let k = 0; k < 40; k++) {
      const pos = dataStart + 100 + Math.floor(r() * (bytes.length - dataStart - 200));
      bytes[pos] = Math.floor(r() * 256);
    }
    const [d] = decodeAll(bytes);
    expect.ok(d.frameCount > frames.length * 0.5, `kept most frames (${d.frameCount})`);
    // Every frame that made it through must be exactly right, or at least time/iteration consistent.
    const iter = d.fields.loopIteration;
    let mismatched = 0;
    const byIter = new Map(frames.map((f) => [f.loopIteration, f]));
    for (let k = 0; k < d.frameCount; k++) {
      const src = byIter.get(iter[k]);
      if (!src || d.fields['gyroADC[0]'][k] !== src['gyroADC[0]']) mismatched++;
    }
    // A byte flip inside a value that still decodes to a legal frame cannot be detected by any
    // decoder (the format has no checksums), so allow a tiny fraction.
    expect.ok(mismatched <= d.frameCount * 0.02, `mismatched ${mismatched} of ${d.frameCount}`);
  });

  it('survives a truncated file with no end-of-log marker', () => {
    const fields = standardFields();
    const frames = randomFrames(1000, fields, 3);
    const bytes = writeLog(frames, { fields, endEvent: false });
    const cut = bytes.slice(0, bytes.length - 37);
    const [d] = decodeAll(cut);
    expect.ok(d.frameCount >= 990 && d.frameCount < 1000, `frames ${d.frameCount}`);
    assertFramesMatch(d, frames, fields);
  });

  it('accepts a logging-resume jump', () => {
    const fields = standardFields();
    const frames = randomFrames(1000, fields, 8);
    // Second half jumps forward 20 s and 40000 iterations (as after a blackbox pause switch).
    for (let i = 500; i < 1000; i++) {
      frames[i].loopIteration += 40000 - 4; // keep it a multiple of 32 at the resume point
      frames[i].time += 20000000;
    }
    frames[500].forceI = true;
    const resumeIter = frames[500].loopIteration;
    const resumeTime = frames[500].time;
    const vb = (v) => {
      const out = [];
      v >>>= 0;
      while (v > 127) {
        out.push((v | 0x80) & 0xff);
        v >>>= 7;
      }
      out.push(v);
      return out;
    };
    const bytes = writeLog(frames, { fields, events: [{ beforeFrame: 500, bytes: [14, ...vb(resumeIter), ...vb(resumeTime)], resetHistory: true }] });
    const [d] = decodeAll(bytes);
    expect.equal(d.frameCount, 1000);
    expect.equal(d.events.filter((e) => e.type === 14).length, 1, 'resume event');
  });

  it('decodes motors below the output low point (negative unsigned delta)', () => {
    const fields = standardFields();
    const frames = randomFrames(200, fields, 4);
    for (const f of frames) {
      f['motor[0]'] = 0;
      f['motor[1]'] = 0;
    }
    const bytes = writeLog(frames, { fields, motorLow: 48 });
    const [d] = decodeAll(bytes);
    expect.equal(d.fields['motor[0]'][0], 0, 'motor 0 in I frame');
    expect.equal(d.fields['motor[1]'][50], 0, 'motor 1 in P frame');
  });

  it('gives a clear error for a file that is not a blackbox log', () => {
    const junk = new TextEncoder().encode('hello world, definitely not a blackbox log');
    expect.equal(findLogs(junk).length, 0);
    const broken = new TextEncoder().encode('H Product:Blackbox flight data recorder by Nicholas Sherlock\nH Data version:2\nI');
    expect.throws(() => parseHeader(broken, 0, broken.length));
  });
});

describe('Flight log conversion', () => {
  it('unwraps the uint32 microsecond clock and scales high resolution data', () => {
    const fields = standardFields();
    const frames = randomFrames(4000, fields, 21);
    // Start 1 s before the 2^32 us wrap (71.6 minutes of uptime).
    let t = 4294967296 - 1000000;
    for (const f of frames) {
      f.time = t >>> 0;
      t += 500;
      f['gyroADC[0]'] = 1234; // with high_resolution this is 123.4 deg/s
      f['setpoint[3]'] = 500;
    }
    const bytes = writeLog(frames, { fields, headers: { blackbox_high_resolution: '1' } });
    const log = buildFlightLog(bytes, findLogs(bytes)[0]);
    expect.near(log.duration, (frames.length - 1) * 0.0005, 1e-6, 'duration across the wrap');
    expect.equal(log.segments.length, 1, 'no false gap at the wrap');
    expect.near(log.gyro[0][10], 123.4, 1e-4, 'high resolution gyro');
    expect.near(log.throttle[10], 0.5, 1e-9, 'throttle from setpoint[3]');
    expect.equal(log.rateHz, 2000);
  });

  it('reads 4.3 to 4.5 vs 2025.12 dynamic D headers correctly', () => {
    const old = readConfig({ 'Firmware revision': 'Betaflight 4.5.1 (abc) STM32F7X2', rollPID: '45,80,40', pitchPID: '47,84,46', yawPID: '45,80,0', d_min: '30,34,0' });
    expect.equal(old.dScheme, 'd_min');
    expect.equal(old.axes[0].baseD, 30);
    expect.equal(old.axes[0].peakD, 40);
    const neu = readConfig({ 'Firmware revision': 'Betaflight 2025.12.1 (abc) STM32H743', rollPID: '45,80,30', pitchPID: '47,84,34', yawPID: '45,80,0', d_max: '40,46,0' });
    expect.equal(neu.dScheme, 'd_max');
    expect.equal(neu.axes[0].baseD, 30);
    expect.equal(neu.axes[0].peakD, 40);
    expect.equal(neu.firmware.major, 2025);
    expect.ok(compareVersion(neu.firmware, 4, 3) > 0, '2025.12 is newer than 4.3');
  });

  it('parses firmware strings', () => {
    expect.equal(parseFirmware('Betaflight 4.3.0 (8d4f005) STM32F405').text, 'Betaflight 4.3.0');
    expect.equal(parseFirmware('Betaflight 2026.6.0 (abc) X').major, 2026);
    expect.equal(parseFirmware('INAV 7.1.0').name, 'INAV');
    expect.equal(parseFirmware(undefined).name, 'Unknown');
  });

  it('converts eRPM to motor frequency', () => {
    const fields = standardFields();
    const frames = randomFrames(300, fields, 31);
    for (const f of frames) for (let m = 0; m < 4; m++) f[`eRPM[${m}]`] = 420; // 42000 eRPM
    const bytes = writeLog(frames, { fields, headers: { motor_poles: '14' } });
    const log = buildFlightLog(bytes, findLogs(bytes)[0]);
    // 42000 eRPM / 7 pole pairs = 6000 RPM = 100 Hz
    expect.near(log.motorHz[0][5], 100, 1e-6);
  });

  it('flags firmware older than 4.3', () => {
    const fields = standardFields();
    const bytes = writeLog(randomFrames(300, fields, 12), { fields, headers: { 'Firmware revision': 'Betaflight 4.2.11 (abc) X' } });
    const log = buildFlightLog(bytes, findLogs(bytes)[0]);
    expect.ok(log.warnings.some((w) => w.level === 'error' && /older than 4.3/.test(w.text)));
  });

  it('keeps PRED constants in sync with the firmware enum', () => {
    expect.equal(PRED.MINMOTOR, 11);
    expect.equal(PRED.LAST_MAIN_FRAME_TIME, 10);
    expect.equal(ENC.TAG2_3SVARIABLE, 10);
    expect.equal(ENC.NULL, 9);
  });
});
