// Safety validator. Identical for every style (rulebook section 9):
//   1. Full backup before any change (enforced in the CLI text and UI).
//   2. Small capped changes per round: no round changes P or D by more than about 10%.
//   3. Every value is bounds-checked (firmware limits, plus sane ranges for the quad size).
//   4. Never reduce D-term filtering when noise or motor heat indicators are high.
//   5. Motor temperature check after each round (UI).
//   6. Never touch rates, modes, failsafe or receiver settings.
//   7. Warn on Betaflight version mismatches.
//   8. Sliders vs raw numbers: never mix.

import { getSize } from './styles.js';

export const ROUND_CAP_PCT = 10;
const CAP_TOLERANCE_PCT = 0.6; // integer rounding on small gains

// Every CLI name the app is allowed to emit, with firmware-style limits.
export const ALLOWED = {
  simplified_master_multiplier: [0, 200],
  simplified_pi_gain: [0, 200],
  simplified_i_gain: [0, 200],
  simplified_d_gain: [0, 200],
  simplified_pitch_d_gain: [0, 200],
  simplified_pitch_pi_gain: [0, 200],
  simplified_feedforward_gain: [0, 200],
  simplified_gyro_filter_multiplier: [10, 200],
  simplified_dterm_filter_multiplier: [10, 200],
  p_roll: [0, 250], p_pitch: [0, 250], p_yaw: [0, 250],
  i_roll: [0, 250], i_pitch: [0, 250], i_yaw: [0, 250],
  d_roll: [0, 250], d_pitch: [0, 250], d_yaw: [0, 250],
  d_min_roll: [0, 250], d_min_pitch: [0, 250], d_min_yaw: [0, 250],
  d_max_roll: [0, 250], d_max_pitch: [0, 250], d_max_yaw: [0, 250],
  gyro_lpf1_static_hz: [0, 1000],
  gyro_lpf1_dyn_min_hz: [0, 1000],
  gyro_lpf1_dyn_max_hz: [0, 1000],
  gyro_lpf2_static_hz: [0, 1000],
  dterm_lpf1_static_hz: [0, 1000],
  dterm_lpf1_dyn_min_hz: [0, 1000],
  dterm_lpf1_dyn_max_hz: [0, 1000],
  dterm_lpf2_static_hz: [0, 1000],
  dyn_notch_count: [0, 5],
  dyn_notch_q: [1, 1000],
  dyn_notch_min_hz: [60, 250],
  dyn_notch_max_hz: [200, 1000],
  iterm_relax_cutoff: [1, 50],
  feedforward_jitter_factor: [0, 20],
  feedforward_smooth_factor: [0, 95],
  feedforward_averaging: ['OFF', '2_POINT', '3_POINT', '4_POINT'],
  rc_smoothing_auto_factor: [0, 250],
  tpa_rate: [0, 100],
  tpa_breakpoint: [750, 2250],
  thrust_linear: [0, 150],
  dyn_idle_min_rpm: [0, 200],
  vbat_sag_compensation: [0, 150],
  // Logging only, does not change how the quad flies (master setting, settings.c 4.3 to 2025.12).
  blackbox_sample_rate: ['1/1', '1/2', '1/4', '1/8', '1/16'],
};

// Belt and braces: even if a rule had a bug, these never get through.
const FORBIDDEN = [
  /rc_rate/, /_expo$/, /expo_/, /srate/, /^rates?_/, /_rate_limit$/, /^thr_(mid|expo|hover)/,
  /^failsafe/, /^serialrx/, /^rx_/, /^rssi/, /^sbus/, /^crsf/, /^spektrum/, /^ibus/, /^fport/, /^elrs/, /^expresslrs/,
  /^aux/, /^map$/, /^mode/, /^receiver/, /^airmode/, /^arm/, /^beeper/, /^serial/, /^feature/,
];

const PID_GROUPS = new Set(['pidSlider', 'pidRaw']);

export function isForbidden(name) {
  if (name === 'feedforward_max_rate_limit') return false;
  return FORBIDDEN.some((re) => re.test(name));
}

/**
 * Predicted PIDs after a set of changes. Slider maths from Betaflight simplified_tuning.c.
 * round = false keeps the exact ratios, which is what the per-round cap is judged on (the
 * firmware recomputes from its defaults, so integer rounding here is not a real change).
 */
