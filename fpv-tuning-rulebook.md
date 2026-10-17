# FPV Tuning Rulebook v1
Research foundation for the free LazyTune web app (by Avail Media). Betaflight 4.3 and newer.

Source weighting: Betaflight's own tuning notes and wiki (written by the devs and testers like ctzsnooze, UAV Tech/Mark Spatz, Brian White, SupaflyFPV) are treated as primary. Oscar Liang, Chris Rosser, Plasmatree PID-Analyzer are strong secondary. Generic SEO blog posts were read but NOT used for any numbers, because several conflict with the official docs.

---

## 1. Big finding: Betaflight now has a free built-in autotune (experimental)
- Betaflight 2026.6 added an experimental **Autotune tab**. You fly with a CHIRP mode switch (a frequency sweep, one axis at a time), it reads the blackbox log, computes the closed-loop frequency response, and recommends Simplified Tuning slider values based on bandwidth, phase margin, resonant peak and noise floor.
- It's gated behind Expert Mode, needs CHIRP included in the firmware build, and blackbox debug mode set to CHIRP.
- Reviews say the measurement graphs are excellent but the auto recommendations are not yet trustworthy (reports of bad values, like zeroed pitch gains). Chris Rosser's take: treat it as a measurement tool, not gospel.
- **What this means for our app:** chirp sweeps give cleaner system ID data than random freestyle flying. Our app should support both: (a) normal flight logs analyzed with step response deconvolution, and (b) chirp logs, where our own rule engine and safety caps make the decisions instead of trusting a single number.

---

## 2. Order of operations (consensus across all primary sources)
1. **Mechanical first.** No tune fixes loose screws, bent props, bad bearings, flexy frames, or a soft-mounted FC rubbing on wires.
2. **Enable bidirectional DShot + RPM filtering** (Betaflight officially recommends it for best performance).
3. **Filters** (get noise under control, then remove as much filter delay as the build allows).
4. **P and D** (via sliders).
5. **I term, iterm relax, anti-gravity.**
6. **Feedforward** last (it masks PID problems, so tune it after).
7. **TPA / thrust linear / dynamic idle** to fix throttle-specific issues.
8. Re-check motor temps after every change.

---

## 3. Filters

### RPM filter
- Notches each motor's fundamental frequency and harmonics, using real RPM from bidirectional DShot. Default is 3 harmonics.
- **RPM crossfading** (4.3+): `rpm_filter_min_hz = 80`, `rpm_filter_fade_range_hz = 50` works for most quads. Very clean builds can go `100 / 70`. Large, low-RPM quads go proportionally lower.

### Dynamic notch (SDFT, multi-notch)
- Keep it on even with RPM filtering. It catches frame resonance RPM filtering can't.
- With RPM filtering: usually 1 notch, sometimes 2 to 3. Q around 300 to 450 for freestyle. Keep min Hz as high as practical (example: 200 Hz) to reduce delay.
- Without RPM filtering: 3 to 4 notches, Q around 120 to 150.
- Freestyle guide example of a lean notch: Q=250, min 105, max 465.
- **App rule:** find resonance peaks in the unfiltered gyro spectrum, set the notch range to cover them with about 20 Hz margin each side, then step Q upward while peaks stay suppressed.
- A fixed, constant-frequency resonance (frame) is better handled by a static notch, freeing one dynamic notch.

