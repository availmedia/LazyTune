import { describe, it, expect } from './runner.js';
import { readConfig } from '../js/blackbox/flightlog.js';
import { buildRecommendations } from '../js/engine/rules.js';
import { validate } from '../js/engine/validator.js';
import { SIZES, SIZE_ORDER, getSize } from '../js/engine/styles.js';
import { SOURCES } from '../js/engine/sources.js';

const BASE = {
  'Firmware revision': 'Betaflight 4.5.1 (77d01ba3b) STM32F411',
  ff_weight: '120,125,120',
  dshot_bidir: '1',
  motor_pwm_protocol: '6',
  motor_poles: '12',
  rpm_filter_harmonics: '2',
  rpm_filter_min_hz: '100',
  rpm_filter_fade_range_hz: '50',
  dyn_notch_count: '2',
  dyn_notch_q: '300',
  dyn_notch_min_hz: '100',
  dyn_notch_max_hz: '700',
  gyro_lpf1_dyn_hz: '250,500',
  gyro_lpf2_static_hz: '500',
  dterm_lpf1_dyn_hz: '75,150',
  dterm_lpf2_static_hz: '150',
  simplified_pids_mode: '2',
  simplified_master_multiplier: '160',
  simplified_i_gain: '100',
  simplified_d_gain: '140',
  simplified_pi_gain: '100',
  simplified_dmax_gain: '0',
  simplified_feedforward_gain: '100',
  simplified_pitch_d_gain: '100',
  simplified_pitch_pi_gain: '100',
  simplified_dterm_filter: '1',
  simplified_dterm_filter_multiplier: '120',
  simplified_gyro_filter: '1',
  simplified_gyro_filter_multiplier: '60',
  iterm_relax_cutoff: '15',
  tpa_rate: '65',
  tpa_breakpoint: '1350',
  feedforward_averaging: '1',
  feedforward_smooth_factor: '65',
  feedforward_jitter_factor: '12',
  rc_smoothing: '1',
  rc_smoothing_auto_factor: '45',
  rc_smoothing_setpoint_cutoff: '0',
  vbat_sag_compensation: '0',
  thrust_linear: '0',
  dyn_idle_min_rpm: '0',
};

// UAV Tech whoop preset result: master 1.6, D 1.4, dmax 0 -> roll P72 D90, pitch P75 D103.
const WHOOP_PIDS = { rollPID: '72,128,90', pitchPID: '75,134,103', yawPID: '72,128,0', d_min: '90,103,0' };
// A stock 5 inch: roll P45 D40 (d_min 30)
const FIVE_PIDS = { rollPID: '45,80,40', pitchPID: '47,84,46', yawPID: '45,80,0', d_min: '30,34,0', simplified_master_multiplier: '100', simplified_d_gain: '100' };

function makeLog(overrides) {
  const headers = { ...BASE, ...overrides };
  for (const k of Object.keys(headers)) if (headers[k] === null) delete headers[k];
  return { headers, config: readConfig(headers) };
}

function analysis({ roll = {}, levels = {} } = {}) {
  const m = { steady: 1, peak: 1.02, peakMs: 40, overshootPct: 2, riseMs: 20, delayMs: 15, settleMs: 80, ringCount: 0, undershootPct: 0, slowOvershootMs: 0, ...roll };
  const g = { resp: new Float64Array(4), used: 40, metrics: m };
  const ax = { all: g, low: g, high: { resp: null, used: 0 }, belowTpa: { resp: null, used: 0 }, aboveTpa: { resp: null, used: 0 }, windows: 50, rejected: {} };
  return {
    fs: 2000,
    isChirp: false,
    step: { fs: 2000, axes: [ax, ax, ax], tpaThrottle: 0.35 },
    noise: { levels: { motor: 'clean', dterm: 'clean', gyroFilt: 'clean', gyroUnfilt: 'clean', ...levels }, peaks: [] },
    fr: [],
    stats: { cruiseThrottle: 0.4 },
  };
}