export function predictPids(cfg, changes, round = true) {
  const R = round ? Math.round : (v) => v;
  const axes = cfg.axes.map((a) => ({ ...a }));
  const s = cfg.simplified;
  const sl = { master: s.master, pi: s.pi, i: s.i, d: s.d, ff: s.ff, pitchD: s.pitchD, pitchPI: s.pitchPI };
  const sliderNames = {
    simplified_master_multiplier: 'master',
    simplified_pi_gain: 'pi',
    simplified_i_gain: 'i',
    simplified_d_gain: 'd',
    simplified_feedforward_gain: 'ff',
    simplified_pitch_d_gain: 'pitchD',
    simplified_pitch_pi_gain: 'pitchPI',
  };
  const next = { ...sl };
  let sliderTouched = false;
  for (const c of changes) {
    if (sliderNames[c.name]) {
      next[sliderNames[c.name]] = c.to;
      sliderTouched = true;
    }
  }
  if (sliderTouched && s.pidsMode > 0) {
    const r = (k) => (sl[k] > 0 ? next[k] / sl[k] : 1);
    const maxAxis = s.pidsMode >= 2 ? 2 : 1;
    for (let a = 0; a <= maxAxis; a++) {
      const pitchPI = a === 1 ? r('pitchPI') : 1;
      const pitchD = a === 1 ? r('pitchD') : 1;
      const kP = r('master') * r('pi') * pitchPI;
      const kI = kP * r('i');
      const kD = r('master') * r('d') * pitchD;
      const kF = r('master') * r('ff') * pitchPI;
      const ax = axes[a];
      ax.P = R(ax.P * kP);
      ax.I = R(ax.I * kI);
      ax.D = R(ax.D * kD);
      ax.baseD = R(ax.baseD * kD);
      ax.peakD = R(ax.peakD * kD);
      ax.F = R(ax.F * kF);
    }
  }
  const axisIdx = { roll: 0, pitch: 1, yaw: 2 };
  for (const c of changes) {
    const m = /^(p|i|d|d_min|d_max)_(roll|pitch|yaw)$/.exec(c.name);
    if (!m) continue;
    const ax = axes[axisIdx[m[2]]];
    if (m[1] === 'p') ax.P = c.to;
    if (m[1] === 'i') ax.I = c.to;
    if (m[1] === 'd') ax.D = c.to;
    if (m[1] === 'd_min' || m[1] === 'd_max') ax.dExtra = c.to;
    // Recompute base / peak D with the scheme the firmware uses.
    if (cfg.dScheme === 'd_min' && ax.dExtra > 0 && ax.dExtra < ax.D) {
      ax.baseD = ax.dExtra;
      ax.peakD = ax.D;
    } else if (cfg.dScheme === 'd_max' && ax.dExtra > ax.D) {
      ax.baseD = ax.D;
      ax.peakD = ax.dExtra;
    } else {
      ax.baseD = ax.D;
      ax.peakD = ax.D;
    }
  }
  return axes;
}

const pct = (from, to) => (from > 0 ? ((to - from) / from) * 100 : to === from ? 0 : 100);

function changeIncreases(c) {
  if (typeof c.to !== 'number' || typeof c.from !== 'number') return false;
  return c.to > c.from;
}

/**
 * Validates recommendations given which ones are enabled.
 * Returns Map(recId -> { status: 'ok'|'warn'|'blocked', messages: [] }) and the predicted PIDs.
 */
