// Rule engine. Reads the analysis plus the user's inputs and produces recommendations.
// Every rule cites the rulebook / official docs. Order of operations follows rulebook
// section 2: mechanical, RPM filtering, filters, P and D, I / iterm relax, feedforward,
// then throttle related fixes.

import { STYLES, COMMON, FF_AVERAGING, getSize } from './styles.js';
import { STEP_TARGETS, AXIS_MISMATCH, TPA_CHECK, MIN_WINDOWS_TO_ACT } from './thresholds.js';
import { compareVersion } from '../blackbox/flightlog.js';

const AXIS_NAMES = ['roll', 'pitch', 'yaw'];
const SLIDER_STEP = 5; // one click in the Configurator is 0.05, stored as 5 in the CLI

const clampInto = (v, [lo, hi]) => Math.min(hi, Math.max(lo, v));
const round5 = (v) => Math.round(v / 5) * 5;

/** Context shared by all rules. */
export function buildContext(log, analysis, inputs) {
  const cfg = log.config;
  const style = STYLES[inputs.style] ?? STYLES.freestyle;
  const levels = analysis.noise.levels;
  const fwOk = cfg.firmware.name.toLowerCase() === 'betaflight' && compareVersion(cfg.firmware, 4, 3) >= 0;
  const motorTemp = inputs.motorTemp ?? 'unknown';
  const heatHigh = motorTemp === 'hot' || levels.motor === 'high' || levels.dterm === 'high';
  const heatModerate = !heatHigh && (motorTemp === 'warm' || levels.motor === 'moderate' || levels.dterm === 'moderate');
  const s = cfg.simplified;
  const pidSliders = s.present && s.pidsMode > 0 && s.master > 0 && s.pi > 0 && s.d > 0;
  const gyroSlider = s.present && s.gyroFilter === 1 && s.gyroMult > 0;
  const dtermSlider = s.present && s.dtermFilter === 1 && s.dtermMult > 0;
  const mechanicalSuspect = levels.gyroUnfilt === 'high';
  const size = getSize(inputs.size);
  const baseTargets = STEP_TARGETS[style.id];
  // D above P is normal on whoops and big quads (rulebook section 11). Cinematic keeps its own
  // "up to 20% above P" if that is higher.
  const maxDtoP = style.id === 'cinematic' ? Math.max(style.maxDtoP, size.maxDtoP ?? 0) : size.maxDtoP ?? style.maxDtoP;
  return {
    log,
    cfg,
    analysis,
    inputs,
    style,
    size,
    maxDtoP,
    targets: { ...baseTargets, riseSlowMs: baseTargets.riseSlowMs * (size.riseScale ?? 1) },
    levels,
    fwOk,
    motorTemp,
    heatHigh,
    heatModerate,
    noiseHigh: heatHigh || levels.gyroFilt === 'high',
    pidSliders,
    gyroSlider,
    dtermSlider,
    mechanicalSuspect,
    rpmOn: cfg.dshotBidir && (cfg.filters.rpmHarmonics ?? 0) > 0,
  };
}

let nextId = 0;
function rec(fields) {
  return {
    id: `r${++nextId}`,
    kind: 'change',
    defaultOn: true,
    changes: [],
    src: [],
    ...fields,
  };
}

// ---------------------------------------------------------------------------- mechanical

function mechanicalRules(ctx) {
  const out = [];
  if (ctx.mechanicalSuspect) {
    out.push(rec({
      kind: 'advice',
      category: 'mechanical',
      severity: 'high',
      title: 'Check the hardware before tuning',
      why: 'Raw gyro noise is really high. No tune fixes loose screws, bent props, bad bearings, a flexy frame or an FC rubbing on wires. Check props, motor bearings (spin them by hand and feel for grit), frame screws and the FC soft mounts, then fly a new log.',
      src: ['rulebook', 'freestyle'],
    }));
  }
  return out;
}

// ---------------------------------------------------------------------------- RPM filtering

