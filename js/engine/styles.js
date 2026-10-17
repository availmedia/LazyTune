// Style profiles (rulebook section 7). The style changes targets and secondary settings.
// The safety validator is identical for every style.

export const STYLES = {
  racing: {
    id: 'racing',
    label: 'Racing',
    blurb: 'Lowest latency, tightest setpoint tracking. Filtering as lean as motor temps allow.',
    ffJitter: { range: [5, 7], src: ['bf43', 'rulebook'] },
    rcSmoothingAuto: { range: [20, 30], src: ['bf43', 'rulebook'] },
    itermRelaxCutoff: { range: [20, 30], src: ['itermRelax', 'rulebook'] },
    maxDtoP: 1.0, // D usually not above P (4.3 notes, classical method)
    stepTarget: 'Fast rise, small overshoot accepted.',
  },
  freestyle: {
    id: 'freestyle',
    label: 'Freestyle',
    blurb: 'Consistency and attitude hold over raw responsiveness. Smoother and looser.',
    ffJitter: { range: [12, 15], src: ['freestyle', 'rulebook'] },
    rcSmoothingAuto: { range: [30, 60], src: ['bf43', 'freestyle'] },
    itermRelaxCutoff: { range: [7, 15], src: ['freestyle', 'itermRelax'] },
    tpaRate: { range: [40, 50], src: ['freestyle'] },
    tpaBreakpoint: { range: [1600, 1750], src: ['freestyle'] },
    dynIdle: { range: [35, 40], src: ['freestyle', 'bf43'] }, // hundreds of RPM: 3500 to 4000
    thrustLinear: { range: [20, 25], src: ['freestyle'] },
    feedforward: { range: [90, 100], src: ['freestyle'] },
    antiGravity: { range: [3.5, 5], src: ['freestyle', 'bf43'] },
    maxDtoP: 1.0,
    stepTarget: 'Near critically damped, minimal overshoot, no bounce.',
  },
  cinematic: {
    id: 'cinematic',
    label: 'Cinematic',
    blurb: 'Zero random wobble and buttery footage. Responsiveness is secondary.',
    ffJitter: { range: [10, 15], src: ['bf43', 'rulebook'] },
    rcSmoothingAuto: { range: [90, 120], src: ['bf43', 'rulebook'] },
    // Rulebook only says "low" for HD/cinematic. 10 is used as the ceiling: the low end of the
    // official freestyle suggestion (about 10 to 15). Marked provisional in the UI.
    itermRelaxCutoff: { range: [5, 10], src: ['itermRelax', 'rulebook'], provisional: true, onlyLower: true },
    maxDtoP: 1.2, // D close to P or up to 20% above (4.2 notes)
    stepTarget: 'Smooth rise, zero overshoot.',
  },
};

// Settings that apply regardless of style.
export const COMMON = {
  vbatSag: { range: [40, 70], src: ['freestyle', 'rulebook'] },
  // Feedforward link rules (rulebook section 6, mandatory).
  link: {
    250: { smooth: [40, 50], smoothAcceptable: [35, 50], averaging: '2_POINT', src: ['bf43', 'rulebook'] },
    500: { smooth: [65, 70], smoothAcceptable: [65, 70], averaging: '2_POINT', src: ['bf43', 'rulebook'] },
    150: { averaging: '3_POINT', src: ['bf43', 'rulebook'] },
    lowNoAveraging: { averaging: 'OFF', src: ['rulebook'] },
  },
};

export const FF_AVERAGING = ['OFF', '2_POINT', '3_POINT', '4_POINT'];

// Quad size classes (rulebook section 11, from the official Betaflight presets repository;
// 5 inch from the Freestyle Tuning Principles table in section 4).
//
// pid:          typical P / D ranges (sanity bounds for the validator, not targets). null = no
//               sourced range, so only the per-round cap and firmware limits apply.
// maxDtoP:      ceiling for base D / P before the engine prefers lowering P over raising D.
//               undefined = use the style's value (5 inch guidance).
// itermRelax:   undefined = style range, [lo, hi] = this range for every style, null = sources
//               disagree, advice only.
// dynIdle, thrustLinear, vbatSag, tpa: same convention. dynIdle is in hundreds of RPM.
// riseScale:    multiplier on the style's "slow rise" threshold. Bigger and ducted craft are
//               naturally slower. Provisional until calibrated against real logs.
const WHOOP_PID = { roll: { P: [40, 95], D: [30, 105] }, pitch: { P: [40, 95], D: [30, 105] }, yaw: null };

