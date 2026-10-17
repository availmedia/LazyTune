// Test double for the Betaflight CLI (behaviour from firmware src/main/cli/cli.c):
// echo, "\r\n# " prompt, set/get/diff all/profile/simplified_tuning apply/save/exit/
// defaults nosave, RAM vs saved config, reboot on save and exit.

const PROFILE = 'profile';
const RATE = 'rate';
const MASTER = 'master';

const AXES = ['roll', 'pitch', 'yaw'];
const PID_DEFAULTS = {
  roll: { p: 45, i: 80, d: 40, f: 120, d_min: 30 },
  pitch: { p: 47, i: 84, d: 46, f: 125, d_min: 34 },
  yaw: { p: 45, i: 80, d: 0, f: 120, d_min: 0 },
};

/** name -> [section, default] */
export function settingSchema() {
  const s = {};
  for (const a of AXES) for (const k of ['p', 'i', 'd', 'f', 'd_min']) s[`${k}_${a}`] = [PROFILE, String(PID_DEFAULTS[a][k])];
  Object.assign(s, {
    simplified_pids_mode: [PROFILE, 'RPY'],
    simplified_master_multiplier: [PROFILE, '100'],
    simplified_i_gain: [PROFILE, '100'],
    simplified_d_gain: [PROFILE, '100'],
    simplified_pi_gain: [PROFILE, '100'],
    simplified_dmax_gain: [PROFILE, '100'],
    simplified_feedforward_gain: [PROFILE, '100'],
    simplified_pitch_d_gain: [PROFILE, '100'],
    simplified_pitch_pi_gain: [PROFILE, '100'],
    simplified_dterm_filter: [PROFILE, 'ON'],
    simplified_dterm_filter_multiplier: [PROFILE, '100'],
    simplified_gyro_filter: [MASTER, 'ON'],
    simplified_gyro_filter_multiplier: [MASTER, '100'],
    gyro_lpf1_static_hz: [MASTER, '250'],
    gyro_lpf1_dyn_min_hz: [MASTER, '250'],
    gyro_lpf1_dyn_max_hz: [MASTER, '500'],
    gyro_lpf2_static_hz: [MASTER, '500'],
    dterm_lpf1_static_hz: [PROFILE, '75'],
    dterm_lpf1_dyn_min_hz: [PROFILE, '75'],
    dterm_lpf1_dyn_max_hz: [PROFILE, '150'],
    dterm_lpf2_static_hz: [PROFILE, '150'],
    dyn_notch_count: [MASTER, '3'],
    dyn_notch_q: [MASTER, '300'],
    dyn_notch_min_hz: [MASTER, '100'],
    dyn_notch_max_hz: [MASTER, '600'],
    iterm_relax_cutoff: [PROFILE, '15'],
    feedforward_averaging: [PROFILE, 'OFF'],
    feedforward_smooth_factor: [PROFILE, '65'],
    feedforward_jitter_factor: [PROFILE, '7'],
    rc_smoothing_auto_factor: [MASTER, '30'],
    tpa_rate: [PROFILE, '65'],
    tpa_breakpoint: [PROFILE, '1350'],
    thrust_linear: [PROFILE, '0'],
    dyn_idle_min_rpm: [PROFILE, '0'],
    vbat_sag_compensation: [PROFILE, '0'],
    anti_gravity_gain: [PROFILE, '80'],
    // Things the app must never touch
    rates_type: [RATE, 'ACTUAL'],
    roll_rc_rate: [RATE, '7'],
    pitch_rc_rate: [RATE, '7'],
    roll_srate: [RATE, '67'],
    roll_expo: [RATE, '0'],
    failsafe_delay: [MASTER, '15'],
    serialrx_provider: [MASTER, 'CRSF'],
    name: [MASTER, '-'],
    blackbox_sample_rate: [MASTER, '1/4'],
  });
  return s;
}