function rpmRules(ctx) {
  const out = [];
  const f = ctx.cfg.filters;
  if (ctx.cfg.brushed) {
    out.push(rec({
      kind: 'advice',
      category: 'filter',
      severity: 'info',
      title: 'Brushed motors: no RPM filter',
      why: 'This quad runs brushed motors, which cannot do bidirectional DShot, so there is no RPM filtering. The dynamic notch and lowpass filters do all the work, which is why noise and motor heat matter even more here.',
      src: ['bf43', 'firmware'],
    }));
    return out;
  }
  if (!ctx.cfg.dshotBidir) {
    out.push(rec({
      kind: 'advice',
      category: 'filter',
      severity: 'medium',
      title: 'Turn on bidirectional DShot and RPM filtering',
      why: 'Betaflight officially recommends RPM filtering for best performance. It needs ESC firmware that supports bidirectional DShot (BLHeli_32, Bluejay, AM32). Turn it on in the Motors tab, check that RPM shows in the Motors tab with props off, then fly a new log. This app will not write it for you because the wrong ESC firmware stops the motors from arming.',
      src: ['oscarRpm', 'bf43'],
    }));
  } else if (f.rpmMinHz !== undefined && f.rpmFadeHz !== undefined) {
    const is5 = ctx.inputs.size === '5';
    const common = (f.rpmMinHz === 80 && f.rpmFadeHz === 50) || (f.rpmMinHz === 100 && f.rpmFadeHz === 70);
    if ((is5 && !common) || (!is5 && ctx.size.rpmNote)) {
      out.push(rec({
        kind: 'advice',
        category: 'filter',
        severity: 'info',
        title: 'RPM filter crossfade',
        why: `You are on rpm_filter_min_hz = ${f.rpmMinHz} and rpm_filter_fade_range_hz = ${f.rpmFadeHz}. ${ctx.size.rpmNote ?? ''} Big low-RPM quads go proportionally lower. Leaving this to you since it depends on the build.`.replace(/\s+/g, ' '),
        src: is5 ? ['bf43', 'oscarRpm'] : ['bf43', 'oscarRpm', ...ctx.size.src],
      }));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------- filters

function filterRules(ctx) {
  const out = [];
  const f = ctx.cfg.filters;
  const peaks = ctx.analysis.noise.peaks;
  const nyq = ctx.analysis.fs / 2;

  // Dynamic notch: cover non-motor resonances with ~20 Hz margin each side.
  const resonances = peaks.filter((p) => p.kind === 'frame' || (p.kind === 'unknown' && ctx.rpmOn));
  if (f.dynNotchCount !== undefined && f.dynNotchMin !== undefined && f.dynNotchMax !== undefined) {
    if (f.dynNotchCount === 0) {
      if (resonances.length) {
        out.push(rec({
          kind: 'advice',
          category: 'filter',
          severity: 'medium',
          title: 'Dynamic notch is off but there is frame resonance',
          why: `There is a fixed resonance around ${resonances.map((p) => Math.round(p.freq) + ' Hz').join(', ')}. Keep the dynamic notch on even with RPM filtering, it catches frame resonance RPM filtering cannot.`,
          src: ['bf43', 'oscarRpm'],
        }));
      }
    } else if (resonances.length) {
      const needMin = Math.max(60, Math.floor((Math.min(...resonances.map((p) => p.freq)) - 20) / 5) * 5);
      const needMax = Math.min(1000, Math.ceil((Math.max(...resonances.map((p) => p.freq)) + 20) / 5) * 5);
      const changes = [];
      if (needMin < f.dynNotchMin) changes.push({ name: 'dyn_notch_min_hz', from: f.dynNotchMin, to: needMin, group: 'notch' });
      if (needMax > f.dynNotchMax && needMax <= nyq) changes.push({ name: 'dyn_notch_max_hz', from: f.dynNotchMax, to: Math.max(200, needMax), group: 'notch' });
      if (changes.length) {
        const outside = resonances.filter((p) => p.freq - 20 < f.dynNotchMin || p.freq + 20 > f.dynNotchMax);
        out.push(rec({
          category: 'filter',
          severity: 'medium',
          title: 'Widen the dynamic notch range to cover the resonance',
          why: `${outside.length === 1 ? 'The resonance peak at' : 'Resonance peaks at'} ${outside.map((p) => Math.round(p.freq) + ' Hz').join(', ')} ${outside.length === 1 ? 'sits' : 'sit'} outside or right at the edge of the notch range (${f.dynNotchMin} to ${f.dynNotchMax} Hz). Covering ${outside.length === 1 ? 'it' : 'them'} with about 20 Hz margin each side lets the notch actually track ${outside.length === 1 ? 'it' : 'them'}.`,
          src: ['rulebook', 'bf43'],
          changes,
        }));
      }

      // Q: step it up while the peaks stay suppressed (with RPM), aim 300 to 450.
      if (ctx.rpmOn && f.dynNotchQ !== undefined) {
        const suppressed = resonances.every((p) => p.residualDb !== null && p.residualDb < 3 && (p.attenuationDb === null || p.attenuationDb > 6));
        if (suppressed && f.dynNotchQ < 450 && !ctx.heatHigh) {
          const to = Math.min(450, f.dynNotchQ + 50);
          out.push(rec({
            category: 'filter',
            severity: 'low',
            title: 'Narrow the dynamic notch a bit (higher Q)',
            why: `The resonance is well suppressed after filtering, so the notch can be narrower. Higher Q means less filter delay. Step Q up while the peaks stay suppressed; 300 to 450 is typical for freestyle with RPM filtering.`,
            src: ['rulebook', 'freestyle'],
            changes: [{ name: 'dyn_notch_q', from: f.dynNotchQ, to, group: 'notch', reducesFiltering: true }],
          }));
        } else if (!suppressed && f.dynNotchQ > 300) {
          out.push(rec({
            category: 'filter',
            severity: 'medium',
            title: 'Widen the dynamic notch (lower Q)',
            why: 'Some resonance still leaks through the filters. A lower Q gives a wider notch that holds onto the peak better.',
            src: ['rulebook', 'freestyle'],
            changes: [{ name: 'dyn_notch_q', from: f.dynNotchQ, to: Math.max(300, f.dynNotchQ - 50), group: 'notch' }],
          }));
        }
      }
    }

    // Notch count guidance
    if (f.dynNotchCount > 0) {
      const frameCount = resonances.length;
      if (ctx.rpmOn && f.dynNotchCount > 3) {
        out.push(rec({
          category: 'filter',
          severity: 'low',
          title: 'Fewer dynamic notches',
          why: `With RPM filtering, 1 notch is usually enough and sometimes 2 to 3. You have ${f.dynNotchCount}. Each notch adds delay.`,
          src: ['bf43', 'oscarRpm'],
          changes: [{ name: 'dyn_notch_count', from: f.dynNotchCount, to: Math.max(1, Math.min(3, frameCount || 1)), group: 'notch', reducesFiltering: true }],
        }));
      } else if (!ctx.rpmOn && f.dynNotchCount < 3) {
        out.push(rec({
          category: 'filter',
          severity: 'medium',
          title: 'More dynamic notches without RPM filtering',
          why: 'Without RPM filtering, the dynamic notch has to catch motor noise too. 3 to 4 notches is the usual setup.',
          src: ['bf43'],
          changes: [{ name: 'dyn_notch_count', from: f.dynNotchCount, to: 3, group: 'notch' }],
        }));
      }
    }
  }

  // Lowpass filters. Priority for removing delay: gyro LPF first, then notch, then D-term.
  const L = ctx.levels;
  // Rulebook section 3: log at 2 kHz for filter tuning. A slower log cannot see the noise a
  // filter reduction would let through, so reductions need at least ~2 kHz.
  const fastEnoughLog = ctx.analysis.fs >= MIN_FILTER_LOG_HZ;
  const quiet = L.gyroFilt === 'clean' && L.motor === 'clean' && L.dterm !== 'high' && ctx.motorTemp === 'cool' && !ctx.mechanicalSuspect;
  const cleanEnough = fastEnoughLog && quiet;
  const logRec = loggingRateRec(ctx, quiet, fastEnoughLog);
  if (logRec) out.push(logRec);

  if (L.gyroFilt === 'high') {
    out.push(gyroFilterRec(ctx, -10, 'Add a bit more gyro filtering', 'The filtered gyro (what the PID loop actually sees) is noisy. More gyro filtering protects the motors while you sort out the noise source.'));
  } else if (cleanEnough) {
    const r = gyroFilterRec(ctx, +10, 'Reduce gyro filtering one step', 'Noise is low and motors are cool, so there is room to cut filter delay. Gyro LPF is the first place to remove delay since it costs the most in propwash. Many quads can run the gyro slider well to the right in 4.3+. Hand-feel the motors after the next flight.', true);
    if (r) out.push(r);
  }

  if (L.dterm === 'high') {
    out.push(dtermFilterRec(ctx, -10, 'Add more D-term filtering', 'D-term noise is high, which heats motors. More D-term filtering first, then look for the noise source.'));
  } else if (cleanEnough && L.dterm === 'clean') {
    // Only one filter reduction per round: D-term waits until the gyro slider is maxed out.
    const gyroAtMax = ctx.gyroSlider ? ctx.cfg.simplified.gyroMult >= 200 : true;
    if (gyroAtMax || !out.some((r) => r.changes.some((c) => c.reducesFiltering && c.group.startsWith('gyro')))) {
      const r = dtermFilterRec(ctx, +10, 'Reduce D-term filtering one step', 'D-term noise is low and motors are cool. A D-term filter slider up to about 1.4 still knocks down most D noise while cutting delay. Feel the motors after the next flight.', true);
      if (r) out.push(r);
    }
  }

  return out.filter(Boolean);
}

// Rulebook section 3: 2 kHz logging for filter tuning. Filter reductions need a log this fast.
export const MIN_FILTER_LOG_HZ = 1900;
const SAMPLE_DIVISORS = [1, 2, 4, 8, 16]; // blackbox_sample_rate 1/1 .. 1/16 (settings.c, 4.3 to 2025.12)

// Whoop-size quads (size.fastLog): tiny high-KV motors can put noise near or above 1 kHz, past
// what a 2 kHz log shows. They log as fast as the board allows, capped at about 4 kHz (shows
// noise to 2 kHz) so small flash chips are not filled in seconds.
export const MAX_FAST_LOG_HZ = 4200;
const divisorOf = (rate) => Number(String(rate).split('/')[1]);
const kHz = (hz) => `${(hz / 1000).toFixed(1).replace(/\.0$/, '')} kHz`;

/**
 * blackbox_sample_rate to use on this PID loop, or null if it cannot reach about 2 kHz.
 * Normal: the slowest rate that still logs at about 2 kHz. fast: the fastest up to about 4 kHz.
 */
export function targetSampleRate(pidRateHz, { fast = false } = {}) {
  if (!pidRateHz) return null;
  const fits = SAMPLE_DIVISORS.filter((d) => pidRateHz / d >= MIN_FILTER_LOG_HZ);
  if (!fits.length) return null;
  if (!fast) return `1/${fits[fits.length - 1]}`;
  return `1/${fits.find((d) => pidRateHz / d <= MAX_FAST_LOG_HZ) ?? fits[fits.length - 1]}`;
}

function loggingRateRec(ctx, quiet, fastEnoughLog) {
  const fs = Math.round(ctx.analysis.fs);
  const cfg = ctx.cfg;
  const fast = !!ctx.size?.fastLog;
  const target = targetSampleRate(cfg.pidRateHz, { fast });
  // Only ever suggest logging faster than now, never slower.
  const faster = target && cfg.blackboxSampleRate && divisorOf(target) < divisorOf(cfg.blackboxSampleRate);
  if (fastEnoughLog && !(fast && faster)) return null;
  const lead = fastEnoughLog
    ? 'Whoop-size motors spin so fast that their noise can sit near or above 1 kHz.'
    : quiet
      ? 'Noise looks low, so there may be room to cut filter delay.'
      : 'Filter tuning needs a faster log.';
  const tail = fastEnoughLog ? 'A faster log shows all of it.' : 'so filtering is never reduced from it.';
  const base = `${lead} This log is ${fs} Hz, which only shows noise up to ${Math.round(fs / 2)} Hz${fastEnoughLog ? '. ' : ', '}${tail}`;
  if (faster) {
    const newHz = Math.round(cfg.pidRateHz / divisorOf(target));
    return rec({
      category: 'filter',
      severity: 'info',
      title: `Log at ${kHz(newHz)} for filter tuning`,
      why: `${base}${fast && !fastEnoughLog ? ' Small high-KV motors can make noise near or above 1 kHz, so whoop sizes log as fast as the board allows, up to about 4 kHz.' : ''} Your PID loop runs at ${kHz(cfg.pidRateHz)}, so a blackbox sample rate of ${target} logs at ${newHz} Hz. This only changes the logging rate, not how the quad flies. The flash fills about ${divisorOf(cfg.blackboxSampleRate) / divisorOf(target)}x faster, so download and erase between packs.`,
      src: ['rulebook', 'oscarBlackbox'],
      changes: [{ name: 'blackbox_sample_rate', from: cfg.blackboxSampleRate, to: target, group: 'logging' }],
    });
  }
  if (fastEnoughLog) return null;
  return rec({
    kind: 'advice',
    category: 'filter',
    severity: 'info',
    title: 'Log at 2 kHz to tune filters',
    why: target
      ? `${base} Set the blackbox logging rate to 2 kHz in the Blackbox tab and fly another pack.`
      : `${base} Your PID loop${cfg.pidRateHz ? ` runs at ${cfg.pidRateHz} Hz, which` : ''} cannot log at 2 kHz, so filter reductions stay off for this quad.`,
    src: ['rulebook', 'oscarBlackbox'],
  });
}

function gyroFilterRec(ctx, delta, title, why, reduces = false) {
  const f = ctx.cfg.filters;
  if (ctx.gyroSlider) {
    const from = ctx.cfg.simplified.gyroMult;
    const to = clampInto(from + delta, [10, 200]);
    if (to === from) return null;
    return rec({
      category: 'filter',
      severity: reduces ? 'low' : 'high',
      title,
      why,
      src: ['bf43', 'freestyle', 'rulebook'],
      changes: [{ name: 'simplified_gyro_filter_multiplier', from, to, group: 'gyroFilterSlider', reducesFiltering: reduces, ratio: to / from }],
      needsApply: true,
    });
  }
  // Raw: scale LPF1 (static or dynamic). LPF2 stays as the anti-aliasing filter.
  const scale = 1 + delta / 100;
  const changes = [];
  const add = (name, v, lo, hi) => {
    if (v) changes.push({ name, from: v, to: clampInto(Math.round(v * scale), [lo, hi]), group: 'gyroFilterRaw', reducesFiltering: reduces });
  };
  if (f.gyroLpf1DynMin) {
    add('gyro_lpf1_dyn_min_hz', f.gyroLpf1DynMin, 0, 1000);
    add('gyro_lpf1_dyn_max_hz', f.gyroLpf1DynMax, 0, 1000);
  } else if (f.gyroLpf1Hz) {
    add('gyro_lpf1_static_hz', f.gyroLpf1Hz, 0, 1000);
  } else if (!reduces && f.gyroLpf2Hz) {
    add('gyro_lpf2_static_hz', f.gyroLpf2Hz, 0, 1000);
  }
  const real = changes.filter((c) => c.to !== c.from);
  if (!real.length) return null;
  const touchesLpf2 = real.some((c) => c.name === 'gyro_lpf2_static_hz');
  return rec({
    category: 'filter',
    severity: reduces ? 'low' : 'high',
    title,
    why: why + (touchesLpf2 ? '' : ' Gyro LPF2 stays put, it is the anti-aliasing filter on 2k and 4k loops.'),
    src: ['bf43', 'rulebook'],
    changes: real,
  });
}

function dtermFilterRec(ctx, delta, title, why, reduces = false) {
  const f = ctx.cfg.filters;
  if (ctx.dtermSlider) {
    const from = ctx.cfg.simplified.dtermMult;
    // Freestyle guide: a D-term slider up to about 1.4 still attenuates most D noise.
    const to = reduces ? Math.min(140, from + delta) : Math.max(10, from + delta);
    if (reduces ? to <= from : to >= from) return null;
    return rec({
      category: 'filter',
      severity: reduces ? 'low' : 'high',
      title,
      why,
      src: ['freestyle', 'rulebook'],
      changes: [{ name: 'simplified_dterm_filter_multiplier', from, to, group: 'dtermFilterSlider', reducesFiltering: reduces, ratio: to / from }],
      needsApply: true,
    });
  }
  const scale = 1 + delta / 100;
  const changes = [];
  const add = (name, v) => {
    if (v) changes.push({ name, from: v, to: clampInto(Math.round(v * scale), [0, 1000]), group: 'dtermFilterRaw', reducesFiltering: reduces });
  };
  if (f.dtermLpf1DynMin) {
    add('dterm_lpf1_dyn_min_hz', f.dtermLpf1DynMin);
    add('dterm_lpf1_dyn_max_hz', f.dtermLpf1DynMax);
  } else if (f.dtermLpf1Hz) {
    add('dterm_lpf1_static_hz', f.dtermLpf1Hz);
  }
  add('dterm_lpf2_static_hz', f.dtermLpf2Hz);
  const real = changes.filter((c) => c.to !== c.from);
  if (!real.length) return null;
  return rec({ category: 'filter', severity: reduces ? 'low' : 'high', title, why, src: ['freestyle', 'rulebook'], changes: real });
}

// ---------------------------------------------------------------------------- PID

/** Classifies one axis' step response. */
export function classifyStep(m, targets) {
  if (!m) return { issue: 'none' };
  if (m.slowOvershootMs > targets.slowOvershootMs && m.peakMs > 60 && m.ringCount === 0 && m.overshootPct > targets.overshootNone) {
    return { issue: 'windup' };
  }
  if (m.overshootPct > targets.overshootMax) {
    return { issue: m.ringCount >= 1 ? 'ringing' : 'overshoot', severe: m.overshootPct > 2 * targets.overshootMax };
  }
  if (m.ringCount > targets.ringMax) return { issue: 'ringing', severe: false };
  if (m.overshootPct <= targets.overshootNone && Number.isFinite(m.riseMs) && m.riseMs > targets.riseSlowMs) {
    return { issue: 'slow' };
  }
  return { issue: 'ok' };
}

function pidChange(ctx, which, delta) {
  // which: 'd' | 'pi' | 'i' | 'pitchD' | 'pitchPI'
  const s = ctx.cfg.simplified;
  if (ctx.pidSliders) {
    const map = {
      d: ['simplified_d_gain', s.d],
      pi: ['simplified_pi_gain', s.pi],
      i: ['simplified_i_gain', s.i],
      pitchD: ['simplified_pitch_d_gain', s.pitchD],
      pitchPI: ['simplified_pitch_pi_gain', s.pitchPI],
    };
    const [name, from] = map[which];
    if (!(from > 0)) return null;
    const to = clampInto(round5(from + delta), [0, 200]);
    if (to === from) return null;
    return [{ name, from, to, group: 'pidSlider', slider: which }];
  }
  // Raw numbers: same relative step as one slider click (5%).
  const axes = which.startsWith('pitch') ? [1] : [0, 1];
  const term = which === 'd' || which === 'pitchD' ? 'D' : which === 'i' ? 'I' : 'P';
  const changes = [];
  for (const a of axes) {
    const ax = ctx.cfg.axes[a];
    const name = AXIS_NAMES[a];
    const scale = 1 + delta / 100;
    const bump = (v) => {
      const nv = Math.round(v * scale);
      return nv === v ? v + Math.sign(delta) : nv;
    };
    if (term === 'P') {
      changes.push({ name: `p_${name}`, from: ax.P, to: bump(ax.P), group: 'pidRaw', axis: a, term: 'P' });
      if (which === 'pi' || which === 'pitchPI') changes.push({ name: `i_${name}`, from: ax.I, to: bump(ax.I), group: 'pidRaw', axis: a, term: 'I' });
    } else if (term === 'I') {
      changes.push({ name: `i_${name}`, from: ax.I, to: bump(ax.I), group: 'pidRaw', axis: a, term: 'I' });
    } else {
      changes.push({ name: `d_${name}`, from: ax.D, to: bump(ax.D), group: 'pidRaw', axis: a, term: 'D' });
      // Keep the dynamic D partner in proportion.
      if (ctx.cfg.dScheme === 'd_min' && ax.dExtra > 0) changes.push({ name: `d_min_${name}`, from: ax.dExtra, to: bump(ax.dExtra), group: 'pidRaw', axis: a, term: 'Dx' });
      if (ctx.cfg.dScheme === 'd_max' && ax.dExtra > 0) changes.push({ name: `d_max_${name}`, from: ax.dExtra, to: bump(ax.dExtra), group: 'pidRaw', axis: a, term: 'Dx' });
    }
  }
  return changes;
}

function pidRules(ctx) {
  const out = [];
  const step = ctx.analysis.step;
  const t = ctx.targets;
  const roll = step.axes[0].all;
  const pitch = step.axes[1].all;
  const enough = (g) => g && g.resp && g.used >= MIN_WINDOWS_TO_ACT;

  if (!enough(roll) && !enough(pitch)) {
    out.push(rec({
      kind: 'advice',
      category: 'pid',
      severity: 'info',
      title: 'Not enough stick input for a step response',
      why: `The log needs more snappy roll and pitch moves (flips, rolls, quick direction changes) to measure the step response. Fly a pack with a mix of hard moves, ideally at least a minute of real flying, and log at 1 kHz or more.`,
      src: ['plasmatree', 'oscarBlackbox'],
    }));
    return out;
  }

  const rollC = enough(roll) ? classifyStep(roll.metrics, t) : { issue: 'none' };
  const pitchC = enough(pitch) ? classifyStep(pitch.metrics, t) : { issue: 'none' };
  const blockIncreases = ctx.mechanicalSuspect;
  const dpRatio = ctx.cfg.axes[0].P > 0 ? ctx.cfg.axes[0].baseD / ctx.cfg.axes[0].P : 0;
  const dRoomByRatio = dpRatio < ctx.maxDtoP - 0.02;
  // D is limited by how clean the build is. High heat indicators or motors the pilot says ran
  // hot-but-holdable: no D. Moderate noise in the log: one click at most (see clicks below).
  const canRaiseD = !ctx.heatHigh && ctx.motorTemp !== 'warm' && dRoomByRatio && !blockIncreases;

  const fmt = (m) => `overshoot ${m.overshootPct.toFixed(1)}%, rise ${Number.isFinite(m.riseMs) ? m.riseMs.toFixed(0) + ' ms' : 'n/a'}`;

  const addPid = (fields, which, delta) => {
    const changes = pidChange(ctx, which, delta);
    if (changes && changes.length) out.push(rec({ category: 'pid', severity: 'medium', ...fields, changes, needsApply: ctx.pidSliders }));
  };

  // Roll drives the master (both-axis) sliders, per the official advice to tune roll first.
  const main = rollC.issue !== 'none' ? { c: rollC, m: roll.metrics, label: 'Roll' } : { c: pitchC, m: pitch.metrics, label: 'Pitch' };
  const mainIsRoll = main.label === 'Roll';

  switch (main.c.issue) {
    case 'overshoot':
    case 'ringing': {
      const clicks = main.c.severe && !ctx.heatModerate ? 2 : 1;
      if (canRaiseD) {
        addPid({
          title: `More D to damp ${main.c.issue === 'ringing' ? 'the ringing' : 'the overshoot'}`,
          why: `${main.label} step response: ${fmt(main.m)}. Target for ${ctx.style.label.toLowerCase()} is under ${t.overshootMax}% (${ctx.style.stepTarget.toLowerCase().replace(/\.$/, '')}). Overshoot with ringing means more damping (D) is the first move. D is ${(dpRatio * 100).toFixed(0)}% of P so there is room.`,
          src: ['rulebook', 'bf43', 'plasmatree'],
        }, 'd', SLIDER_STEP * clicks);
      } else {
        const reason = ctx.heatHigh || ctx.motorTemp === 'warm'
          ? 'motors are already hot or D-term noise is high, so D cannot go higher'
          : !dRoomByRatio
            ? `D is already ${(dpRatio * 100).toFixed(0)}% of P, at the limit for a ${ctx.size.label} flown ${ctx.style.label.toLowerCase()}`
            : 'the hardware looks noisy';
        addPid({
          title: 'Less P to calm the overshoot',
          why: `${main.label} step response: ${fmt(main.m)}. Target is under ${t.overshootMax}%. The other fix would be more D, but ${reason}. So P comes down a click instead.`,
          src: ['rulebook', 'bf43'],
        }, 'pi', -SLIDER_STEP);
      }
      break;
    }
    case 'slow':
      if (ctx.heatHigh) {
        out.push(rec({
          kind: 'advice',
          category: 'pid',
          severity: 'info',
          title: 'Response is a little slow, but motors are hot',
          why: `${main.label} step response: ${fmt(main.m)} with no overshoot. Normally P would go up, but with hot motors that is a bad idea. Sort out heat first. If it is only stick lag feel, feedforward is the knob (tuned last).`,
          src: ['rulebook', 'bf43'],
        }));
      } else if (!blockIncreases) {
        addPid({
          title: 'More P for a sharper response',
          why: `${main.label} step response: ${fmt(main.m)} with no overshoot. Slow rise with no overshoot means P can come up. If it only feels like stick lag, feedforward is the other knob, but that is tuned last.`,
          src: ['rulebook', 'bf43'],
        }, 'pi', SLIDER_STEP);
      }
      break;
    case 'windup':
      out.push(...windupRecs(ctx, main));
      break;
    default:
      break;
  }

  // Pitch fine-tuning relative to roll (pitch sliders).
  if (mainIsRoll && enough(pitch) && enough(roll)) {
    const rm = roll.metrics;
    const pm = pitch.metrics;
    if (pm.overshootPct - rm.overshootPct > AXIS_MISMATCH.overshootPct && pm.overshootPct > t.overshootMax * 0.75) {
      if (canRaiseD) {
        addPid({
          title: 'A touch more D on pitch',
          why: `Pitch overshoots more than roll (pitch ${pm.overshootPct.toFixed(1)}% vs roll ${rm.overshootPct.toFixed(1)}%). When pitch responds differently from roll, the pitch sliders are the tool.`,
          src: ['rulebook', 'bf43', 'pidTab'],
        }, 'pitchD', SLIDER_STEP);
      } else {
        addPid({
          title: 'A touch less P on pitch',
          why: `Pitch overshoots more than roll (pitch ${pm.overshootPct.toFixed(1)}% vs roll ${rm.overshootPct.toFixed(1)}%). D is at its limit, so pitch P comes down a click.`,
          src: ['rulebook', 'bf43', 'pidTab'],
        }, 'pitchPI', -SLIDER_STEP);
      }
    } else if (
      Number.isFinite(pm.riseMs) && Number.isFinite(rm.riseMs) &&
      pm.riseMs - rm.riseMs > AXIS_MISMATCH.riseMs && pm.overshootPct <= rm.overshootPct + 1 && !ctx.heatHigh && !blockIncreases
    ) {
      addPid({
        title: 'A touch more P on pitch',
        why: `Pitch is slower than roll (rise ${pm.riseMs.toFixed(0)} ms vs ${rm.riseMs.toFixed(0)} ms) without extra overshoot. The pitch P/I slider evens that out.`,
        src: ['rulebook', 'pidTab'],
      }, 'pitchPI', SLIDER_STEP);
    }
  }

  // High throttle oscillation: TPA.
  const tpa = ctx.cfg.settings.tpaRate;
  const above = step.axes[0].aboveTpa;
  const below = step.axes[0].belowTpa;
  if (tpa !== undefined && above?.resp && below?.resp && above.used >= 6 && below.used >= 6) {
    const gap = above.metrics.overshootPct - below.metrics.overshootPct;
    if (gap > TPA_CHECK.overshootGapPct && above.metrics.overshootPct > t.overshootMax) {
      out.push(rec({
        category: 'throttle',
        severity: 'medium',
        title: 'More TPA for high throttle',
        why: `Roll overshoots more above the TPA breakpoint (${above.metrics.overshootPct.toFixed(1)}%) than below it (${below.metrics.overshootPct.toFixed(1)}%). That is the high-throttle oscillation TPA is for. If TPA ever has to get unusually large, reduce it and add thrust_linear instead.`,
        src: ['rulebook', 'bf43'],
        changes: [{ name: 'tpa_rate', from: tpa, to: Math.min(100, tpa + 5), group: 'setting' }],
      }));
    }
  }

  return out;
}

function windupRecs(ctx, main) {
  const out = [];
  const cur = ctx.cfg.settings.itermRelaxCutoff;
  const range = ctx.style.itermRelaxCutoff.range;
  const m = main.m;
  const why = `${main.label} step response overshoots slowly and takes ${m.slowOvershootMs.toFixed(0)} ms to come back. That slow overshoot after flips is I-term windup. The official fix order is iterm_relax_cutoff first, then I.`;
  if (cur !== undefined && cur > range[0]) {
    out.push(rec({
      category: 'iterm',
      severity: 'medium',
      title: 'Lower iterm_relax_cutoff to stop bounce-back',
      why,
      src: ['itermRelax', 'bf43', 'rulebook'],
      changes: [{ name: 'iterm_relax_cutoff', from: cur, to: Math.max(range[0], cur - 5), group: 'setting' }],
    }));
  } else {
    const changes = pidChange(ctx, 'i', -SLIDER_STEP);
    if (changes) {
      out.push(rec({
        category: 'iterm',
        severity: 'medium',
        title: 'A little less I',
        why: why + ' iterm_relax_cutoff is already at the low end for this style, so I comes down a click.',
        src: ['itermRelax', 'bf43', 'rulebook'],
        changes,
        needsApply: ctx.pidSliders,
      }));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------- feedforward + link

function linkRules(ctx) {
  const out = [];
  const st = ctx.cfg.settings;
  const keys = ctx.cfg.headerKeys;
  const hz = ctx.inputs.linkRateHz;
  if (!hz) return out;
  const avgNow = st.ffAveraging !== undefined ? FF_AVERAGING[st.ffAveraging] ?? String(st.ffAveraging) : undefined;
  let rule = null;
  if (hz >= 240 && hz <= 260) rule = COMMON.link[250];
  else if (hz >= 480 && hz <= 520) rule = COMMON.link[500];
  else if (hz >= 140 && hz <= 160) rule = COMMON.link[150];
  else if (hz < 240) rule = COMMON.link.lowNoAveraging;

  if (!rule) {
    out.push(rec({
      kind: 'advice',
      category: 'feedforward',
      severity: 'info',
      title: `Feedforward link settings for ${hz} Hz`,
      why: `The rulebook has explicit feedforward rules for 150, 250 and 500 Hz links and below 250 Hz. For ${hz} Hz there is no sourced rule yet, so your current feedforward_averaging (${avgNow ?? 'unknown'}) and smooth factor (${st.ffSmooth ?? 'unknown'}) are left alone.`,
      src: ['rulebook'],
    }));
    return out;
  }
  const changes = [];
  if (avgNow !== undefined && rule.averaging && avgNow !== rule.averaging) {
    changes.push({ name: keys.ffAveraging?.startsWith('ff_') ? 'feedforward_averaging' : keys.ffAveraging ?? 'feedforward_averaging', from: avgNow, to: rule.averaging, group: 'setting' });
  }
  if (rule.smooth && st.ffSmooth !== undefined) {
    const [lo, hi] = rule.smoothAcceptable;
    if (st.ffSmooth < lo || st.ffSmooth > hi) {
      changes.push({ name: keys.ffSmooth?.startsWith('ff_') ? 'feedforward_smooth_factor' : keys.ffSmooth ?? 'feedforward_smooth_factor', from: st.ffSmooth, to: clampInto(st.ffSmooth, rule.smooth), group: 'setting' });
    }
  }
  if (changes.length) {
    out.push(rec({
      category: 'feedforward',
      severity: 'medium',
      title: `Match feedforward to your ${hz} Hz link`,
      why: hz >= 480 && hz <= 520
        ? 'On a 500 Hz link the official notes say averaging MUST be 2_POINT, with a smooth factor of 65 to 70.'
        : hz >= 240 && hz <= 260
          ? 'On a 250 Hz link use 2_POINT averaging and a smooth factor of 40 to 50 (the 4.3 intro says 35 to 40).'
          : hz >= 140 && hz <= 160
            ? 'Old 150 Hz Crossfire links want 3_POINT averaging.'
            : 'Below 250 Hz, feedforward averaging is usually off.',
      src: rule.src,
      changes,
    }));
  }
  return out;
}

// ---------------------------------------------------------------------------- style setup

function styleRules(ctx) {
  const out = [];
  const st = ctx.cfg.settings;
  const keys = ctx.cfg.headerKeys;
  const s = ctx.style;
  const h = ctx.log.headers;

  const toward = (cur, range) => clampInto(cur, range);
  const size = ctx.size;

  // Size classes can override a style setting (rulebook section 11): undefined keeps the style
  // value, null means the sources disagree (no change), an array is the range for this size.
  const resolve = (sizeVal, styleSpec, opts = {}) => {
    if (sizeVal === undefined) return styleSpec;
    if (sizeVal === null) return null;
    return { range: sizeVal, src: size.src, sizeBased: true, onlyLower: opts.onlyLower };
  };

  const setting = (cur, spec, cliName, title, why, extra = {}) => {
    if (cur === undefined || !spec) return;
    const [lo, hi] = spec.range;
    if (cur >= lo && cur <= hi) return;
    if (spec.onlyLower && cur < lo) return;
    const rangeText = spec.sizeBased
      ? `the range for a ${size.label} is ${lo === hi ? lo : `${lo} to ${hi}`}`
      : `${s.label.toLowerCase()} range is ${lo} to ${hi}`;
    out.push(rec({
      category: 'setup',
      severity: 'low',
      title,
      why: `${why} Currently ${cur}, ${rangeText}.${spec.provisional ? ' (Provisional: the rulebook only says "low" here.)' : ''}`,
      src: spec.src,
      changes: [{ name: cliName, from: cur, to: toward(cur, spec.range), group: 'setting' }],
      ...extra,
    }));
  };

  setting(st.ffJitter, s.ffJitter, keys.ffJitter?.startsWith('ff_') ? 'feedforward_jitter_factor' : keys.ffJitter ?? 'feedforward_jitter_factor',
    'Feedforward jitter reduction for your style', 'Jitter reduction trades a little stick sharpness for smoothness.');

  // RC smoothing auto factor only matters in auto mode (setpoint cutoff 0).
  const manualCutoff = parseInt(h.rc_smoothing_setpoint_cutoff ?? '0', 10) > 0;
  if (st.rcSmoothing === 0) {
    out.push(rec({
      kind: 'advice',
      category: 'setup',
      severity: 'medium',
      title: 'RC smoothing is off',
      why: 'Keep RC smoothing on, always. Turn it back on in the Receiver tab (rc_smoothing = ON).',
      src: ['bf43', 'rulebook'],
    }));
  } else if (!manualCutoff) {
    setting(st.rcSmoothingAutoFactor, s.rcSmoothingAuto, keys.rcSmoothingAutoFactor === 'rc_smoothing_auto_factor_setpoint' ? 'rc_smoothing_auto_factor' : keys.rcSmoothingAutoFactor ?? 'rc_smoothing_auto_factor',
      'RC smoothing amount for your style', 'Auto RC smoothing factor sets how much stick input gets smoothed.');
  }

  const itermSpec = resolve(size.itermRelax, s.itermRelaxCutoff, { onlyLower: s.id === 'cinematic' });
  setting(st.itermRelaxCutoff, itermSpec, 'iterm_relax_cutoff', itermSpec?.sizeBased ? 'I-term relax cutoff for this size' : 'I-term relax cutoff for your style',
    'Lower values reduce bounce-back after flips, higher values hold tighter on fast moves.');
  if (itermSpec === null && size.itermRelaxNote && st.itermRelaxCutoff !== undefined) {
    out.push(rec({
      kind: 'advice',
      category: 'setup',
      severity: 'info',
      title: 'I-term relax cutoff',
      why: `Left alone at ${st.itermRelaxCutoff}. ${size.itermRelaxNote} If you get bounce-back after flips, lower it in small steps.`,
      src: [...size.src, 'itermRelax'],
    }));
  }

  const vbatSpec = resolve(size.vbatSag, COMMON.vbatSag);
  if (vbatSpec && st.vbatSag !== undefined && st.vbatSag < vbatSpec.range[0]) {
    const [lo, hi] = vbatSpec.range;
    out.push(rec({
      category: 'setup',
      severity: 'low',
      title: 'Turn on VBat sag compensation',
      why: `It keeps the quad feeling the same from full pack to empty, which makes tuning more consistent. Enable it before tuning. ${vbatSpec.sizeBased ? `Presets for a ${size.label} use ${lo === hi ? lo : `${lo} to ${hi}`}` : `Range is ${lo} to ${hi}`}, currently ${st.vbatSag}.`,
      src: vbatSpec.src,
      changes: [{ name: 'vbat_sag_compensation', from: st.vbatSag, to: lo, group: 'setting' }],
    }));
  }

  if (s.id === 'freestyle') {
    // The freestyle guide's TPA numbers are for 5 inch quads; presets for other sizes vary a lot.
    if (size.tpa === undefined) {
      setting(st.tpaRate, s.tpaRate, 'tpa_rate', 'Freestyle TPA rate', 'TPA lowers PIDs at high throttle.', { defaultOn: false });
      setting(st.tpaBreakpoint, s.tpaBreakpoint, 'tpa_breakpoint', 'Freestyle TPA breakpoint', 'Where TPA starts to kick in.', { defaultOn: false });
    }
    setting(st.thrustLinear, resolve(size.thrustLinear, s.thrustLinear), 'thrust_linear', 'Thrust linearization', 'Helps low-throttle authority. It depends on your ESC PWM frequency, and drop master PIDs a notch or two first if you add a lot.', { defaultOn: false });
    if (ctx.cfg.dshotBidir) {
      const idleSpec = resolve(size.dynIdle, s.dynIdle);
      setting(st.dynIdleMinRpm, idleSpec, keys.dynIdle === 'dynamic_idle_min_rpm' ? 'dyn_idle_min_rpm' : keys.dynIdle ?? 'dyn_idle_min_rpm',
        'Dynamic idle', 'Dynamic idle (in hundreds of RPM) helps late-pack wobbles on fast flips and zero-throttle stability.', { defaultOn: false });
      if (idleSpec === null && size.dynIdleNote && st.dynIdleMinRpm !== undefined) {
        out.push(rec({
          kind: 'advice',
          category: 'setup',
          severity: 'info',
          title: 'Dynamic idle',
          why: `Left alone at ${st.dynIdleMinRpm} (hundreds of RPM). ${size.dynIdleNote}`,
          src: size.src,
        }));
      }
    }
    // Dynamic D advice on clean builds
    const ax = ctx.cfg.axes[0];
    if (ax.peakD > ax.baseD && ctx.levels.dterm === 'clean' && ctx.levels.motor === 'clean') {
      out.push(rec({
        kind: 'advice',
        category: 'setup',
        severity: 'info',
        title: 'Consider disabling dynamic D for consistency',
        why: `Your D rises from ${ax.baseD} to ${ax.peakD} in fast moves. On a clean build the freestyle guide suggests D_max equal to base D (Dynamic Damping slider at 0) so the quad feels the same all the time.`,
        src: ['freestyle'],
      }));
    }
    if (st.antiGravityGain !== undefined) {
      out.push(rec({
        kind: 'advice',
        category: 'setup',
        severity: 'info',
        title: 'Anti-gravity',
        why: 'Anti-gravity is left alone. The official notes warn against raising it without careful testing because high values cause P and I wobble on throttle chops. The scale also changed between firmware versions, so this app does not touch it.',
        src: ['bf43', 'freestyle'],
      }));
    }
  }

  if (s.id === 'cinematic') {
    const cruise = ctx.analysis.stats.cruiseThrottle;
    if (cruise && st.tpaBreakpoint !== undefined) {
      const target = Math.round((1000 + cruise * 1000 - 50) / 10) * 10;
      if (Math.abs(target - st.tpaBreakpoint) > 50) {
        out.push(rec({
          category: 'setup',
          severity: 'low',
          defaultOn: false,
          title: 'Start TPA just below cruise throttle',
          why: `For cinematic flying, TPA starts just below cruise throttle. Your cruise throttle in this log is about ${(cruise * 100).toFixed(0)}%, so the breakpoint goes to about ${target}.`,
          src: ['rulebook', 'bf42'],
          changes: [{ name: 'tpa_breakpoint', from: st.tpaBreakpoint, to: clampInto(target, [1000, 2000]), group: 'setting' }],
        }));
      }
    }
    out.push(rec({
      kind: 'advice',
      category: 'mechanical',
      severity: 'info',
      title: 'Cinematic checklist',
      why: 'Mechanical stuff matters more here than tuning: stiff frame, balanced props, soft-mounted camera, and a big capacitor on the battery leads. Cinematic tunes usually run about 20% less P than a freestyle tune with the highest D the build tolerates (D close to P or up to 20% above).',
      src: ['bf42', 'rulebook'],
    }));
  }

  // Feedforward is tuned last and masks PID problems: advice only.
  const F = ctx.cfg.axes[0].F;
  if (s.feedforward && F && (F < s.feedforward.range[0] - 10 || F > s.feedforward.range[1] + 30)) {
    out.push(rec({
      kind: 'advice',
      category: 'feedforward',
      severity: 'info',
      title: 'Feedforward, once PIDs are done',
      why: `Roll feedforward is ${F}. The freestyle guide uses about 90 to 100, while the 4.3 notes say 120 to 130 is very snappy without overshoot. Feedforward masks PID problems, so leave it until P and D are settled.`,
      src: ['freestyle', 'bf43'],
    }));
  }

  return out;
}

// ---------------------------------------------------------------------------- version notes

function versionRules(ctx) {
  const out = [];
  const fw = ctx.cfg.firmware;
  if (fw.major === 2026 && fw.minor >= 6) {
    out.push(rec({
      kind: 'advice',
      category: 'version',
      severity: 'info',
      title: 'Betaflight 2026.6 note',
      why: 'If your FC has an IIM-42652 gyro, the 2026.6 notes said to reset PIDs and retune after updating. Also, Betaflight 2026.6 has an experimental Autotune tab. Its graphs are great, but this app makes its own decisions with safety caps instead of copying its numbers.',
      src: ['bf2026'],
    }));
  }
  if (ctx.analysis.isChirp) {
    out.push(rec({
      kind: 'advice',
      category: 'version',
      severity: 'info',
      title: 'CHIRP log detected',
      why: 'This is a CHIRP sweep log, which gives cleaner system ID than normal flying. The Frequency response tab is the most useful view here. Recommendations still go through the same caps and validator.',
      src: ['bf2026', 'rulebook'],
    }));
  }
  return out;
}

/** Main entry: returns ordered recommendations (unvalidated). */
export function buildRecommendations(log, analysis, inputs) {
  nextId = 0;
  const ctx = buildContext(log, analysis, inputs);
  if (!ctx.fwOk) {
    return {
      ctx,
      recs: [rec({
        kind: 'advice',
        category: 'version',
        severity: 'high',
        title: 'Firmware not supported for recommendations',
        why: `This log is from ${ctx.cfg.firmware.text}. The app supports Betaflight 4.3 and newer. The graphs still work, but no changes are suggested.`,
        src: ['rulebook'],
      })],
    };
  }
  const recs = [
    ...versionRules(ctx),
    ...mechanicalRules(ctx),
    ...rpmRules(ctx),
    ...filterRules(ctx),
    ...pidRules(ctx),
    ...linkRules(ctx),
    ...styleRules(ctx),
  ];
  return { ctx, recs };
}
