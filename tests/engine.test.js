import { describe, it, expect } from './runner.js';
import { readConfig } from '../js/blackbox/flightlog.js';
import { buildRecommendations, buildContext, classifyStep, targetSampleRate } from '../js/engine/rules.js';
import { validate, predictPids, isForbidden } from '../js/engine/validator.js';
import { buildCli, buildUndoCli } from '../js/engine/cli.js';
import { STEP_TARGETS } from '../js/engine/thresholds.js';

const BASE_HEADERS = {
  'Firmware revision': 'Betaflight 4.5.1 (77d01ba3b) STM32F7X2',
  rollPID: '45,80,40',
  pitchPID: '47,84,46',
  yawPID: '45,80,0',
  d_min: '30,34,0',
  ff_weight: '120,125,120',
  dshot_bidir: '1',
  motor_poles: '14',
  rpm_filter_harmonics: '3',
  rpm_filter_min_hz: '100',
  rpm_filter_fade_range_hz: '50',
  dyn_notch_count: '1',
  dyn_notch_q: '300',
  dyn_notch_min_hz: '200',
  dyn_notch_max_hz: '600',
  gyro_lpf1_dyn_hz: '250,500',
  gyro_lpf1_static_hz: '250',
  gyro_lpf2_static_hz: '500',
  dterm_lpf1_dyn_hz: '75,150',
  dterm_lpf1_static_hz: '75',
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
  iterm_relax_cutoff: '15',
  tpa_rate: '65',
  tpa_breakpoint: '1350',
  feedforward_averaging: '0',
  feedforward_smooth_factor: '25',
  feedforward_jitter_factor: '7',
  rc_smoothing: '1',
  rc_smoothing_auto_factor: '30',
  rc_smoothing_setpoint_cutoff: '0',
  vbat_sag_compensation: '0',
  thrust_linear: '0',
  dyn_idle_min_rpm: '0',
  anti_gravity_gain: '80',
};

function makeLog(overrides = {}) {
  const headers = { ...BASE_HEADERS, ...overrides };
  for (const k of Object.keys(headers)) if (headers[k] === null) delete headers[k];
  return { headers, config: readConfig(headers) };
}

function metrics(m = {}) {
  return { steady: 1, peak: 1.02, peakMs: 40, overshootPct: 2, riseMs: 20, delayMs: 15, settleMs: 80, ringCount: 0, undershootPct: 0, slowOvershootMs: 0, ...m };
}

function group(m, used = 40) {
  return { resp: new Float64Array(10), used, metrics: metrics(m) };
}

function makeAnalysis({ roll = {}, pitch = {}, levels = {}, peaks = [], above = null, below = null, cruise = 0.35 } = {}) {
  const ax = (m) => ({ all: group(m), low: group(m), high: { resp: null, used: 0 }, belowTpa: below ? group(below, 20) : { resp: null, used: 0 }, aboveTpa: above ? group(above, 20) : { resp: null, used: 0 }, windows: 50, rejected: {} });
  return {
    fs: 2000,
    isChirp: false,
    step: { fs: 2000, axes: [ax(roll), ax(pitch), ax({})], tpaThrottle: 0.35 },
    noise: { levels: { motor: 'clean', dterm: 'clean', gyroFilt: 'clean', gyroUnfilt: 'clean', ...levels }, peaks },
    fr: [],
    stats: { cruiseThrottle: cruise },
  };
}

function run(log, analysis, inputs = {}) {
  const full = { style: 'freestyle', size: '5', motorTemp: 'cool', linkRateHz: null, ...inputs };
  const { ctx, recs } = buildRecommendations(log, analysis, full);
  const enabled = recs.filter((r) => r.kind === 'change' && r.defaultOn).map((r) => r.id);
  const v = validate(recs, ctx, enabled);
  const okRecs = recs.filter((r) => enabled.includes(r.id) && v.result.get(r.id).status !== 'blocked');
  const changes = Object.fromEntries(okRecs.flatMap((r) => r.changes).map((c) => [c.name, c]));
  return { ctx, recs, v, okRecs, changes };
}

const STEP_RINGING = { overshootPct: 20, ringCount: 3 };

