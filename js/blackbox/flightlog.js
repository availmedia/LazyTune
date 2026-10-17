// Turns a decoded log into physical units and a tidy config summary.
//
// Unit notes (from Betaflight blackbox.c loadMainState):
//   gyroADC / gyroUnfilt / setpoint[0..2] are deg/s, multiplied by 10 when blackbox_high_resolution is on.
//   setpoint[3] is the mixer throttle times 1000 (0..1000).
//   rcCommand is -1..1 times rc_command_scale (newer firmware) or the classic +-500 / 1000..2000 (older).
//   eRPM is eRPM / 100.

import { decodeLog, findLogs } from './decoder.js';

export { findLogs };

/** Parses "Betaflight 4.5.1 (abc) TARGET" or "Betaflight 2025.12.1 (...)". */
export function parseFirmware(revision) {
  const m = /(Betaflight|Cleanflight|Butterflight|INAV|EmuFlight)\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(revision ?? '');
  if (!m) return { name: 'Unknown', major: 0, minor: 0, patch: 0, text: revision ?? 'unknown' };
  return {
    name: m[1],
    major: parseInt(m[2], 10),
    minor: parseInt(m[3], 10),
    patch: m[4] ? parseInt(m[4], 10) : 0,
    text: `${m[1]} ${m[2]}.${m[3]}${m[4] ? '.' + m[4] : ''}`,
  };
}

/** Returns <0, 0, >0 like a comparator. */
export function compareVersion(fw, major, minor = 0, patch = 0) {
  if (fw.major !== major) return fw.major - major;
  if (fw.minor !== minor) return fw.minor - minor;
  return fw.patch - patch;
}

const csv = (v) => (v === undefined ? undefined : v.split(',').map((x) => parseInt(x, 10)));
const int = (v) => (v === undefined || v === '' ? undefined : parseInt(v, 10));

/** Header aliases between firmware generations. First name found wins. */
function pick(headers, ...names) {
  for (const n of names) if (headers[n] !== undefined) return { name: n, value: headers[n] };
  return undefined;
}