### Lowpass filters
- PT1 is preferred on gyro. PT2 adds about 60% more delay than PT1, PT3 about double. Biquad no longer recommended for gyro.
- 4k PID loop: **keep gyro lowpass 2** (it's the anti-aliasing filter). Most clean 4k quads fly great with gyro LPF1 off and LPF2 at 500 Hz.
- 2k loop: a 500 Hz PT1 LPF2 is essential.
- 8k loop: no aliasing issue, but the build must be very clean to remove all gyro filtering.
- Many quads can run the gyro filter slider hard right in 4.3+.
- D-term filter slider up to about 1.4 still attenuates most D noise while cutting delay (freestyle guide).
- **Priority for removing delay:** gyro LPF first (biggest propwash cost), then dynamic notch delay, then D-term filtering.

### Filter safety rules for the app
- Never recommend LESS D-term filtering when motor heat or D-term noise is already high. (Betaflight patched its own autotune to never reduce D filtering below current, as a flyaway safety fix. We copy that rule.)
- Log at 2 kHz for filter tuning, 1 kHz is fine otherwise. Use debug mode GYRO_SCALED to capture unfiltered gyro.
- Always require a "hand-feel the motors" check after any filter reduction.

---

## 4. PID tuning

### Concepts
- **P**: correction strength. Too high gives fast oscillation, flutter in hard turns, hot motors.
- **I**: holds attitude against steady forces. Too much on a low-authority quad causes bounce-back after flips.
- **D**: damping. Limited mainly by how clean the build is (bearings, balance, stiff frame and props). Too high gives hot motors, grinding on arming.
- **D_max (Dynamic Damping)**: base D in smooth flight, rises toward D_max in fast moves and propwash. Helps noisy builds, but hurts consistency.

### Official tuning methods (from Betaflight 4.3 tuning notes)
- **D-first:** raise D in steps until motors get hot or you hear grinding/humming on arming, back off a click or two. Then raise P until flutter in hard mid-high throttle turns or underdamped overshoot shows in step response. Most quads end up with **P around the D value, or a bit higher.**
- **Classical:** D around 2/3 of P, push P to the wobble limit, back off, add D (usually not above P) to kill residual wobble.
- **Goal:** the highest P and D the build tolerates without flutter, resonance or motor heat.
- Tune roll first with master sliders, then use pitch sliders to fine-tune pitch.

### Reference ranges, typical 5" (6S 1600 to 1800 KV, or 4S 2400 to 2600 KV)
From the official Freestyle Tuning Principles page:

| Axis  | P     | I      | D     |
|-------|-------|--------|-------|
| Roll  | 60-70 | 90-100 | 40-50 |
| Pitch | 60-70 | 90-100 | 40-50 |
| Yaw   | 30-40 | 90-100 | 0     |

These are sanity bounds for the validator, not targets.

### Step response analysis (the core of the analyzer)
- Method: deconvolution of setpoint (input) vs gyro (output). Plasmatree PID-Analyzer computes a 0.5 s response from 1.5 s windowed segments, shifted about 0.2 s, weighted to discard segments corrupted by wind or crashes. Open source, so we can follow its math.
- Split analysis by input size (low vs high stick input) and by throttle, because TPA changes P at high throttle.
- **Reading it (rule engine draft):**
  - Overshoot with fast decaying ringing: more D, or less P.
  - Slow rise, no overshoot: more P (or feedforward if it's stick-lag feel).
  - Slow overshoot that fades over a long time after flips: I windup. Lower iterm_relax_cutoff first, then I.
  - Pitch response different from roll: adjust pitch ratio sliders.
- Thresholds (how much overshoot is "too much" per style) will be calibrated against real logs. Starting point targets in section 7.

---

## 5. I term, iterm relax, anti-gravity

- **Bounceback fix (official):** lower `iterm_relax_cutoff`, increase tracking (P) and D. Wobbles only at the end of some fast flips late in the pack usually come from too-low idle, over-propping, or weak ESC startup: fix with dynamic idle at 3500 to 4000 RPM.
- **Iterm relax cutoff by style:** freestyle about 10 to 15 (freestyle guide suggests 7 to 12, setpoint type, RP increment-only), racing about 20 to 30, HD/cinematic low.
- **Anti-gravity:** default 3.5. Official warning: don't raise it without careful testing, high values (5+) risk P and I wobble on throttle chops. Freestyle guide range 3.5 to 5.

---

## 6. Feedforward, RC smoothing, rates

### Feedforward
- Tune after PIDs. Freestyle guide: FF 90 to 100. 4.3 notes: about 120 to 130 gives very snappy response without overshoot.
- `feedforward_max_rate_limit` default 90 works for most; underpowered quads may need 100.
- **Jitter reduction:** default 7 (racing). Clean-link racers may prefer 5. Freestyle/cinematic 12 to 15. HD wobble fix: 10 to 12.
- **Link-rate rules (mandatory in the app):**
  - 250 Hz link: `feedforward_smooth_factor` 40 to 50 (the 4.3 intro says 35 to 40), `feedforward_averaging = 2_POINT`.
  - 500 Hz link: smooth factor 65 to 70, `2_POINT` (official says MUST).
  - Old Crossfire 150 Hz: `3_POINT`.
  - Below 250 Hz: usually no averaging.

### RC smoothing
- Keep it on always.
- Auto smoothing: default 30. HD freestyle 60. Cinematic 90 to 120. Racing on fast links can try 20.
- Cinematic fixed alternative: `rc_smoothing_setpoint_cutoff = 10` and `rc_smoothing_feedforward_cutoff = 10` (10 to 15 Hz).
- Unlocked Crossfire (50/150 Hz swapping): fixed 25.

### Rates (Actual rates)
- Default max 670 deg/s, center 70.
- Some experienced racers: center 200, max 620, no expo.
- Rates are personal. The app should let the user set them and never auto-change them.

---

## 7. Style profiles (your idea, built into the app)

The user picks a flight style. The style changes the **targets and secondary settings**, while the safety validator stays identical.

### Racing
- Goal: lowest latency, tightest setpoint tracking.
- Feedforward high, jitter reduction 5 to 7, RC smoothing 20 to 30.
- Iterm relax cutoff higher (20 to 30).
- Filtering as lean as motor temps allow.
- Step response target: fast rise, small overshoot accepted.

### Freestyle
- Goal (per official guide): consistency and attitude hold over raw responsiveness, "smoother and looser."
- D is the key term, higher D with matching P.
- FF 90 to 100, jitter reduction 12 to 15, RC smoothing 30 to 60.
- Iterm relax 7 to 15. Anti-gravity 3.5 to 5.
- Dynamic D: disabled or conservative on clean builds (set D_max equal to base D) for consistency.
- TPA rate 0.40 to 0.50, breakpoint 1600 to 1750.
- Dynamic idle about 4000 RPM, thrust linear 20 to 25, motor idle 3 to 4%.
- Step response target: near-critically damped, minimal overshoot, no bounce.

### Cinematic / HD
- Goal: zero random wobble, buttery footage. Responsiveness is secondary.
- About 20% less P than a freestyle tune (4.2 notes). Highest D the build tolerates, D close to P or up to 20% above.
- TPA starts just below cruise throttle.
- RC smoothing auto 90 to 120 (or fixed 10 to 15 Hz). Jitter reduction 10 to 15.
- Low iterm relax to minimise bounce back. Consider attenuating I on low-authority rigs.
- Damping slider right for forward-flight instability.
- Mechanical checklist matters more here: stiff frame, balanced props, soft-mounted camera, big capacitor.
- Step response target: smooth rise, zero overshoot.

### Later additions
- Long range 7"+, cinewhoop, tiny whoop, X-class each get their own baseline ranges (iterm relax cutoff about 10 for 7", 3 to 5 for X-class; lower RPM filter min Hz for big props).

---

## 8. Throttle-related fixes
- High-throttle oscillation: TPA. If TPA has to be unusually large, reduce it and add thrust_linear (start 25, steps of 5, drop master PIDs a notch or two first).
- Zero-throttle instability: return ESC PWM to 24 kHz if raised, dynamic idle 3500 to 4000 RPM, thrust linear 25, slightly higher overall PIDs.
- VBat sag compensation (consistency): enable BEFORE tuning. Freestyle guide: 40 to 70.

---

## 9. Safety rules for the app (non-negotiable)
1. Full `diff all` backup before any change. One-click restore.
2. Small capped changes per round (one slider click range). No single round changes P or D by more than about 10%.
3. Validator bounds every value against sane ranges for quad size.
4. Never reduce D filtering when noise or motor heat indicators are high.
5. Require motor temperature check after each round.
6. Never touch rates, modes, failsafe or receiver settings.
7. Warn on Betaflight version mismatches (example: IIM-42652 gyro users were told to reset PIDs and retune after updating to 2026.6).
8. Sliders vs raw numbers: never mix. If sliders are on, change sliders only (official warning: saving from a slider screen overwrites custom numbers).

---

## 10. Open questions to settle with real flight data
- Exact overshoot / rise-time thresholds per style.
- How much to trust chirp-derived bandwidth vs flight-log step response.
- Per-size baselines: first pass done in section 11 from official presets. Still to calibrate against real logs, especially rise-time expectations per size.
- Noise floor thresholds (dB) that mean "safe to reduce filtering."

---

## 11. Per-size baselines (added 2026-10-16)

Source: the official Betaflight presets repository (`betaflight/firmware-presets`, 4.5 folder). Presets there go through review before release; the ones marked OFFICIAL are from Betaflight contributors already treated as primary in this rulebook (UAV Tech / Mark Spatz, SupaflyFPV). Chris Rosser (AOS) and Karate presets are reviewed community/experimental presets, used as cross-checks.

PID numbers below are the resulting roll / pitch values, computed with the firmware slider maths (`simplified_tuning.c`) from the 4.5 defaults (roll P45 I80 D40, pitch P47 I84 D46). Presets with `simplified_dmax_gain = 0` make base D equal to D. As with the 5" table in section 4, these are sanity bounds for the validator, not targets.

| Class | Presets used | P roll / pitch | D roll / pitch | Typical range used by the app (P, D) |
|---|---|---|---|---|
| 65 mm tiny whoop (1S) | Rosser AOS 65mm; UAV Tech Whoop (1S & 2S); Karate brushless whoop; Karate race whoop | 42 to 76 / 41 to 95 | 34 to 90 / 41 to 103 | P 40 to 95, D 30 to 105 |
| 75 to 85 mm whoop (1S to 2S) | UAV Tech Whoop (1S & 2S); Karate brushless whoop | 42 to 72 / 41 to 75 | 50 to 90 / 51 to 103 | P 40 to 95, D 30 to 105 |
| 2 to 2.5" cinewhoop | Rosser AOS Cine20, Cine25; UAV Tech Cinewhoop | 40 to 72 / 62 to 75 | 30 to 90 / 40 to 103 | P 40 to 75, D 30 to 105 |
| 3 to 3.5" cinewhoop | Rosser AOS Cine35; UAV Tech Cinewhoop | 49 to 72 / 67 to 75 | 30 to 90 / 40 to 103 | P 45 to 75, D 30 to 105 |
| 2 to 4" micro / toothpick | UAV Tech Micro (2" to 4"); SupaflyFPV 3/4 inch; mouseFPV Toothpick 3 | 47 to 68 / 47 to 71 | 46 to 65 / 56 to 67 | P 45 to 72, D 45 to 70 |
| 5" | Freestyle Tuning Principles table (section 4) | | | P 60 to 70, D 40 to 50 (unchanged) |
| 6" | SupaflyFPV 6 inch; UAV Tech 6"/7" | 54 to 60 / 60 to 75 | 50 to 78 / 73 to 99 | P 52 to 76, D 48 to 100 |
| 7" long range | SupaflyFPV 7 inch; UAV Tech 6"/7"; Rosser AOS 7 | 53 to 61 / 53 to 80 | 47 to 78 / 55 to 99 | P 50 to 82, D 45 to 100 |
| 8 to 10" | UAV Tech 8"/9", UAV Tech 10" | 36 to 77 / 38 to 88 | 54 to 95 / 63 to 131 | P 35 to 90, D 50 to 130 |
| X-class (13"+) | none in the presets repo | | | no sourced range: per-round cap and firmware limits only |

Other per-size findings from the same presets:
- **D above P is normal on everything except 5" and micros.** UAV Tech whoop / cinewhoop presets run D about 1.25x P, 6"/7" about 1.35x, 8-9" about 1.25x, 10" about 1.5x. The "D usually not above P" guidance in section 4 is for 5" quads. App ceiling for D / base-D vs P: whoops and cinewhoops 1.3, micros 1.2, 5" per style (section 7), 6" and 7" 1.4, 8 to 10" and X-class 1.5.
- **Dynamic idle (hundreds of RPM):** micros 30 to 35 (UAV Tech, SupaflyFPV, mouseFPV), 5" 35 to 40 (section 5), 6" 30 to 35, 7" 20 to 35 (AOS 20, SupaflyFPV 30, UAV Tech 35). Whoops and cinewhoops disagree too much to recommend a number: Rosser 65mm 100, Karate 120 to 200, UAV Tech 40; Rosser cinewhoops 50 to 80. The app gives advice only for those classes.
- **I-term relax cutoff:** 6" 8 (SupaflyFPV), 7" 6 to 10 (SupaflyFPV 6, UAV Tech 10, matches section 7 "about 10 for 7 inch"), 8 to 10" 10 (UAV Tech), X-class 3 to 5 (section 7). Micros 10 (SupaflyFPV, mouseFPV), inside the 5" freestyle range. Whoops disagree (UAV Tech 5, Karate 30 to 45): advice only.
- **Thrust linear:** whoops 20 to 25 (UAV Tech 20 at 48k ESC PWM, Rosser 25, Karate 20), cinewhoops 20 (UAV Tech, Rosser), micros 20 to 40, 6" 20, 7" 10 to 20. UAV Tech ties it to ESC PWM frequency (0 at 16/24k, 20 at 48k, 40 at 96k), so it stays optional.
- **VBat sag compensation:** whoops, cinewhoops and toothpicks run 100 in every preset that sets it (UAV Tech, Rosser, Karate, mouseFPV). 5" stays at the section 8 range of 40 to 70.
- **RPM filter min Hz:** SupaflyFPV 7" uses 50 to 60, matching section 3 ("large, low-RPM quads go proportionally lower").
- **TPA:** preset values vary a lot by size (SupaflyFPV 6"/7" rate 80 at 1250, 3/4" rate 50 at 1250, Rosser 65mm rate 55 PD). The section 7 freestyle TPA numbers are only applied to 5".
- **Brushed whoops:** `motor_pwm_protocol = BRUSHED` (value 4 in the 4.5 and current firmware enums) cannot run bidirectional DShot or RPM filtering, so the app does not suggest it for them.

Preset sources (all under https://github.com/betaflight/firmware-presets/tree/master/presets/4.5/tune):
- `uav_tech/UAV_tech_Whoop.txt`, `UAV_tech_Cinewhoop.txt`, `UAV_tech_Micro.txt`, `UAV_tech_5in_Freestyle_575-650.txt`, `UAV_tech_6-7in.txt`, `UAV_tech_8-9in.txt`, `UAV_tech_10in.txt` (OFFICIAL)
- `supafly_fpv/SupaflyFPV_Freestyle_3_4_Inch_EasyTune.txt`, `_5_Inch_`, `_6_and_`, `_7_Inch_` (OFFICIAL)
- `aos_rc/aos_65mm_tune.txt` (EXPERIMENTAL), `aos_cine20_tune.txt`, `aos_cine25_tune.txt`, `aos_cine35_tune.txt`, `aos_7_tune.txt` (Chris Rosser)
- `karate/karate_brushless_whoop.txt`, `karate/karate_whoop_late_2024.txt`
- `mouse_fpv/mouseFPV_toothpick3_3s.txt`
- `defaults.txt` (4.5 default PIDs)

## Sources
- Betaflight 4.3 Tuning Notes: https://betaflight.com/docs/wiki/tuning/4-3-Tuning-Notes
- Betaflight 4.2 Tuning Notes: https://betaflight.com/docs/wiki/tuning/4-2-Tuning-Notes
- Betaflight 4.1 Tuning Notes: https://betaflight.com/docs/wiki/tuning/4-1-Tuning-Notes
- Freestyle Tuning Principles (official wiki): https://betaflight.com/docs/wiki/guides/current/Freestyle-Tuning-Principles
- I Term Relax Explained: https://betaflight.com/docs/wiki/guides/current/I-Term-Relax-Explained
- PID Tuning Tab docs: https://betaflight.com/docs/wiki/app/pid-tuning-tab
- Betaflight 2026.6 Release Notes: https://betaflight.com/docs/wiki/release/Betaflight-2026-6-Release-Notes
- Oscar Liang, Betaflight 2026.6: https://oscarliang.com/betaflight-2026-6/
- Oscar Liang, PID and filter tuning with blackbox: https://oscarliang.com/pid-filter-tuning-blackbox/
- Oscar Liang, RPM filter: https://oscarliang.com/rpm-filter/
- Plasmatree PID-Analyzer: https://github.com/plasmatree/pid-analyzer
- Betaflight official presets repository (per-size baselines, section 11): https://github.com/betaflight/firmware-presets
- Unmanned Tech, autotune review: https://blog.unmanned.tech/betaflight-autotune-setup-pid-reality-check/
- Unmanned Tech, Chris Rosser 2026.06 course: https://blog.unmanned.tech/betaflight-2026-06-blackbox-chirp-tuning-course/