export const SIZES = {
  whoop65: {
    group: 'Whoops',
    label: '65 mm tiny whoop (1S)',
    pid: WHOOP_PID,
    maxDtoP: 1.3,
    itermRelax: null,
    dynIdle: null,
    dynIdleNote: 'Whoop presets disagree a lot here: Chris Rosser 65mm uses 100 (10,000 RPM), Karate whoop presets 120 to 200, UAV Tech whoop 40.',
    itermRelaxNote: 'Whoop presets disagree: UAV Tech uses 5, Karate whoop presets 30 to 45.',
    thrustLinear: [20, 25],
    vbatSag: [100, 100],
    tpa: null,
    riseScale: 1.3,
    rpmNote: 'Whoop motors spin very fast, so RPM filter defaults are usually fine. Many 65 mm whoops are brushed and cannot use it at all.',
    fastLog: true, // tiny high-KV motors: noise can sit near or above 1 kHz, so log faster than 2 kHz when the board can
    src: ['presetUavWhoop', 'presetAos65', 'presetKarateWhoop'],
  },
  whoop75: {
    group: 'Whoops',
    label: '75 to 85 mm whoop (1S to 2S)',
    pid: WHOOP_PID,
    maxDtoP: 1.3,
    itermRelax: null,
    dynIdle: null,
    dynIdleNote: 'Whoop presets disagree a lot here: Karate whoop presets use 120 to 200 (12,000 to 20,000 RPM), UAV Tech whoop 40.',
    itermRelaxNote: 'Whoop presets disagree: UAV Tech uses 5, Karate whoop presets 30 to 45.',
    thrustLinear: [20, 25],
    vbatSag: [100, 100],
    tpa: null,
    riseScale: 1.3,
    rpmNote: 'Whoop motors spin very fast, so RPM filter defaults are usually fine.',
    fastLog: true,
    src: ['presetUavWhoop', 'presetKarateWhoop'],
  },
  cine25: {
    group: 'Cinewhoops (ducted)',
    label: '2 to 2.5 inch cinewhoop',
    pid: { roll: { P: [40, 75], D: [30, 105] }, pitch: { P: [40, 75], D: [30, 105] }, yaw: null },
    maxDtoP: 1.3,
    itermRelax: null,
    dynIdle: null,
    dynIdleNote: 'Cinewhoop presets range from 35 (UAV Tech) to 75 and 80 (Chris Rosser Cine25 / Cine20).',
    itermRelaxNote: 'Only UAV Tech sets it for cinewhoops (5), so there is no sourced range yet.',
    thrustLinear: [20, 20],
    vbatSag: [100, 100],
    tpa: null,
    riseScale: 1.4,
    fastLog: true,
    src: ['presetUavCinewhoop', 'presetAosCine'],
  },
  cine35: {
    group: 'Cinewhoops (ducted)',
    label: '3 to 3.5 inch cinewhoop',
    pid: { roll: { P: [45, 75], D: [30, 105] }, pitch: { P: [45, 75], D: [30, 105] }, yaw: null },
    maxDtoP: 1.3,
    itermRelax: null,
    dynIdle: null,
    dynIdleNote: 'Cinewhoop presets range from 35 (UAV Tech) to 50 (Chris Rosser Cine35).',
    itermRelaxNote: 'Only UAV Tech sets it for cinewhoops (5), so there is no sourced range yet.',
    thrustLinear: [20, 20],
    vbatSag: [100, 100],
    tpa: null,
    riseScale: 1.4,
    src: ['presetUavCinewhoop', 'presetAosCine'],
  },
  micro: {
    group: 'Open props',
    label: '2 to 4 inch micro / toothpick',
    pid: { roll: { P: [45, 72], D: [45, 70] }, pitch: { P: [45, 72], D: [45, 70] }, yaw: null },
    maxDtoP: 1.2,
    itermRelax: undefined,
    dynIdle: [30, 35],
    thrustLinear: [20, 40],
    vbatSag: undefined,
    tpa: null,
    riseScale: 1.0,
    src: ['presetUavMicro', 'presetSupafly', 'presetMouseToothpick'],
  },
  '5': {
    group: 'Open props',
    label: '5 inch',
    pid: {
      roll: { P: [60, 70], I: [90, 100], D: [40, 50] },
      pitch: { P: [60, 70], I: [90, 100], D: [40, 50] },
      yaw: { P: [30, 40], I: [90, 100], D: [0, 0] },
    },
    maxDtoP: undefined,
    itermRelax: undefined,
    dynIdle: undefined,
    thrustLinear: undefined,
    vbatSag: undefined,
    tpa: undefined,
    riseScale: 1.0,
    rpmNote: 'Most quads are happy on 80 / 50, very clean builds can go 100 / 70.',
    src: ['freestyle'],
  },
  '6': {
    group: 'Open props',
    label: '6 inch',
    pid: { roll: { P: [52, 76], D: [48, 100] }, pitch: { P: [52, 76], D: [48, 100] }, yaw: null },
    maxDtoP: 1.4,
    itermRelax: [6, 10],
    dynIdle: [30, 35],
    thrustLinear: [20, 20],
    vbatSag: undefined,
    tpa: null,
    riseScale: 1.15,
    rpmNote: 'Bigger props spin slower, so the RPM filter minimum goes lower than on a 5 inch.',
    src: ['presetSupafly', 'presetUav67'],
  },
  '7': {
    group: 'Open props',
    label: '7 inch long range',
    pid: { roll: { P: [50, 82], D: [45, 100] }, pitch: { P: [50, 82], D: [45, 100] }, yaw: null },
    maxDtoP: 1.4,
    itermRelax: [6, 10],
    dynIdle: [20, 35],
    thrustLinear: [10, 20],
    vbatSag: undefined,
    tpa: null,
    riseScale: 1.3,
    rpmNote: 'SupaflyFPV 7 inch presets use rpm_filter_min_hz 50 to 60, lower than a 5 inch.',
    src: ['presetSupafly', 'presetUav67', 'presetAos7'],
  },
  big: {
    group: 'Open props',
    label: '8 to 10 inch',
    pid: { roll: { P: [35, 90], D: [50, 130] }, pitch: { P: [35, 90], D: [50, 130] }, yaw: null },
    maxDtoP: 1.5,
    itermRelax: [6, 10],
    dynIdle: null,
    dynIdleNote: 'UAV Tech 8 to 10 inch presets use 35. One source only, so this is left to you.',
    thrustLinear: null,
    vbatSag: undefined,
    tpa: null,
    riseScale: 1.6,
    rpmNote: 'Big props spin slowly, so the RPM filter minimum goes well below the 5 inch default.',
    src: ['presetUavBig'],
  },
  xclass: {
    group: 'Open props',
    label: 'X-class (13 inch and up)',
    pid: null,
    maxDtoP: 1.5,
    itermRelax: [3, 5],
    dynIdle: null,
    dynIdleNote: 'No sourced dynamic idle value for X-class yet.',
    thrustLinear: null,
    vbatSag: undefined,
    tpa: null,
    riseScale: 2.0,
    rpmNote: 'Very large props: the RPM filter minimum goes far below the 5 inch default.',
    src: ['rulebook'],
  },
  unlisted: {
    group: 'Other',
    label: 'Not listed (limited checks)',
    pid: null,
    maxDtoP: undefined,
    itermRelax: null,
    dynIdle: null,
    thrustLinear: null,
    vbatSag: null,
    tpa: null,
    riseScale: 1.0,
    src: [],
  },
};

// Display order, smallest to biggest. (Object key order cannot be trusted: JavaScript puts
// integer-like keys such as '5' first.)
export const SIZE_ORDER = ['whoop65', 'whoop75', 'cine25', 'cine35', 'micro', '5', '6', '7', 'big', 'xclass', 'unlisted'];

// Older saved choices.
export const SIZE_ALIASES = { other: 'unlisted' };

export function getSize(id) {
  return SIZES[id] ?? SIZES[SIZE_ALIASES[id]] ?? SIZES.unlisted;
}