/** Builds the config summary the rule engine and UI read from. */
export function readConfig(headers) {
  const fw = parseFirmware(headers['Firmware revision']);
  const roll = csv(headers.rollPID) ?? [];
  const pitch = csv(headers.pitchPID) ?? [];
  const yaw = csv(headers.yawPID) ?? [];
  const ff = csv(headers.ff_weight) ?? [];

  // Dynamic D. In 4.3 to 4.5 the header has d_min (the base) and the PID D is the max.
  // From 2025.12 the PID D is the base and d_max is the peak.
  let dScheme = 'none';
  let dExtra = [];
  if (headers.d_min !== undefined) {
    dScheme = 'd_min';
    dExtra = csv(headers.d_min);
  } else if (headers.d_max !== undefined) {
    dScheme = 'd_max';
    dExtra = csv(headers.d_max);
  }

  const axes = [roll, pitch, yaw].map((pid, axis) => {
    const D = pid[2] ?? 0;
    const extra = dExtra[axis] ?? 0;
    let baseD = D;
    let peakD = D;
    if (dScheme === 'd_min' && extra > 0 && extra < D) {
      baseD = extra;
      peakD = D;
    } else if (dScheme === 'd_max' && extra > D) {
      baseD = D;
      peakD = extra;
    }
    return { P: pid[0] ?? 0, I: pid[1] ?? 0, D, F: ff[axis] ?? 0, baseD, peakD, dExtra: extra };
  });

  const looptimeUs = int(headers.looptime);
  const pidDenom = int(headers.pid_process_denom) ?? 1;
  const pidRateHz = looptimeUs ? Math.round(1e6 / (looptimeUs * pidDenom)) : undefined;
  // 4.3+ writes "P interval" as 1 << blackbox_sample_rate (blackbox.c), so 4 means "1/4".
  // Older "num/denom" headers are not mapped.
  const pInterval = /^\d+$/.test(String(headers['P interval'] ?? '').trim()) ? int(headers['P interval']) : undefined;
  const blackboxSampleRate = [1, 2, 4, 8, 16].includes(pInterval) ? `1/${pInterval}` : undefined;

  const gyroLpf1Dyn = csv(pick(headers, 'gyro_lpf1_dyn_hz', 'gyro_lowpass_dyn_hz')?.value);
  const dtermLpf1Dyn = csv(pick(headers, 'dterm_lpf1_dyn_hz', 'dterm_lowpass_dyn_hz')?.value);

  const rcSmoothingAuto = pick(headers, 'rc_smoothing_auto_factor', 'rc_smoothing_auto_factor_rpy', 'rc_smoothing_auto_factor_setpoint');
  const ffJitter = pick(headers, 'feedforward_jitter_factor', 'ff_jitter_factor');
  const ffSmooth = pick(headers, 'feedforward_smooth_factor', 'ff_smooth_factor');
  const ffAveraging = pick(headers, 'feedforward_averaging', 'ff_averaging');
  const ffBoost = pick(headers, 'feedforward_boost', 'ff_boost');
  const dynIdle = pick(headers, 'dyn_idle_min_rpm', 'dynamic_idle_min_rpm');
  const rpmMin = pick(headers, 'rpm_filter_min_hz', 'gyro_rpm_notch_min');
  const rpmHarmonics = pick(headers, 'rpm_filter_harmonics', 'gyro_rpm_notch_harmonics');
  const rpmQ = pick(headers, 'rpm_filter_q', 'gyro_rpm_notch_q');
  const motorIdle = pick(headers, 'dshot_idle_value', 'motor_idle', 'digital_idle_value');

  // Link rate as reported by the firmware.
  let rxRateHz;
  let rxRateSource;
  if (headers.rc_smoothing_rx_smoothed !== undefined && int(headers.rc_smoothing_rx_smoothed) > 0) {
    // The firmware logs the measured rate (e.g. 502 on a 500 Hz link). Snap to the link setting.
    rxRateHz = snapRxRate(int(headers.rc_smoothing_rx_smoothed));
    rxRateSource = 'log header (rc_smoothing_rx_smoothed)';
  } else if (headers.rc_smoothing_rx_average !== undefined && int(headers.rc_smoothing_rx_average) > 0) {
    // Older firmware logged the average frame interval. Small values are ms, large values are us.
    const v = int(headers.rc_smoothing_rx_average);
    rxRateHz = snapRxRate(v <= 50 ? Math.round(1000 / v) : Math.round(1e6 / v));
    rxRateSource = 'log header (rc_smoothing_rx_average)';
  }

  const simplified = {
    pidsMode: int(headers.simplified_pids_mode) ?? 0, // 0 off, 1 RP, 2 RPY
    master: int(headers.simplified_master_multiplier),
    i: int(headers.simplified_i_gain),
    d: int(headers.simplified_d_gain),
    pi: int(headers.simplified_pi_gain),
    dmax: int(pick(headers, 'simplified_d_max_gain', 'simplified_dmax_gain')?.value),
    ff: int(headers.simplified_feedforward_gain),
    pitchD: int(headers.simplified_pitch_d_gain),
    pitchPI: int(headers.simplified_pitch_pi_gain),
    dtermFilter: int(headers.simplified_dterm_filter) ?? 0,
    dtermMult: int(headers.simplified_dterm_filter_multiplier),
    gyroFilter: int(headers.simplified_gyro_filter) ?? 0,
    gyroMult: int(headers.simplified_gyro_filter_multiplier),
    present: headers.simplified_pids_mode !== undefined,
  };

  const motorOutput = csv(headers.motorOutput) ?? [int(headers.minthrottle) ?? 1000, int(headers.maxthrottle) ?? 2000];

  return {
    firmware: fw,
    craftName: headers['Craft name'] || '',
    board: headers['Board information'] || '',
    logStart: headers['Log start datetime'] || '',
    looptimeUs,
    pidRateHz,
    blackboxSampleRate,
    axes,
    dScheme,
    simplified,
    motorOutput,
    motorPoles: int(headers.motor_poles) ?? 14,
    motorKv: int(headers.motor_kv),
    dshotBidir: int(headers.dshot_bidir) === 1,
    // Motor protocol enum: BRUSHED is 4 in 4.3 to 4.5 (motorPwmProtocolTypes_e) and in
    // 2025.12+ (motorProtocolTypes_e). Brushed quads cannot run bidirectional DShot.
    motorProtocol: int(pick(headers, 'motor_pwm_protocol', 'fast_pwm_protocol')?.value),
    brushed: int(pick(headers, 'motor_pwm_protocol', 'fast_pwm_protocol')?.value) === 4,
    debugMode: headers.debug_mode_name || (headers.debug_mode !== undefined ? `#${headers.debug_mode}` : 'NONE'),
    highResolution: int(headers.blackbox_high_resolution) === 1,
    rcCommandScale: int(headers.rc_command_scale),
    rxRateHz,
    rxRateSource,
    filters: {
      gyroLpf1Type: int(pick(headers, 'gyro_lpf1_type', 'gyro_soft_type', 'gyro_lowpass_type')?.value),
      gyroLpf1Hz: int(pick(headers, 'gyro_lpf1_static_hz', 'gyro_lowpass_hz')?.value),
      gyroLpf1DynMin: gyroLpf1Dyn?.[0],
      gyroLpf1DynMax: gyroLpf1Dyn?.[1],
      gyroLpf2Type: int(pick(headers, 'gyro_lpf2_type', 'gyro_soft2_type', 'gyro_lowpass2_type')?.value),
      gyroLpf2Hz: int(pick(headers, 'gyro_lpf2_static_hz', 'gyro_lowpass2_hz')?.value),
      dtermLpf1Type: int(pick(headers, 'dterm_lpf1_type', 'dterm_filter_type')?.value),
      dtermLpf1Hz: int(pick(headers, 'dterm_lpf1_static_hz', 'dterm_lowpass_hz')?.value),
      dtermLpf1DynMin: dtermLpf1Dyn?.[0],
      dtermLpf1DynMax: dtermLpf1Dyn?.[1],
      dtermLpf2Type: int(pick(headers, 'dterm_lpf2_type', 'dterm_filter2_type')?.value),
      dtermLpf2Hz: int(pick(headers, 'dterm_lpf2_static_hz', 'dterm_lowpass2_hz')?.value),
      dynNotchCount: int(headers.dyn_notch_count),
      dynNotchQ: int(headers.dyn_notch_q),
      dynNotchMin: int(headers.dyn_notch_min_hz),
      dynNotchMax: int(headers.dyn_notch_max_hz),
      rpmHarmonics: int(rpmHarmonics?.value),
      rpmMinHz: int(rpmMin?.value),
      rpmFadeHz: int(headers.rpm_filter_fade_range_hz),
      rpmQ: int(rpmQ?.value),
    },
    // Secondary settings, with the exact header key so the CLI uses the right name.
    settings: {
      itermRelax: int(headers.iterm_relax),
      itermRelaxType: int(headers.iterm_relax_type),
      itermRelaxCutoff: int(headers.iterm_relax_cutoff),
      antiGravityGain: int(headers.anti_gravity_gain),
      tpaMode: int(headers.tpa_mode),
      tpaRate: int(headers.tpa_rate),
      tpaBreakpoint: int(headers.tpa_breakpoint),
      thrustLinear: int(headers.thrust_linear),
      vbatSag: int(headers.vbat_sag_compensation),
      dynIdleMinRpm: int(dynIdle?.value),
      motorIdle: int(motorIdle?.value),
      rcSmoothing: int(headers.rc_smoothing),
      rcSmoothingAutoFactor: int(rcSmoothingAuto?.value),
      ffJitter: int(ffJitter?.value),
      ffSmooth: int(ffSmooth?.value),
      ffAveraging: int(ffAveraging?.value),
      ffBoost: int(ffBoost?.value),
      ffMaxRateLimit: int(pick(headers, 'feedforward_max_rate_limit', 'ff_max_rate_limit')?.value),
    },
    // Header key actually used for settings that were renamed between firmware versions.
    headerKeys: {
      rcSmoothingAutoFactor: rcSmoothingAuto?.name,
      ffJitter: ffJitter?.name,
      ffSmooth: ffSmooth?.name,
      ffAveraging: ffAveraging?.name,
      dynIdle: dynIdle?.name,
    },
    chirp: headers.chirp_frequency_start_deci_hz !== undefined
      ? {
          startHz: int(headers.chirp_frequency_start_deci_hz) / 10,
          endHz: int(headers.chirp_frequency_end_deci_hz) / 10,
          seconds: int(headers.chirp_time_seconds),
        }
      : null,
  };
}

