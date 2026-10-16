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

// Quad sizes. Only 5 inch has sourced sanity ranges today (Freestyle Tuning Principles table).
// Other sizes get per-size baselines in Phase 3; until then the validator only enforces the
// per-round cap and firmware limits for them.
export const SIZES = {
  '5': {
    label: '5 inch (6S 1600-1800KV / 4S 2400-2600KV)',
    supported: true,
    pid: {
      roll: { P: [60, 70], I: [90, 100], D: [40, 50] },
      pitch: { P: [60, 70], I: [90, 100], D: [40, 50] },
      yaw: { P: [30, 40], I: [90, 100], D: [0, 0] },
    },
    src: ['freestyle'],
  },
  other: {
    label: 'Other size (whoop, 3 inch, 7 inch, X-class)',
    supported: false,
    pid: null,
    src: [],
  },
};