const LOOKUPS = {
  feedforward_averaging: ['OFF', '2_POINT', '3_POINT', '4_POINT'],
  simplified_pids_mode: ['OFF', 'RP', 'RPY'],
  simplified_dterm_filter: ['OFF', 'ON'],
  simplified_gyro_filter: ['OFF', 'ON'],
  rates_type: ['BETAFLIGHT', 'RACEFLIGHT', 'KISS', 'ACTUAL', 'QUICK'],
  serialrx_provider: ['SBUS', 'CRSF', 'GHST'],
  blackbox_sample_rate: ['1/1', '1/2', '1/4', '1/8', '1/16'],
};

const DEFAULT_OTHER = ['feature -AIRMODE', 'serial 0 64 115200 57600 0 115200', 'aux 0 0 0 1700 2100 0 0', 'aux 1 1 1 900 1300 0 0'];

function blankConfig(schema) {
  const c = { master: new Map(), profiles: [new Map(), new Map(), new Map(), new Map()], rates: [new Map(), new Map(), new Map(), new Map()], other: [...DEFAULT_OTHER], activeProfile: 0, activeRate: 0 };
  for (const [name, [section, def]] of Object.entries(schema)) {
    if (section === MASTER) c.master.set(name, def);
    else if (section === PROFILE) for (const p of c.profiles) p.set(name, def);
    else for (const r of c.rates) r.set(name, def);
  }
  return c;
}

function clone(c) {
  return {
    master: new Map(c.master),
    profiles: c.profiles.map((p) => new Map(p)),
    rates: c.rates.map((r) => new Map(r)),
    other: [...c.other],
    activeProfile: c.activeProfile,
    activeRate: c.activeRate,
  };
}

export class FakeCli {
  /**
   * overrides: { master: {name: value}, profile: {name: value} (active profile), rate: {...}, profiles: {1: {...}} }
   * faults: { applyTouchesRates, refuseSet: name, unplugOnSet: name, dropSaveReply, saveDoesNotStick }
   */
  constructor({ version = '4.5.1', board = 'GEPRCF722', manufacturer = 'GEPR', overrides = {}, faults = {} } = {}) {
    this.schema = settingSchema();
    this.version = version;
    this.board = board;
    this.manufacturer = manufacturer;
    this.faults = faults;
    this.defaults = blankConfig(this.schema);
    const c = clone(this.defaults);
    for (const [k, v] of Object.entries(overrides.master ?? {})) c.master.set(k, String(v));
    for (const [k, v] of Object.entries(overrides.profile ?? {})) c.profiles[0].set(k, String(v));
    for (const [k, v] of Object.entries(overrides.rate ?? {})) c.rates[0].set(k, String(v));
    for (const [idx, vals] of Object.entries(overrides.profiles ?? {})) for (const [k, v] of Object.entries(vals)) c.profiles[idx].set(k, String(v));
    this.saved = c; // what is in EEPROM
    this.ram = clone(c);
    this.saves = 0;
    this.exits = 0;
    this.commands = [];
  }

  boot() {
    this.ram = clone(this.saved);
  }

  get(name, cfg = this.ram) {
    const [section] = this.schema[name];
    if (section === MASTER) return cfg.master.get(name);
    if (section === PROFILE) return cfg.profiles[cfg.activeProfile].get(name);
    return cfg.rates[cfg.activeRate].get(name);
  }

  setValue(name, value, cfg = this.ram) {
    const [section] = this.schema[name];
    if (section === MASTER) cfg.master.set(name, value);
    else if (section === PROFILE) cfg.profiles[cfg.activeProfile].set(name, value);
    else cfg.rates[cfg.activeRate].set(name, value);
  }