describe('Rule engine: P and D', () => {
  it('underdamped response with sliders on: raises the D slider, capped at 10%', () => {
    const { changes, v, okRecs } = run(makeLog(), makeAnalysis({ roll: STEP_RINGING, pitch: STEP_RINGING }));
    expect.ok(changes.simplified_d_gain, 'D slider changed');
    expect.equal(changes.simplified_d_gain.to, 110, 'two clicks for a severe overshoot');
    expect.ok(!Object.keys(changes).some((n) => /^[pid]_(roll|pitch)/.test(n)), 'no raw PID edits');
    // Predicted D change exactly 10%
    expect.equal(v.predicted[0].D, 44);
    expect.ok(okRecs.length > 0);
  });

  it('hot motors: never raises D, takes P down instead', () => {
    const { changes, recs } = run(makeLog(), makeAnalysis({ roll: STEP_RINGING }), { motorTemp: 'hot' });
    expect.ok(!changes.simplified_d_gain, 'no D change');
    expect.equal(changes.simplified_pi_gain?.to, 95, 'P down one click');
    expect.ok(!recs.some((r) => r.changes.some((c) => c.reducesFiltering)), 'no filter reductions proposed');
  });

  it('D already at the ratio limit: takes P down', () => {
    const log = makeLog({ rollPID: '40,80,40', d_min: '0,0,0' }); // D/P = 1.0
    const { changes } = run(log, makeAnalysis({ roll: { overshootPct: 9, ringCount: 2 } }));
    expect.equal(changes.simplified_pi_gain?.to, 95);
    expect.ok(!changes.simplified_d_gain);
  });

  it('sliders off: edits raw numbers by about 5% and keeps d_min in proportion', () => {
    const log = makeLog({ simplified_pids_mode: '0' });
    const { changes } = run(log, makeAnalysis({ roll: { overshootPct: 9, ringCount: 2 } }));
    expect.equal(changes.d_roll?.to, 42, 'd_roll 40 * 1.05');
    expect.equal(changes.d_min_roll?.to, 32, 'd_min_roll 30 * 1.05 rounded');
    expect.equal(changes.d_pitch?.to, 48);
    expect.ok(!Object.keys(changes).some((n) => n.startsWith('simplified_') && /gain|multiplier/.test(n) && /_d_|pi_/.test(n)), 'no slider edits');
  });

  it('2025.12 logs keep d_max in proportion', () => {
    const log = makeLog({ 'Firmware revision': 'Betaflight 2025.12.1 (x) Y', simplified_pids_mode: '0', d_min: null, rollPID: '45,80,30', pitchPID: '47,84,34', d_max: '40,46,0' });
    const { changes } = run(log, makeAnalysis({ roll: { overshootPct: 9, ringCount: 2 } }));
    expect.equal(changes.d_roll?.to, 32, 'base D 30 up 5% rounds to 32');
    expect.equal(changes.d_max_roll?.to, 42);
  });

  it('slow rise without overshoot: more P', () => {
    const { changes } = run(makeLog(), makeAnalysis({ roll: { overshootPct: 0, riseMs: 45 }, pitch: { overshootPct: 0, riseMs: 45 } }));
    expect.equal(changes.simplified_pi_gain?.to, 105);
  });

  it('slow overshoot that fades late: iterm_relax_cutoff first', () => {
    const { changes } = run(makeLog(), makeAnalysis({ roll: { overshootPct: 5, peakMs: 120, slowOvershootMs: 150, ringCount: 0 } }));
    expect.equal(changes.iterm_relax_cutoff?.to, 10);
    expect.ok(!changes.simplified_i_gain);
  });

  it('pitch overshooting more than roll: pitch D slider', () => {
    const { changes } = run(makeLog(), makeAnalysis({ roll: { overshootPct: 3 }, pitch: { overshootPct: 11, ringCount: 1 } }));
    expect.equal(changes.simplified_pitch_d_gain?.to, 105);
  });

  it('high throttle overshoot: TPA up', () => {
    const { changes } = run(makeLog(), makeAnalysis({ roll: { overshootPct: 3 }, above: { overshootPct: 14 }, below: { overshootPct: 3 } }));
    expect.equal(changes.tpa_rate?.to, 70);
  });

  it('classifies step responses per style target', () => {
    expect.equal(classifyStep(metrics({ overshootPct: 8 }), STEP_TARGETS.racing).issue, 'ok');
    expect.equal(classifyStep(metrics({ overshootPct: 8 }), STEP_TARGETS.freestyle).issue, 'overshoot');
    expect.equal(classifyStep(metrics({ overshootPct: 3 }), STEP_TARGETS.cinematic).issue, 'overshoot');
  });

  it('firmware older than 4.3 gets no changes at all', () => {
    const { recs } = run(makeLog({ 'Firmware revision': 'Betaflight 4.2.11 (x) Y' }), makeAnalysis({ roll: STEP_RINGING }));
    expect.ok(recs.every((r) => r.kind !== 'change'));
  });
});

