# FPV Tuning App: Project Brief

## What this is
A free web app that tunes Betaflight FPV quads (PIDs and filters) from blackbox logs. A free alternative to fpvpidtune.com, which charges $10 per quad.

Owner: Cole Bowser (Avail Media LLC, FAA Part 107 pilot, FPV pilot).

## Reference doc
`fpv-tuning-rulebook.md` in this folder is the research foundation. Every tuning rule, value range, style profile and safety rule in the app must trace back to it. Official Betaflight docs are the primary source. Do not pull numbers from generic SEO tuning blogs.

## Decisions made so far
- Target: Betaflight 4.3 and newer (sliders era), including 2025.12 and 2026.6.
- **Style selector:** user picks Racing, Freestyle or Cinematic. The style changes targets and secondary settings (feedforward, jitter reduction, RC smoothing, iterm relax, TPA, etc). The safety validator is identical for every style.
- Rule-based engine built from community and official knowledge, with thresholds calibrated against Cole's real flight logs over time.
- Support two data sources: normal flight logs (step response via deconvolution, like Plasmatree PID-Analyzer) and Betaflight 2026.6 CHIRP logs (cleaner system ID). Our own rules and caps make decisions; never blindly trust Betaflight's experimental autotune output.

## Phases
1. **Log analyzer (build first):** upload a .BBL/.BFL blackbox log in the browser, decode it, show noise spectrum (FFT of unfiltered gyro) and step response per axis, then output style-based recommendations as CLI text the user pastes into Betaflight. Nothing written to the quad.
2. **Web Serial connection:** connect over USB (Chrome/Edge), take a full `diff all` backup, apply changes, read back and verify, one-click restore. Test on localhost.
3. Per-size baselines (whoops, 3", 7" long range, cinewhoops, X-class), multi-round tuning history.

## Non-negotiable safety rules
- Full backup before any write. One-click restore always available.
- Small capped changes per round (no more than about 10% on P or D per round).
- Validator checks every value against sane ranges for quad size.
- Never reduce D-term filtering when noise or motor heat indicators are high.
- Prompt a motor temperature check after every round.
- Never touch rates, modes, failsafe or receiver settings.
- If sliders are on, change sliders only. Never mix slider and raw numeric edits.

## Tech notes
- Runs fully in the browser, free to host (GitHub Pages / Netlify).
- Blackbox decoding: Betaflight's blackbox-log-viewer has a JavaScript parser (check its license before reusing).
- Step response method: Plasmatree PID-Analyzer (deconvolution, 1.5 s windowed segments, about 0.2 s shift, weight out segments corrupted by crashes or wind; split by input size and throttle).

## Style preferences for Cole
- All UI in **dark mode**.
- Casual, conversational tone in explanations.
- No em dashes in writing.
- Accuracy matters a lot: verify facts and cite sources for tuning claims.