  /** Same maths as simplified_tuning.c, applied to every profile with sliders on. */
  applySimplified() {
    const cfg = this.ram;
    cfg.profiles.forEach((p) => {
      const mode = p.get('simplified_pids_mode');
      if (mode !== 'OFF') {
        const g = (k) => Number(p.get(k)) / 100;
        const m = g('simplified_master_multiplier');
        const maxAxis = mode === 'RPY' ? 2 : 1;
        for (let ax = 0; ax <= maxAxis; ax++) {
          const a = AXES[ax];
          const pitchD = a === 'pitch' ? g('simplified_pitch_d_gain') : 1;
          const pitchPI = a === 'pitch' ? g('simplified_pitch_pi_gain') : 1;
          const d = PID_DEFAULTS[a];
          p.set(`p_${a}`, String(Math.trunc(d.p * m * g('simplified_pi_gain') * pitchPI)));
          p.set(`i_${a}`, String(Math.trunc(d.i * m * g('simplified_pi_gain') * g('simplified_i_gain') * pitchPI)));
          p.set(`d_${a}`, String(Math.trunc(d.d * m * g('simplified_d_gain') * pitchD)));
          p.set(`f_${a}`, String(Math.trunc(d.f * m * pitchPI * g('simplified_feedforward_gain'))));
          p.set(`d_min_${a}`, String(Math.trunc(d.d_min * m * g('simplified_d_gain') * pitchD)));
        }
      }
      if (p.get('simplified_dterm_filter') === 'ON') {
        const k = Number(p.get('simplified_dterm_filter_multiplier')) / 100;
        p.set('dterm_lpf1_dyn_min_hz', String(Math.trunc(75 * k)));
        p.set('dterm_lpf1_dyn_max_hz', String(Math.trunc(150 * k)));
        p.set('dterm_lpf1_static_hz', String(Math.trunc(75 * k)));
        p.set('dterm_lpf2_static_hz', String(Math.trunc(150 * k)));
      }
    });
    if (cfg.master.get('simplified_gyro_filter') === 'ON') {
      const k = Number(cfg.master.get('simplified_gyro_filter_multiplier')) / 100;
      cfg.master.set('gyro_lpf1_dyn_min_hz', String(Math.trunc(250 * k)));
      cfg.master.set('gyro_lpf1_dyn_max_hz', String(Math.trunc(500 * k)));
      cfg.master.set('gyro_lpf1_static_hz', String(Math.trunc(250 * k)));
      cfg.master.set('gyro_lpf2_static_hz', String(Math.trunc(500 * k)));
    }
    if (this.faults.applyTouchesRates) cfg.rates[cfg.activeRate].set('roll_rc_rate', '12');
  }

  diffAll(cfg = this.ram) {
    const out = ['# version', `# Betaflight / STM32F7X2 (S7X2) ${this.version} May 23 2025 / 11:24:18 (77d01ba3b) MSP API: 1.46`, '', '# start the command batch', 'batch start', '', `board_name ${this.board}`, `manufacturer_id ${this.manufacturer}`, 'mcu_id 0035003a3033510b32353834', 'signature', '', `# name: ${cfg.master.get('name')}`, ''];
    for (const l of cfg.other) out.push(l);
    out.push('', '# master');
    for (const [k, v] of cfg.master) if (v !== this.defaults.master.get(k)) out.push(`set ${k} = ${v}`);
    cfg.profiles.forEach((p, i) => {
      out.push('', `# profile ${i}`, `profile ${i}`, '');
      for (const [k, v] of p) if (v !== this.defaults.profiles[i].get(k)) out.push(`set ${k} = ${v}`);
    });
    cfg.rates.forEach((r, i) => {
      out.push('', `# rateprofile ${i}`, `rateprofile ${i}`, '');
      for (const [k, v] of r) if (v !== this.defaults.rates[i].get(k)) out.push(`set ${k} = ${v}`);
    });
    out.push('', '# restore original profile selection', `profile ${cfg.activeProfile}`, `rateprofile ${cfg.activeRate}`, '', '# end the command batch', 'batch end');
    return out.join('\r\n');
  }