function run(log, an, inputs) {
  const full = { style: 'freestyle', size: '5', motorTemp: 'cool', linkRateHz: null, ...inputs };
  const { ctx, recs } = buildRecommendations(log, an, full);
  const enabled = recs.filter((r) => r.kind === 'change').map((r) => r.id); // include optional ones
  const v = validate(recs, ctx, enabled);
  const ok = recs.filter((r) => enabled.includes(r.id) && v.result.get(r.id).status !== 'blocked');
  const changes = Object.fromEntries(ok.flatMap((r) => r.changes).map((c) => [c.name, c]));
  return { ctx, recs, v, changes };
}

describe('Size classes: data', () => {
  it('every class is well formed and cites real sources', () => {
    const groups = new Set();
    for (const [id, s] of Object.entries(SIZES)) {
      groups.add(s.group);
      expect.ok(s.label && s.group, `${id} label/group`);
      expect.ok(s.riseScale > 0.5 && s.riseScale < 3, `${id} riseScale`);
      for (const key of ['itermRelax', 'dynIdle', 'thrustLinear', 'vbatSag']) {
        const v = s[key];
        expect.ok(v === undefined || v === null || (Array.isArray(v) && v.length === 2 && v[0] <= v[1]), `${id}.${key}`);
      }
      if (s.pid) {
        for (const axis of ['roll', 'pitch']) {
          const r = s.pid[axis];
          expect.ok(r.P[0] < r.P[1] && r.D[0] < r.D[1], `${id} ${axis} ranges ordered`);
        }
      }
      for (const src of s.src) expect.ok(SOURCES[src], `${id} source ${src} exists`);
    }
    expect.ok(groups.has('Whoops') && groups.has('Cinewhoops (ducted)') && groups.has('Open props'));
  });

  it('covers every quad the pilot flies', () => {
    for (const id of ['whoop65', 'whoop75', 'cine25', 'micro', '5', '6', '7', 'big', 'xclass', 'unlisted']) expect.ok(SIZES[id], id);
  });

  it('display order lists every class exactly once, smallest first', () => {
    expect.equal(SIZE_ORDER.length, Object.keys(SIZES).length);
    expect.equal(new Set(SIZE_ORDER).size, SIZE_ORDER.length);
    for (const id of SIZE_ORDER) expect.ok(SIZES[id], id);
    expect.equal(SIZE_ORDER[0], 'whoop65');
  });

  it('maps the old "other" choice to the limited class', () => {
    expect.equal(getSize('other'), SIZES.unlisted);
    expect.equal(getSize('nonsense'), SIZES.unlisted);
  });

  it('preset-derived whoop PIDs sit inside the whoop range and outside the 5 inch one', () => {
    const w = SIZES.whoop65.pid.roll;
    expect.between(72, w.P[0], w.P[1]);
    expect.between(90, w.D[0], w.D[1]);
    expect.ok(90 > SIZES['5'].pid.roll.D[1], 'a whoop D of 90 would be far outside the 5 inch range');
  });
});