function median(arr) {
  if (arr.length === 0) return NaN;
  const s = Float64Array.from(arr).sort();
  return s[s.length >> 1];
}

const COMMON_RX_RATES = [50, 100, 150, 200, 250, 333, 500, 1000];

/** Snaps a measured link rate to a standard one when it is within 5 %. */
export function snapRxRate(hz) {
  for (const r of COMMON_RX_RATES) if (Math.abs(hz - r) <= r * 0.05) return r;
  return hz;
}

/** Estimates the radio link rate from how often rcCommand changes while sticks move. */
export function estimateRxRate(time, rc, logRateHz) {
  const n = time.length;
  if (n < 1000) return undefined;
  const changes = [];
  let lastChange = -1;
  for (let i = 1; i < n; i++) {
    const moved = rc[0][i] !== rc[0][i - 1] || rc[1][i] !== rc[1][i - 1] || rc[2][i] !== rc[2][i - 1];
    if (!moved) continue;
    if (lastChange >= 0) {
      const dt = time[i] - time[lastChange];
      if (dt > 0 && dt < 0.05) changes.push(dt);
    }
    lastChange = i;
  }
  if (changes.length < 200) return undefined;
  const dt = median(changes);
  const raw = 1 / dt;
  // If every logged frame changes, the link is at least as fast as the log rate.
  const limitedByLog = raw > logRateHz * 0.8;
  let best = COMMON_RX_RATES[0];
  for (const r of COMMON_RX_RATES) if (Math.abs(r - raw) < Math.abs(best - raw)) best = r;
  return { hz: best, raw, limitedByLog };
}

