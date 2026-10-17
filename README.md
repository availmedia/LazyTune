# LazyTune

A free web app that tunes Betaflight quads (PIDs and filters) from blackbox logs. Drop in a `.BBL` / `.BFL` file, pick your flying style, and get the noise spectrum, step response and a short list of small, safety-checked changes as CLI text to paste into Betaflight.

Phase 1 (this version) is the log analyzer. Nothing is ever written to the quad, and the log never leaves the browser.

## Running it

It is a static site with no build step and no dependencies. ES modules and a Web Worker need to be served over HTTP (opening `index.html` from disk will not work).

Local (Windows, no Node or Python needed):

```bash
powershell -ExecutionPolicy Bypass -File serve.ps1
```

Then open http://localhost:8642/. The test suite is at http://localhost:8642/tests/.

Any static host works for deployment (GitHub Pages, Netlify, Cloudflare Pages). Upload the folder as is.

## What it does

| Area | How |
|---|---|
| USB download | Chrome / Edge only (Web Serial). Connects over MSP v2, shows the quad and flash usage, and downloads the blackbox flash in 4 KB blocks with CRC checks, address checks and retries. Strictly read only: a whitelist allows only identify, flash-summary and flash-read commands, so it cannot change settings, erase or reboot. Code in `js/serial/`. |
| Write to quad | Chrome / Edge. "Write to quad over USB" in the Tune tab: checks it is the same quad and firmware as the log, takes a full `diff all` backup (kept in the browser and downloaded as a file), checks the quad still has the logged values, writes through the Betaflight CLI, reads every value back, re-checks the 10% cap on the real PIDs, and compares a second `diff all` with the backup so nothing else (rates, modes, failsafe, receiver, other profiles) changed. Only then `save`. Any failed check leaves with `exit`, so the quad reboots unchanged. After the reboot it reconnects and confirms. "Undo or restore" can undo the last round (verified against the backup) or restore a full backup (`defaults nosave`, replay, verify, save). Code in `js/serial/cli.js` and `js/serial/writer.js`. |
| Decoding | Own decoder written from Betaflight's firmware format (`blackbox.c`, `blackbox_encoding.c`). Handles every field encoding and predictor, P-interval skipping, multi-log flash dumps, corrupt-byte resync, truncated files, logging-resume events and the 71-minute uint32 clock wrap. Betaflight 4.3 to 2026.6 header names, including the 2025.12 D / D_max flip. |
| Step response | Plasmatree PID-Analyzer method: 1.5 s Hann windows every 0.2 s, Wiener deconvolution with the 25 Hz input band, weighted mode average. Crash, saturation and no-stick windows are dropped. Split by input size (500 deg/s) and by throttle above / below the TPA breakpoint. |
| Noise | Welch spectra of raw gyro, filtered gyro and D-term. Throttle spectrogram with eRPM motor lines. Peaks are tracked across throttle to tell frame resonance from motor noise. |
| Frequency response | Setpoint to gyro closed-loop response with coherence (best on 2026.6 CHIRP logs): bandwidth, resonant peak, latency. |
| Recommendations | Rule engine in `js/engine/rules.js`, every rule cites its source. Style (Racing / Freestyle / Cinematic) changes targets and secondary settings. |
| Size classes | 65 mm and 75 to 85 mm whoops, 2 to 2.5" and 3 to 3.5" cinewhoops, 2 to 4" micros, 5", 6", 7", 8 to 10", X-class. Ranges come from reviewed presets in Betaflight's official presets repo (rulebook section 11). The size is remembered per craft name. |
| Safety | `js/engine/validator.js`, identical for every style. See below. |

## Safety rules (enforced in code)

1. Writing over USB always takes a full `diff all` backup first (stored and downloaded); the copy-paste CLI starts with the backup instruction. Every round can be undone in one click.
2. P and D never move more than 10% in one round, judged on the combined effect of everything ticked.
3. Every value is checked against firmware limits and the typical P / D range for the quad's size class (sanity bounds, not targets). X-class and unlisted sizes get the cap and firmware limits only.
4. Filtering is never reduced when motor heat or noise indicators are high, or before the pilot confirms the motors were cool.
5. The app asks for a motor temperature check for every new log and after every round.
6. Rates, modes, failsafe and receiver settings are on a hard deny list.
7. Firmware older than 4.3 or non-Betaflight logs get no changes.
8. Sliders on means slider changes only (and `simplified_tuning apply`). Never mixed with raw numbers.

## Project layout

```
index.html, css/app.css      UI (dark mode)
js/main.js                   UI controller
js/worker.js                 decoding + analysis off the main thread
js/blackbox/                 decoder and unit conversion
js/dsp/                      FFT, spectra, step response, frequency response
js/analysis/analyze.js       runs every analysis on a log
js/engine/                   styles, thresholds, rules, validator, CLI, sources
js/ui/charts.js              canvas line charts and heatmaps
tests/                       in-browser test suite (open /tests/)
fpv-tuning-rulebook.md       research foundation every rule traces back to
```

## Calibration

The overshoot, rise time and noise thresholds in `js/engine/thresholds.js` are provisional (rulebook section 10). They will be calibrated against real flight logs. Changing them is a one-file edit.

## Tests

`tests/` runs in the browser: decoder round trips through an encoder ported line by line from Betaflight's C encoder, corruption and truncation recovery, DSP against analytic results, the step response against simulated quads with known damping, every rule and safety check, the real Web Worker, and a UI smoke test that drives the page.

## Roadmap

- Phase 2: done. USB log download, write with backup, verify and save, undo and full restore. Next: test on real quads.
- Phase 3: calibrate the per-size baselines against real logs, and multi-round tuning history.
