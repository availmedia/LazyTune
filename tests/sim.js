// Test helper: a simulated quad flight with known dynamics, turned into blackbox frames.
// Each axis follows the setpoint through a second-order closed loop (natural frequency,
// damping ratio, delay), so the true step response is known exactly.

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function theoreticalOvershootPct(zeta) {
  if (zeta >= 1) return 0;
  return Math.exp((-zeta * Math.PI) / Math.sqrt(1 - zeta * zeta)) * 100;
}

/**
 * opts: {
 *   fs: log rate (Hz), seconds, seed,
 *   axes: [{ wnHz, zeta, delayMs, windup: 0..1 }] x3,
 *   frameHz, frameAmp, motorAmp, whiteAmp, motorHfAmp (fraction of motor range), dtermAmp,
 *   maxRate, highRes, throttleProfile: 'mixed'|'high'
 * }
 * Returns { frames, headers, truth }
 */
export function simulateFlight(opts = {}) {
  const fs = opts.fs ?? 2000;
  const seconds = opts.seconds ?? 40;
  const rnd = mulberry32(opts.seed ?? 1);
  const n = Math.round(fs * seconds);
  const dt = 1 / fs;
  const axes = opts.axes ?? [
    { wnHz: 12, zeta: 0.5, delayMs: 4 },
    { wnHz: 12, zeta: 0.5, delayMs: 4 },
    { wnHz: 8, zeta: 0.8, delayMs: 5 },
  ];
  const maxRate = opts.maxRate ?? 700;
  const frameHz = opts.frameHz ?? 185;
  const frameAmp = opts.frameAmp ?? 6;
  const motorAmp = opts.motorAmp ?? 8;
  const whiteAmp = opts.whiteAmp ?? 1.5;
  const motorHfAmp = opts.motorHfAmp ?? 0.004;
  const dtermAmp = opts.dtermAmp ?? 3;
  const hi = opts.highRes ? 10 : 1;
  const polePairs = 7;
  const motorLow = 48;
  const motorHigh = 2047;

  // Setpoint: stick targets that change every 0.25 to 1.2 s, smoothed like RC smoothing.
  const sp = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  for (let a = 0; a < 3; a++) {
    let target = 0;
    let next = 0;
    let s = 0;
    const alpha = 1 - Math.exp(-dt / 0.012);
    for (let i = 0; i < n; i++) {
      if (i >= next) {
        const r = rnd();
        target = r < 0.3 ? 0 : (rnd() * 2 - 1) * maxRate * (a === 2 ? 0.5 : 1);
        next = i + Math.round((0.25 + rnd() * 0.95) * fs);
      }
      s += (target - s) * alpha;
      sp[a][i] = s;
    }
  }

  // Throttle profile
  const thr = new Float64Array(n);
  {
    let target = 0.4;
    let next = 0;
    let t = 0.4;
    const alpha = 1 - Math.exp(-dt / 0.08);
    for (let i = 0; i < n; i++) {
      if (i >= next) {
        if (opts.throttleProfile === 'high') target = 0.55 + rnd() * 0.4;
        else target = rnd() < 0.15 ? 0.85 + rnd() * 0.15 : 0.2 + rnd() * 0.5;
        next = i + Math.round((0.4 + rnd() * 1.5) * fs);
      }
      t += (target - t) * alpha;
      thr[i] = t;
    }
  }

  // Closed loop per axis: y'' = wn^2 (u(t - d) - y) - 2 zeta wn y'
  const gyro = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  const sub = 8;
  for (let a = 0; a < 3; a++) {
    const { wnHz, zeta, delayMs = 0, windup = 0 } = axes[a];
    const wn = 2 * Math.PI * wnHz;
    const delay = Math.round((delayMs / 1000) * fs);
    let y = 0, v = 0;
    let lpFast = 0, lpSlow = 0;
    const h = dt / sub;
    for (let i = 0; i < n; i++) {
      const u = i - delay >= 0 ? sp[a][i - delay] : 0;
      for (let k = 0; k < sub; k++) {
        const acc = wn * wn * (u - y) - 2 * zeta * wn * v;
        v += acc * h;
        y += v * h;
      }
      // Optional slow overshoot (I-term windup look): band-passed copy of the input.
      lpFast += (u - lpFast) * (1 - Math.exp(-dt / 0.03));
      lpSlow += (u - lpSlow) * (1 - Math.exp(-dt / 0.25));
      gyro[a][i] = y + windup * (lpFast - lpSlow);
    }
  }

  const frames = new Array(n);
  let motorPhase = 0;
  let pt1 = [0, 0, 0];
  const pt1Alpha = 1 - Math.exp(-dt * 2 * Math.PI * 250);
  let prevFilt = [0, 0, 0];
  const timeOffset = opts.timeOffsetUs ?? 1000000;
  for (let i = 0; i < n; i++) {
    const t = i * dt;
    const motorHz = 90 + 260 * thr[i];
    motorPhase += 2 * Math.PI * motorHz * dt;
    const f = { loopIteration: i, time: (timeOffset + Math.round(t * 1e6)) >>> 0 };
    for (let a = 0; a < 3; a++) {
      const noise =
        (a < 2 ? frameAmp * Math.sin(2 * Math.PI * frameHz * t + a) : 0) +
        motorAmp * thr[i] * Math.sin(motorPhase + a * 0.7) +
        whiteAmp * (rnd() * 2 - 1);
      const raw = gyro[a][i] + noise;
      pt1[a] += (raw - pt1[a]) * pt1Alpha;
      const filt = pt1[a];
      f[`gyroUnfilt[${a}]`] = Math.round(raw * hi);
      f[`gyroADC[${a}]`] = Math.round(filt * hi);
      f[`setpoint[${a}]`] = Math.round(sp[a][i] * hi);
      f[`rcCommand[${a}]`] = Math.round(sp[a][i] / 1.4);
      f[`axisP[${a}]`] = Math.round((sp[a][i] - filt) * 0.6);
      f[`axisI[${a}]`] = Math.round((sp[a][i] - filt) * 0.1);
      f[`axisF[${a}]`] = Math.round(sp[a][i] * 0.05);
      if (a < 2) f[`axisD[${a}]`] = Math.round(-(filt - prevFilt[a]) * 4 + dtermAmp * Math.sin(motorPhase * 2 + a) * thr[i] * 10);
      prevFilt[a] = filt;
    }
    f['setpoint[3]'] = Math.round(thr[i] * 1000);
    f['rcCommand[3]'] = Math.round(1000 + thr[i] * 1000);
    for (let m = 0; m < 4; m++) {
      const base = thr[i] + (rnd() - 0.5) * 0.02 + motorHfAmp * Math.sin(motorPhase * 1.0 + m) * 25 * (rnd() - 0.5);
      f[`motor[${m}]`] = Math.round(motorLow + (motorHigh - motorLow) * Math.min(1, Math.max(0, base)));
      f[`eRPM[${m}]`] = Math.round((motorHz * 60 * polePairs) / 100);
    }
    f.vbatLatest = 1600 - Math.round(t * 2);
    f.amperageLatest = Math.round(thr[i] * 3000);
    f.rssi = 1023;
    frames[i] = f;
  }

  const headers = {
    looptime: String(Math.round(1e6 / fs)),
    pid_process_denom: '1',
    rollPID: '45,80,40',
    pitchPID: '47,84,46',
    yawPID: '45,80,0',
    d_min: '30,34,0',
    ff_weight: '120,125,120',
    blackbox_high_resolution: opts.highRes ? '1' : '0',
    motor_poles: String(polePairs * 2),
    dshot_bidir: '1',
    rpm_filter_harmonics: '3',
    rpm_filter_min_hz: '100',
    rpm_filter_fade_range_hz: '50',
    rpm_filter_q: '500',
    dyn_notch_count: '1',
    dyn_notch_q: '300',
    dyn_notch_min_hz: '200',
    dyn_notch_max_hz: '600',
    gyro_lpf1_type: '0',
    gyro_lpf1_static_hz: '0',
    gyro_lpf1_dyn_hz: '250,500',
    gyro_lpf2_type: '0',
    gyro_lpf2_static_hz: '500',
    dterm_lpf1_type: '0',
    dterm_lpf1_static_hz: '75',
    dterm_lpf1_dyn_hz: '75,150',
    dterm_lpf2_type: '0',
    dterm_lpf2_static_hz: '150',
    simplified_pids_mode: '2',
    simplified_master_multiplier: '100',
    simplified_i_gain: '100',
    simplified_d_gain: '100',
    simplified_pi_gain: '100',
    simplified_dmax_gain: '100',
    simplified_feedforward_gain: '100',
    simplified_pitch_d_gain: '100',
    simplified_pitch_pi_gain: '100',
    simplified_dterm_filter: '1',
    simplified_dterm_filter_multiplier: '100',
    simplified_gyro_filter: '1',
    simplified_gyro_filter_multiplier: '100',
    iterm_relax: '1',
    iterm_relax_type: '1',
    iterm_relax_cutoff: '15',
    anti_gravity_gain: '80',
    tpa_mode: '0',
    tpa_rate: '65',
    tpa_breakpoint: '1350',
    feedforward_averaging: '0',
    feedforward_smooth_factor: '25',
    feedforward_jitter_factor: '7',
    feedforward_boost: '15',
    rc_smoothing: '1',
    rc_smoothing_auto_factor: '30',
    rc_smoothing_setpoint_cutoff: '0',
    rc_smoothing_rx_smoothed: '500',
    vbat_sag_compensation: '0',
    thrust_linear: '0',
    dyn_idle_min_rpm: '0',
    debug_mode: '0',
    debug_mode_name: 'NONE',
    ...(opts.headers ?? {}),
  };

  return { frames, headers, truth: { axes, frameHz, fs } };
}