export function validate(recs, ctx, enabledIds) {
  const result = new Map();
  const cfg = ctx.cfg;
  const size = getSize(ctx.inputs.size);
  const enabled = new Set(enabledIds);
  const seenNames = new Map();
  const acceptedPidChanges = [];

  for (const r of recs) {
    const v = { status: 'ok', messages: [] };
    result.set(r.id, v);
    if (r.kind !== 'change') continue;
    const block = (msg) => {
      v.status = 'blocked';
      v.messages.push(msg);
    };
    const warn = (msg) => {
      if (v.status === 'ok') v.status = 'warn';
      v.messages.push(msg);
    };

    if (!ctx.fwOk) block('Firmware older than 4.3 or not Betaflight.');
    if (!r.changes.length) block('Nothing to change.');

    for (const c of r.changes) {
      // Rule 6
      if (isForbidden(c.name)) block(`${c.name} is a rates, modes, failsafe or receiver setting. The app never touches those.`);
      const limits = ALLOWED[c.name];
      if (!limits) {
        block(`${c.name} is not on the list of settings this app is allowed to change.`);
        continue;
      }
      if (typeof limits[0] === 'string') {
        if (!limits.includes(c.to)) block(`${c.to} is not a valid value for ${c.name}.`);
      } else if (!(typeof c.to === 'number' && Number.isFinite(c.to) && c.to >= limits[0] && c.to <= limits[1])) {
        block(`${c.name} = ${c.to} is outside the firmware range ${limits[0]} to ${limits[1]}.`);
      }
      // Rule 8: never mix sliders and raw numbers
      if (c.group === 'pidRaw' && ctx.pidSliders) block('PID sliders are on, so raw PID numbers must not be edited (saving from a slider screen overwrites custom numbers).');
      if (c.group === 'pidSlider' && !ctx.pidSliders) block('PID sliders are off on this quad, so slider changes would do nothing.');
      if (c.group === 'gyroFilterRaw' && ctx.gyroSlider) block('The gyro filter slider is on, so raw gyro filter numbers must not be edited.');
      if (c.group === 'gyroFilterSlider' && !ctx.gyroSlider) block('The gyro filter slider is off on this quad.');
      if (c.group === 'dtermFilterRaw' && ctx.dtermSlider) block('The D-term filter slider is on, so raw D-term filter numbers must not be edited.');
      if (c.group === 'dtermFilterSlider' && !ctx.dtermSlider) block('The D-term filter slider is off on this quad.');

      // Rule 4: never reduce D-term filtering with high noise or heat. Gyro filtering follows the
      // same rule here because removing filtering with hot motors is how motors get cooked.
      if (c.reducesFiltering || isFilterReduction(c)) {
        if (ctx.heatHigh) block('Motors are hot or D-term / motor noise is high. Filtering is never reduced in that state.');
        else if (ctx.motorTemp !== 'cool') block('Filtering is only reduced when you have confirmed the motors were cool after the last flight.');
      }
      // Hot motors: no D or P increases.
      if (isGainIncrease(c) && ctx.motorTemp === 'hot') block('Motors were hot. P and D do not go up until that is fixed.');
      if (isDIncrease(c) && ctx.heatHigh) block('D-term noise or motor heat is high, so D does not go up.');
      else if (isDIncrease(c) && ctx.motorTemp === 'warm') block('Motors were hot (but holdable). D does not go up this round.');

      // Duplicates
      if (enabled.has(r.id)) {
        if (seenNames.has(c.name) && seenNames.get(c.name) !== r.id) block(`Another enabled recommendation already changes ${c.name}.`);
        else seenNames.set(c.name, r.id);
      }
    }

    // Rule 2 + 3: combined P/D cap and size ranges.
    const pidChanges = r.changes.filter((c) => PID_GROUPS.has(c.group));
    if (pidChanges.length && v.status !== 'blocked') {
      // Judged on top of every enabled change before it, so the cap covers the whole round.
      const trial = [...acceptedPidChanges, ...pidChanges];
      const predicted = predictPids(cfg, trial);
      const exact = predictPids(cfg, trial, false);
      for (let a = 0; a < 3; a++) {
        const before = cfg.axes[a];
        const after = predicted[a];
        const ex = exact[a];
        const name = ['Roll', 'Pitch', 'Yaw'][a];
        for (const [label, b, n, shown] of [['P', before.P, ex.P, after.P], ['D', before.D, ex.D, after.D], ['base D', before.baseD, ex.baseD, after.baseD]]) {
          const change = Math.abs(pct(b, n));
          if (change > ROUND_CAP_PCT + CAP_TOLERANCE_PCT) {
            block(`${name} ${label} would change ${change.toFixed(1)}% this round (${b} to ${shown}). The cap is ${ROUND_CAP_PCT}% per round.`);
          }
        }
        const rng = size.pid?.[['roll', 'pitch', 'yaw'][a]];
        if (rng) {
          for (const term of ['P', 'D']) {
            if (!rng[term]) continue;
            const [lo, hi] = rng[term];
            const nv = after[term];
            const ov = before[term];
            if (nv === ov || (lo === 0 && hi === 0)) continue;
            const hardLo = lo * 0.5;
            const hardHi = hi * 1.5;
            const movingAway = (nv < lo && nv < ov) || (nv > hi && nv > ov);
            if ((nv < hardLo || nv > hardHi) && movingAway) {
              block(`${name} ${term} would be ${nv}, well outside the typical ${size.label} range of ${lo} to ${hi}.`);
            } else if ((nv < lo || nv > hi) && movingAway) {
              warn(`${name} ${term} would be ${nv}, outside the typical ${size.label} range of ${lo} to ${hi} (a sanity bound, not a target).`);
            }
          }
        }
      }
      if (v.status !== 'blocked' && enabled.has(r.id)) acceptedPidChanges.push(...pidChanges);
    }

    if (!size.pid && r.changes.some((c) => PID_GROUPS.has(c.group))) {
      warn(`No sourced PID range for ${size.label} yet. Only the 10% per round cap and firmware limits are enforced.`);
    }
    if (r.needsApply && ctx.pidSliders && ctx.cfg.simplified.pidsMode > 0) {
      v.messages.push('Uses "simplified_tuning apply", which recalculates PIDs from the sliders on every PID profile that has sliders on.');
    }
  }

  const finalChanges = recs.filter((r) => enabled.has(r.id) && result.get(r.id).status !== 'blocked').flatMap((r) => r.changes);
  return { result, predicted: predictPids(cfg, finalChanges.filter((c) => PID_GROUPS.has(c.group))) };
}

function isFilterReduction(c) {
  if (c.group === 'gyroFilterSlider' || c.group === 'dtermFilterSlider') return c.to > c.from;
  if (c.group === 'gyroFilterRaw' || c.group === 'dtermFilterRaw') return c.to > c.from;
  if (c.name === 'dyn_notch_q') return c.to > c.from;
  if (c.name === 'dyn_notch_count') return c.to < c.from;
  return false;
}

function isGainIncrease(c) {
  if (!PID_GROUPS.has(c.group)) return false;
  if (c.group === 'pidSlider' && (c.slider === 'i')) return false;
  if (/^i_/.test(c.name)) return false;
  return changeIncreases(c);
}

function isDIncrease(c) {
  if (c.group === 'pidSlider') return (c.slider === 'd' || c.slider === 'pitchD') && changeIncreases(c);
  return /^d_(roll|pitch|yaw)$|^d_(min|max)_/.test(c.name) && changeIncreases(c);
}