  validValue(name, value) {
    if (LOOKUPS[name]) return LOOKUPS[name].includes(value.toUpperCase());
    if (name === 'name') return value.length > 0 && value.length <= 16;
    return /^-?\d+$/.test(value) && Number(value) >= 0 && Number(value) <= 2000;
  }

  /** Runs one command. Returns { out, reboot } where reboot is 'save' | 'exit' | null. */
  exec(line) {
    this.commands.push(line);
    let m;
    if (line === 'diff all') return { out: this.diffAll() };
    if (line === 'profile') return { out: `profile ${this.ram.activeProfile}` };
    if (line === 'rateprofile') return { out: `rateprofile ${this.ram.activeRate}` };
    if ((m = /^profile (\d+)$/.exec(line))) {
      this.ram.activeProfile = Number(m[1]);
      return { out: '' };
    }
    if ((m = /^rateprofile (\d+)$/.exec(line))) {
      this.ram.activeRate = Number(m[1]);
      return { out: '' };
    }
    if (line === 'simplified_tuning apply') {
      this.applySimplified();
      return { out: 'Applied simplified tuning.' };
    }
    if (line === 'save') {
      if (!this.faults.saveDoesNotStick) this.saved = clone(this.ram);
      this.saves++;
      return { out: '# saving', reboot: 'save' };
    }
    if (line === 'exit') {
      this.exits++;
      return { out: '# leaving CLI mode, unsaved changes lost', reboot: 'exit' };
    }
    if (line === 'defaults nosave') {
      this.ram = clone(this.defaults);
      return { out: '# resetting to defaults' };
    }
    if ((m = /^get (\S+)$/.exec(line))) {
      const names = Object.keys(this.schema).filter((n) => n.includes(m[1]));
      if (!names.length) return { out: `###ERROR IN get: INVALID NAME: ${m[1]}###` };
      return { out: names.map((n) => `${n} = ${this.get(n)}\r\n${this.schema[n][0] === PROFILE ? `profile ${this.ram.activeProfile}\r\n` : ''}Allowed range: 0 - 2000`).join('\r\n') };
    }
    if ((m = /^set (\S+) = (.+)$/.exec(line))) {
      const [, name, rawValue] = m;
      const value = LOOKUPS[name] ? rawValue.trim().toUpperCase() : rawValue.trim();
      if (!this.schema[name]) return { out: `###ERROR IN set: INVALID NAME: ${name}###` };
      if (this.faults.refuseSet === name || !this.validValue(name, value)) return { out: '###ERROR IN set: INVALID VALUE###\r\nAllowed range: 0 - 2000' };
      if (this.faults.unplugOnSet === name) return { out: '', unplug: true };
      this.setValue(name, value);
      return { out: `${name} set to ${value}` };
    }
    if ((m = /^(board_name|manufacturer_id) (\S+)$/.exec(line))) {
      const current = m[1] === 'board_name' ? this.board : this.manufacturer;
      return { out: m[2] === current ? '' : `###ERROR IN ${m[1]}: ${m[1].toUpperCase()} CANNOT BE CHANGED. CURRENT VALUE: '${current}'###` };
    }
    if (/^(mcu_id|signature)/.test(line)) return { out: '' };
    if (/^(feature|serial|aux|map|beeper|led|color|resource|timer|dma|vtx|adjrange|rxrange)\b/.test(line)) {
      const key = line.split(' ').slice(0, line.startsWith('feature') ? 2 : 2).join(' ').replace(/^feature [-+]?/, 'feature ');
      this.ram.other = this.ram.other.filter((l) => l.split(' ').slice(0, 2).join(' ').replace(/^feature [-+]?/, 'feature ') !== key);
      this.ram.other.push(line);
      return { out: '' };
    }
    return { out: "###ERROR IN input: UNKNOWN COMMAND, TRY 'HELP'###" };
  }
}
