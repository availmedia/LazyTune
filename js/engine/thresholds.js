// Provisional thresholds.
//
// The rulebook (section 10, "Open questions") says the exact overshoot / rise-time
// thresholds per style and the noise floor levels are still to be calibrated against
// Cole's real flight logs. Everything in this file is a starting point, kept in one
// place so calibration is a one-file change. The UI labels these as provisional.

export const NOISE_LEVELS = {
  // High-frequency (above 80 Hz) motor output content, % of motor range RMS.
  // This is the closest thing a log has to a motor heat indicator.
  motorHfPct: { moderate: 1.5, high: 3.5 },
  // D-term content above 80 Hz, as % of motor range (pidsum 1000 = full range).
  dtermHfPct: { moderate: 1.5, high: 3.5 },
  // Filtered gyro (what the PID loop sees) above 80 Hz, deg/s RMS.
  gyroFiltHf: { moderate: 1.0, high: 3.0 },
  // Unfiltered gyro above 80 Hz, deg/s RMS. Very high values point at mechanical problems.
  gyroUnfiltHf: { moderate: 15, high: 40 },
};

// Step response targets per style. Rulebook section 7:
//   Racing: fast rise, small overshoot accepted.
//   Freestyle: near critically damped, minimal overshoot, no bounce.
//   Cinematic: smooth rise, zero overshoot.
// ringMax: allowed crossings of the +-3% band after the peak (0 = no bounce at all).
export const STEP_TARGETS = {
  racing: { overshootMax: 12, overshootNone: 1, riseSlowMs: 22, ringMax: 1, slowOvershootMs: 80 },
  freestyle: { overshootMax: 6, overshootNone: 1, riseSlowMs: 30, ringMax: 0, slowOvershootMs: 60 },
  cinematic: { overshootMax: 2.5, overshootNone: 0.5, riseSlowMs: 45, ringMax: 0, slowOvershootMs: 40 },
};

// Pitch is considered to behave differently from roll when the gap is bigger than this.
export const AXIS_MISMATCH = { overshootPct: 4, riseMs: 5 };

// High throttle oscillation: step overshoot above the TPA breakpoint vs below it.
export const TPA_CHECK = { overshootGapPct: 5 };

// Minimum number of good windows before we trust a step response enough to act on it.
export const MIN_WINDOWS_TO_ACT = 12;