describe('Size classes: rules', () => {
  const overshoot = { roll: { overshootPct: 10, ringCount: 1 } };

  it('whoop with D above P can still get more D (D/P ceiling 1.3)', () => {
    const { changes } = run(makeLog(WHOOP_PIDS), analysis(overshoot), { size: 'whoop65' });
    expect.equal(changes.simplified_d_gain?.to, 145, 'D slider up one click');
  });

  it('the same whoop tune treated as a 5 inch takes P down instead', () => {
    const { changes } = run(makeLog(WHOOP_PIDS), analysis(overshoot), { size: '5' });
    expect.ok(!changes.simplified_d_gain, 'no D increase');
    expect.equal(changes.simplified_pi_gain?.to, 95);
  });

  it('whoop freestyle: no dynamic idle or TPA numbers, VBat sag 100, thrust linear 20', () => {
    const { changes, recs } = run(makeLog(WHOOP_PIDS), analysis(), { size: 'whoop65' });
    expect.ok(!changes.dyn_idle_min_rpm, 'no dynamic idle change');
    expect.ok(recs.some((r) => r.kind === 'advice' && r.title === 'Dynamic idle'), 'dynamic idle advice instead');
    expect.ok(!changes.tpa_rate && !changes.tpa_breakpoint, 'no 5 inch TPA numbers');
    expect.equal(changes.vbat_sag_compensation?.to, 100);
    expect.equal(changes.thrust_linear?.to, 20);
    expect.ok(!changes.iterm_relax_cutoff, 'iterm relax left alone');
  });

  it('5 inch freestyle keeps the rulebook values', () => {
    const { changes } = run(makeLog(FIVE_PIDS), analysis(), { size: '5' });
    expect.equal(changes.dyn_idle_min_rpm?.to, 35);
    expect.equal(changes.tpa_rate?.to, 50);
    expect.equal(changes.vbat_sag_compensation?.to, 40);
  });

  it('7 inch: iterm relax 6 to 10 for every style, dynamic idle from 20', () => {
    expect.equal(run(makeLog(FIVE_PIDS), analysis(), { size: '7' }).changes.iterm_relax_cutoff?.to, 10);
    expect.equal(run(makeLog(FIVE_PIDS), analysis(), { size: '7', style: 'racing' }).changes.iterm_relax_cutoff?.to, 10);
    expect.equal(run(makeLog(FIVE_PIDS), analysis(), { size: '7' }).changes.dyn_idle_min_rpm?.to, 20);
  });

  it('X-class: iterm relax 3 to 5 and only cap checks on PIDs', () => {
    const { changes, v, recs } = run(makeLog(FIVE_PIDS), analysis(overshoot), { size: 'xclass' });
    expect.equal(changes.iterm_relax_cutoff?.to, 5);
    const pidRec = recs.find((r) => r.category === 'pid' && r.kind === 'change');
    expect.ok(v.result.get(pidRec.id).messages.some((m) => /No sourced P and D range|No sourced PID range/.test(m)));
  });

  it('bigger quads get more time before "slow rise" fires', () => {
    const slow = { roll: { overshootPct: 0, riseMs: 35 } };
    expect.equal(run(makeLog(FIVE_PIDS), analysis(slow), { size: '5' }).changes.simplified_pi_gain?.to, 105, '5 inch: P up');
    expect.ok(!run(makeLog(FIVE_PIDS), analysis(slow), { size: '7' }).changes.simplified_pi_gain, '7 inch: fine');
  });

  it('brushed whoop: no bidirectional DShot advice, more dynamic notches', () => {
    const { recs, changes } = run(makeLog({ ...WHOOP_PIDS, motor_pwm_protocol: '4', dshot_bidir: '0', rpm_filter_harmonics: '0' }), analysis(), { size: 'whoop65' });
    expect.ok(!recs.some((r) => /bidirectional DShot/i.test(r.title)), 'no DShot advice');
    expect.ok(recs.some((r) => /Brushed/.test(r.title)), 'brushed note');
    expect.equal(changes.dyn_notch_count?.to, 3);
  });

  it('range warnings name the size class', () => {
    const log = makeLog({ rollPID: '60,80,100', pitchPID: '62,84,100', yawPID: '60,80,0', d_min: '100,100,0', simplified_master_multiplier: '100', simplified_d_gain: '100' });
    const { recs, v } = run(log, analysis(overshoot), { size: '6' });
    const pidRec = recs.find((r) => r.category === 'pid' && r.kind === 'change');
    expect.ok(pidRec, 'a PID change');
    const msgs = v.result.get(pidRec.id).messages.join(' ');
    expect.ok(/6 inch/.test(msgs) || v.result.get(pidRec.id).status === 'ok', msgs);
  });
});