/**
 * Decodes and converts one log. Returns a FlightLog:
 * {
 *   headers, config, events, stats,
 *   n, rateHz, duration,
 *   time: Float64Array (s from log start, gaps preserved),
 *   segments: [{start, end}]  contiguous index ranges without gaps,
 *   setpoint[3], gyro[3], gyroUnfilt[3] | null, pidP/I/D/F[3], throttle, motors[], motorHz[] | null,
 *   debug[], rcCommand[4]
 *   fieldNames, warnings[]
 * }
 */
export function buildFlightLog(bytes, range, onProgress) {
  const decoded = decodeLog(bytes, range.start, range.end, onProgress);
  const { headers, fields } = decoded;
  const config = readConfig(headers);
  const warnings = [];

  const n = decoded.frameCount;
  if (n < 100) {
    throw new Error(`This log only has ${n} usable frames. It is probably empty or the quad was disarmed almost right away.`);
  }
  if (!fields.time) throw new Error('The log has no time field, so it cannot be analysed.');

  // Time in seconds, unwrapping the uint32 microsecond counter.
  const time = new Float64Array(n);
  {
    const raw = fields.time;
    let offset = 0;
    let prevU = raw[0] >>> 0;
    const t0 = prevU;
    for (let i = 0; i < n; i++) {
      const u = raw[i] >>> 0;
      if (u < prevU && prevU - u > 0x80000000) offset += 0x100000000;
      prevU = u;
      time[i] = (u + offset - t0) / 1e6;
    }
  }

  // Sample rate from the median frame interval.
  const dts = [];
  const step = Math.max(1, Math.floor(n / 20000));
  for (let i = step; i < n; i += step) {
    const dt = (time[i] - time[i - step]) / step;
    if (dt > 0) dts.push(dt);
  }
  const dtMed = median(dts);
  const rateHz = Math.round(1 / dtMed);

  // Split into contiguous segments wherever the log paused or skipped.
  const segments = [];
  {
    let segStart = 0;
    const gap = Math.max(dtMed * 20, 0.02);
    for (let i = 1; i < n; i++) {
      const dt = time[i] - time[i - 1];
      if (dt > gap || dt <= 0) {
        if (i - segStart > 10) segments.push({ start: segStart, end: i });
        segStart = i;
      }
    }
    if (n - segStart > 10) segments.push({ start: segStart, end: n });
  }

  const hi = config.highResolution ? 10 : 1;
  const toFloat = (arr, scale) => {
    if (!arr) return null;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = arr[i] / scale;
    return out;
  };
  const axisList = [0, 1, 2];

  const gyro = axisList.map((a) => toFloat(fields[`gyroADC[${a}]`], hi));
  if (gyro.some((g) => !g)) throw new Error('This log has no gyro data (gyroADC). Check that the GYRO field is not disabled in the blackbox settings.');

  let gyroUnfilt = axisList.map((a) => toFloat(fields[`gyroUnfilt[${a}]`], hi));
  let unfiltSource = 'gyroUnfilt';
  if (gyroUnfilt.some((g) => !g)) {
    if (/GYRO_SCALED/i.test(config.debugMode) && fields['debug[0]']) {
      // GYRO_SCALED debug carries the unfiltered gyro on debug[0..2].
      gyroUnfilt = axisList.map((a) => toFloat(fields[`debug[${a}]`], 1));
      unfiltSource = 'debug (GYRO_SCALED)';
    } else {
      gyroUnfilt = null;
      unfiltSource = null;
      warnings.push({
        level: 'warn',
        text: 'No unfiltered gyro in this log, so the noise analysis only sees filtered gyro. Re-enable the gyroUnfilt blackbox field, or set debug_mode = GYRO_SCALED, for full filter analysis.',
      });
    }
  }

  let setpoint = axisList.map((a) => toFloat(fields[`setpoint[${a}]`], hi));
  let setpointSource = 'setpoint';
  if (setpoint.some((s) => !s)) {
    // Fallback used by PID-Analyzer: reconstruct the PID input from the P term.
    const pScale = 0.032029;
    setpoint = axisList.map((a) => {
      const p = fields[`axisP[${a}]`];
      const kp = config.axes[a].P || 1;
      if (!p) return null;
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = gyro[a][i] + p[i] / (pScale * kp);
      return out;
    });
    setpointSource = 'reconstructed from P term';
    warnings.push({ level: 'warn', text: 'No setpoint field in this log. Setpoint was rebuilt from the P term, which is less accurate.' });
    if (setpoint.some((s) => !s)) throw new Error('This log has neither setpoint nor P-term data, so step response cannot be computed.');
  }

  // Throttle 0..1
  const throttle = new Float32Array(n);
  if (fields['setpoint[3]']) {
    const s = fields['setpoint[3]'];
    for (let i = 0; i < n; i++) throttle[i] = Math.min(1, Math.max(0, s[i] / 1000));
  } else if (fields['rcCommand[3]']) {
    const r = fields['rcCommand[3]'];
    if (config.rcCommandScale) {
      const scale = config.rcCommandScale * hi;
      for (let i = 0; i < n; i++) throttle[i] = Math.min(1, Math.max(0, r[i] / scale));
    } else {
      for (let i = 0; i < n; i++) throttle[i] = Math.min(1, Math.max(0, (r[i] - 1000) / 1000));
    }
  }

  // Motors normalised 0..1 across the output range.
  const motors = [];
  const [mLow, mHigh] = config.motorOutput;
  const mSpan = Math.max(1, mHigh - mLow);
  for (let m = 0; m < 8; m++) {
    const raw = fields[`motor[${m}]`];
    if (!raw) break;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = (raw[i] - mLow) / mSpan;
    motors.push(out);
  }

  // Motor fundamental frequency in Hz from bidirectional DShot eRPM.
  let motorHz = null;
  if (fields['eRPM[0]']) {
    const polePairs = Math.max(1, config.motorPoles / 2);
    motorHz = [];
    for (let m = 0; m < 8; m++) {
      const raw = fields[`eRPM[${m}]`];
      if (!raw) break;
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = (raw[i] * 100) / polePairs / 60;
      motorHz.push(out);
    }
  }

  const pidTerm = (k) => axisList.map((a) => toFloat(fields[`axis${k}[${a}]`], 1));
  const rcCommand = [0, 1, 2, 3].map((a) => fields[`rcCommand[${a}]`] ?? null);
  const debug = [];
  for (let d = 0; d < 8; d++) {
    if (!fields[`debug[${d}]`]) break;
    debug.push(fields[`debug[${d}]`]);
  }

  // Link rate: header first, then estimate from the data.
  let rx = config.rxRateHz ? { hz: config.rxRateHz, source: config.rxRateSource } : null;
  if (rcCommand[0] && rcCommand[1] && rcCommand[2]) {
    const est = estimateRxRate(time, rcCommand, rateHz);
    if (!rx && est) rx = { hz: est.hz, source: est.limitedByLog ? `estimated from stick data (at least ${est.hz} Hz, limited by log rate)` : 'estimated from stick data', estimate: est };
    else if (rx && est) rx.estimate = est;
  }

  // Health checks
  if (config.firmware.name.toLowerCase() !== 'betaflight') {
    warnings.push({ level: 'error', text: `This log is from ${config.firmware.text}. The app is built for Betaflight 4.3 and newer, so treat any recommendations with suspicion.` });
  } else if (compareVersion(config.firmware, 4, 3) < 0) {
    warnings.push({ level: 'error', text: `Betaflight ${config.firmware.major}.${config.firmware.minor} is older than 4.3. Slider maths and CLI names differ, so recommendations are disabled for this log.` });
  }
  if (rateHz < 1000) {
    warnings.push({ level: 'warn', text: `Log rate is only ${rateHz} Hz. Use at least 1 kHz (2 kHz for filter tuning) so noise above ${Math.round(rateHz / 2)} Hz is visible.` });
  } else if (rateHz < 1900) {
    warnings.push({ level: 'info', text: `Log rate is ${rateHz} Hz. That is fine for PID tuning. For filter tuning, 2 kHz is recommended.` });
  }
  if (decoded.stats.corruptFrames > Math.max(20, n * 0.01)) {
    warnings.push({ level: 'warn', text: `${decoded.stats.corruptFrames} corrupt frames were skipped. The log may have been cut off or the flash was full.` });
  }

  const duration = time[n - 1] - time[0];

  return {
    headers,
    config,
    events: decoded.events,
    stats: decoded.stats,
    fieldNames: decoded.frameDefs.I.name,
    n,
    rateHz,
    duration,
    time,
    segments,
    setpoint,
    setpointSource,
    gyro,
    gyroUnfilt,
    unfiltSource,
    pidP: pidTerm('P'),
    pidI: pidTerm('I'),
    pidD: pidTerm('D'),
    pidF: pidTerm('F'),
    throttle,
    motors,
    motorHz,
    rcCommand,
    debug,
    rx,
    warnings,
  };
}