describe('Rule engine: filters', () => {
  it('motor temp not answered: no filter reductions', () => {
    const { recs } = run(makeLog(), makeAnalysis(), { motorTemp: 'unknown' });
    expect.ok(!recs.some((r) => r.changes.some((c) => c.reducesFiltering)));
  });

  it('clean and cool: one gyro filter slider step', () => {
    const { changes } = run(makeLog(), makeAnalysis());
    expect.equal(changes.simplified_gyro_filter_multiplier?.to, 110);
    expect.ok(!changes.simplified_dterm_filter_multiplier, 'D-term waits for the gyro');
  });

  it('a 1 kHz log never reduces filtering, it asks for a 2 kHz log instead', () => {
    const an = makeAnalysis();
    an.fs = 1000;
    const { recs } = run(makeLog(), an);
    expect.ok(!recs.some((r) => r.changes.some((c) => c.reducesFiltering)), 'no reductions');
    expect.ok(recs.some((r) => /2 kHz/.test(r.title)), 'advice to log at 2 kHz');
  });

  it('whoop sizes log as fast as the board allows (up to about 4 kHz); bigger quads stay at 2 kHz', () => {
    // 8 kHz PID loop logging every 4th loop = 2 kHz
    const log = makeLog({ looptime: '125', pid_process_denom: '1', 'P interval': '4' });
    const logRec = (recs) => recs.find((r) => r.changes.some((c) => c.name === 'blackbox_sample_rate'));
    for (const size of ['whoop65', 'whoop75', 'cine25']) {
      const r = logRec(run(log, makeAnalysis(), { size }).recs);
      expect.ok(r, `${size}: faster log offered`);
      expect.equal(r.changes[0].from, '1/4');
      expect.equal(r.changes[0].to, '1/2', '4 kHz, not 8 kHz');
      expect.ok(/4 kHz/.test(r.title), r.title);
    }
    for (const size of ['5', '6', 'micro']) expect.ok(!logRec(run(log, makeAnalysis(), { size }).recs), `${size}: 2 kHz is enough`);
    // Never suggests logging slower than now
    const already = makeLog({ looptime: '125', pid_process_denom: '1', 'P interval': '1' });
    expect.ok(!logRec(run(already, makeAnalysis(), { size: 'whoop65' }).recs), 'already at 8 kHz: left alone');
    // Fast-size targets
    expect.equal(targetSampleRate(8000, { fast: true }), '1/2');
    expect.equal(targetSampleRate(4000, { fast: true }), '1/1');
    expect.equal(targetSampleRate(3200, { fast: true }), '1/1');
    expect.equal(targetSampleRate(1000, { fast: true }), null);
  });

  it('high D-term noise: adds D-term filtering, never removes it', () => {
    const { changes, recs } = run(makeLog(), makeAnalysis({ levels: { dterm: 'high' } }));
    expect.equal(changes.simplified_dterm_filter_multiplier?.to, 90);
    expect.ok(!recs.some((r) => r.changes.some((c) => c.reducesFiltering)));
  });

  it('frame resonance below the notch range widens it with margin', () => {
    const peaks = [{ freq: 152, kind: 'frame', prominence: 12, residualDb: 1, attenuationDb: 12 }];
    const { changes, recs } = run(makeLog(), makeAnalysis({ peaks: [...peaks, { freq: 330, kind: 'frame', prominence: 8, residualDb: 1, attenuationDb: 12 }] }));
    expect.equal(changes.dyn_notch_min_hz?.to, 130);
    const why = recs.find((r) => r.changes.some((c) => c.name === 'dyn_notch_min_hz')).why;
    expect.ok(/152 Hz/.test(why) && !/330 Hz/.test(why), `only the peak outside the range is named: ${why}`);
  });

  it('raw filters when the gyro slider is off', () => {
    const { changes } = run(makeLog({ simplified_gyro_filter: '0' }), makeAnalysis());
    expect.equal(changes.gyro_lpf1_dyn_min_hz?.to, 275);
    expect.equal(changes.gyro_lpf1_dyn_max_hz?.to, 550);
    expect.ok(!changes.gyro_lpf2_static_hz, 'LPF2 anti-alias filter untouched');
  });
});

describe('Rule engine: style and link', () => {
  it('500 Hz link: 2_POINT averaging and smooth factor 65 to 70', () => {
    const { changes } = run(makeLog(), makeAnalysis(), { linkRateHz: 500 });
    expect.equal(changes.feedforward_averaging?.to, '2_POINT');
    expect.equal(changes.feedforward_smooth_factor?.to, 65);
  });

  it('250 Hz link: smooth factor into 40 to 50', () => {
    const { changes } = run(makeLog(), makeAnalysis(), { linkRateHz: 250 });
    expect.equal(changes.feedforward_smooth_factor?.to, 40);
  });

  it('150 Hz Crossfire: 3_POINT', () => {
    const { changes } = run(makeLog(), makeAnalysis(), { linkRateHz: 150 });
    expect.equal(changes.feedforward_averaging?.to, '3_POINT');
  });

  it('freestyle jitter and RC smoothing ranges', () => {
    const { changes, recs } = run(makeLog(), makeAnalysis());
    expect.equal(changes.feedforward_jitter_factor?.to, 12);
    expect.ok(!changes.rc_smoothing_auto_factor, '30 is already in 30 to 60');
    expect.equal(changes.vbat_sag_compensation?.to, 40);
    expect.ok(recs.some((r) => r.changes.some((c) => c.name === 'tpa_rate') && !r.defaultOn), 'TPA style change is optional');
  });

  it('racing raises iterm relax cutoff into 20 to 30', () => {
    const { changes } = run(makeLog(), makeAnalysis(), { style: 'racing' });
    expect.equal(changes.iterm_relax_cutoff?.to, 20);
    expect.equal(changes.feedforward_jitter_factor, undefined, '7 is inside racing 5 to 7');
  });

  it('cinematic lowers iterm relax but never raises a low one', () => {
    expect.equal(run(makeLog(), makeAnalysis(), { style: 'cinematic' }).changes.iterm_relax_cutoff?.to, 10);
    expect.equal(run(makeLog({ iterm_relax_cutoff: '3' }), makeAnalysis(), { style: 'cinematic' }).changes.iterm_relax_cutoff, undefined);
  });

  it('manual RC smoothing cutoff: auto factor left alone', () => {
    const { changes } = run(makeLog({ rc_smoothing_auto_factor: '200', rc_smoothing_setpoint_cutoff: '25' }), makeAnalysis());
    expect.ok(!changes.rc_smoothing_auto_factor);
  });
});

describe('Safety validator', () => {
  const log = makeLog();
  const analysis = makeAnalysis();
  const ctx = buildContext(log, analysis, { style: 'freestyle', size: '5', motorTemp: 'cool' });
  const mk = (id, changes, extra = {}) => ({ id, kind: 'change', title: id, changes, src: [], defaultOn: true, ...extra });

  it('blocks more than 10% on D in a round, even split across two recommendations', () => {
    const a = mk('a', [{ name: 'simplified_d_gain', from: 100, to: 110, group: 'pidSlider', slider: 'd' }]);
    const b = mk('b', [{ name: 'simplified_master_multiplier', from: 100, to: 105, group: 'pidSlider', slider: 'master' }]);
    const { result } = validate([a, b], ctx, ['a', 'b']);
    expect.equal(result.get('a').status === 'blocked', false);
    expect.equal(result.get('b').status, 'blocked');
    const big = mk('c', [{ name: 'simplified_d_gain', from: 100, to: 120, group: 'pidSlider', slider: 'd' }]);
    expect.equal(validate([big], ctx, ['c']).result.get('c').status, 'blocked');
  });

  it('never mixes slider and raw PID edits', () => {
    const raw = mk('r', [{ name: 'p_roll', from: 45, to: 47, group: 'pidRaw' }]);
    expect.equal(validate([raw], ctx, ['r']).result.get('r').status, 'blocked');
  });

  it('never touches rates, modes, failsafe or receiver settings', () => {
    for (const name of ['roll_rc_rate', 'rc_expo', 'roll_srate', 'failsafe_delay', 'serialrx_provider', 'rates_type', 'roll_rate_limit', 'thr_mid', 'rssi_channel']) {
      expect.ok(isForbidden(name), `${name} forbidden`);
      const r = mk('x', [{ name, from: 1, to: 2, group: 'setting' }]);
      expect.equal(validate([r], ctx, ['x']).result.get('x').status, 'blocked', name);
    }
    expect.ok(!isForbidden('feedforward_max_rate_limit'));
    expect.ok(!isForbidden('rc_smoothing_auto_factor'));
  });

  it('blocks unknown setting names and out of range values', () => {
    expect.equal(validate([mk('u', [{ name: 'made_up_setting', from: 1, to: 2, group: 'setting' }])], ctx, ['u']).result.get('u').status, 'blocked');
    expect.equal(validate([mk('q', [{ name: 'dyn_notch_min_hz', from: 200, to: 20, group: 'notch' }])], ctx, ['q']).result.get('q').status, 'blocked');
    expect.equal(validate([mk('s', [{ name: 'feedforward_averaging', from: 'OFF', to: '9_POINT', group: 'setting' }])], ctx, ['s']).result.get('s').status, 'blocked');
  });

  it('never reduces filtering with high heat indicators', () => {
    const hot = buildContext(makeLog(), makeAnalysis({ levels: { motor: 'high' } }), { style: 'freestyle', size: '5', motorTemp: 'cool' });
    const r = mk('f', [{ name: 'simplified_dterm_filter_multiplier', from: 100, to: 110, group: 'dtermFilterSlider', reducesFiltering: true }]);
    expect.equal(validate([r], hot, ['f']).result.get('f').status, 'blocked');
    const more = mk('g', [{ name: 'simplified_dterm_filter_multiplier', from: 100, to: 90, group: 'dtermFilterSlider' }]);
    expect.ok(validate([more], hot, ['g']).result.get('g').status !== 'blocked', 'adding filtering is fine');
  });

  it('two recommendations changing the same setting: second one blocked', () => {
    const a = mk('a', [{ name: 'iterm_relax_cutoff', from: 15, to: 10, group: 'setting' }]);
    const b = mk('b', [{ name: 'iterm_relax_cutoff', from: 15, to: 12, group: 'setting' }]);
    const { result } = validate([a, b], ctx, ['a', 'b']);
    expect.equal(result.get('b').status, 'blocked');
  });

  it('predicts PIDs with Betaflight slider maths', () => {
    const p = predictPids(log.config, [
      { name: 'simplified_master_multiplier', to: 110 },
      { name: 'simplified_pitch_pi_gain', to: 105 },
    ]);
    expect.equal(p[0].P, 50, 'roll P 45 * 1.1');
    expect.equal(p[1].P, 54, 'pitch P 47 * 1.1 * 1.05');
    expect.equal(p[0].baseD, 33, 'base D scales with master');
    expect.equal(p[2].P, 50, 'yaw follows in RPY mode');
    const rp = predictPids(makeLog({ simplified_pids_mode: '1' }).config, [{ name: 'simplified_master_multiplier', to: 110 }]);
    expect.equal(rp[2].P, 45, 'yaw untouched in RP mode');
  });
});

describe('CLI output', () => {
  const meta = { craft: 'TESTQUAD', style: 'Freestyle', firmware: 'Betaflight 4.5.1', fileName: 'LOG00001.BBL', date: '2026-10-16 12:00' };
  const recs = [
    { id: 'a', title: 'More D', changes: [{ name: 'simplified_d_gain', from: 100, to: 105 }] },
    { id: 'b', title: 'Relax', changes: [{ name: 'iterm_relax_cutoff', from: 15, to: 10 }] },
  ];

  it('writes backup instructions, settings, sliders, apply and save', () => {
    const cli = buildCli(recs, meta);
    expect.ok(/diff all/.test(cli), 'backup instruction');
    const lines = cli.split('\n').filter((l) => l && !l.startsWith('#'));
    expect.arrayEqual(lines, ['set simplified_d_gain = 105', 'set iterm_relax_cutoff = 10', 'simplified_tuning apply', 'save']);
    expect.ok(!/—/.test(cli), 'no em dashes');
  });

  it('undo puts every value back', () => {
    const undo = buildUndoCli(recs, meta);
    const lines = undo.split('\n').filter((l) => l && !l.startsWith('#'));
    expect.arrayEqual(lines, ['set iterm_relax_cutoff = 15', 'set simplified_d_gain = 100', 'simplified_tuning apply', 'save']);
  });

  it('no apply command when no slider changed', () => {
    const cli = buildCli([recs[1]], meta);
    expect.ok(!/simplified_tuning apply/.test(cli));
    expect.equal(buildCli([], meta), '');
  });
});
