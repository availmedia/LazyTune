// Every tuning claim in the app links to one of these. They are the sources listed in
// fpv-tuning-rulebook.md (official Betaflight docs first).

const PRESETS = 'https://github.com/betaflight/firmware-presets/tree/master/presets/4.5/tune';

export const SOURCES = {
  bf43: { title: 'Betaflight 4.3 Tuning Notes', url: 'https://betaflight.com/docs/wiki/tuning/4-3-Tuning-Notes', official: true },
  bf42: { title: 'Betaflight 4.2 Tuning Notes', url: 'https://betaflight.com/docs/wiki/tuning/4-2-Tuning-Notes', official: true },
  bf41: { title: 'Betaflight 4.1 Tuning Notes', url: 'https://betaflight.com/docs/wiki/tuning/4-1-Tuning-Notes', official: true },
  freestyle: { title: 'Freestyle Tuning Principles (Betaflight wiki)', url: 'https://betaflight.com/docs/wiki/guides/current/Freestyle-Tuning-Principles', official: true },
  itermRelax: { title: 'I Term Relax Explained (Betaflight wiki)', url: 'https://betaflight.com/docs/wiki/guides/current/I-Term-Relax-Explained', official: true },
  pidTab: { title: 'PID Tuning Tab (Betaflight docs)', url: 'https://betaflight.com/docs/wiki/app/pid-tuning-tab', official: true },
  bf2026: { title: 'Betaflight 2026.6 Release Notes', url: 'https://betaflight.com/docs/wiki/release/Betaflight-2026-6-Release-Notes', official: true },
  oscarBlackbox: { title: 'Oscar Liang: PID and filter tuning with blackbox', url: 'https://oscarliang.com/pid-filter-tuning-blackbox/', official: false },
  oscarRpm: { title: 'Oscar Liang: RPM filter', url: 'https://oscarliang.com/rpm-filter/', official: false },
  plasmatree: { title: 'Plasmatree PID-Analyzer', url: 'https://github.com/plasmatree/pid-analyzer', official: false },
  firmware: { title: 'Betaflight firmware source (simplified_tuning.c, blackbox.c)', url: 'https://github.com/betaflight/betaflight/tree/master/src/main', official: true },
  rulebook: { title: 'Avail tuning rulebook (project research doc)', url: null, official: false },

  // Per-size baselines (rulebook section 11): Betaflight official presets repository, 4.5 tunes.
  presetUavWhoop: { title: 'UAV Tech Whoop preset (Betaflight presets)', url: `${PRESETS}/uav_tech/UAV_tech_Whoop.txt`, official: true },
  presetUavCinewhoop: { title: 'UAV Tech Cinewhoop preset (Betaflight presets)', url: `${PRESETS}/uav_tech/UAV_tech_Cinewhoop.txt`, official: true },
  presetUavMicro: { title: 'UAV Tech Micro 2 to 4 inch preset (Betaflight presets)', url: `${PRESETS}/uav_tech/UAV_tech_Micro.txt`, official: true },
  presetUav67: { title: 'UAV Tech 6/7 inch preset (Betaflight presets)', url: `${PRESETS}/uav_tech/UAV_tech_6-7in.txt`, official: true },
  presetUavBig: { title: 'UAV Tech 8/9 and 10 inch presets (Betaflight presets)', url: `${PRESETS}/uav_tech/UAV_tech_8-9in.txt`, official: true },
  presetSupafly: { title: 'SupaflyFPV freestyle presets (Betaflight presets)', url: `${PRESETS}/supafly_fpv`, official: true },
  presetAos65: { title: 'Chris Rosser 65mm whoop preset (Betaflight presets)', url: `${PRESETS}/aos_rc/aos_65mm_tune.txt`, official: false },
  presetAosCine: { title: 'Chris Rosser AOS Cine presets (Betaflight presets)', url: `${PRESETS}/aos_rc`, official: false },
  presetAos7: { title: 'Chris Rosser AOS 7 preset (Betaflight presets)', url: `${PRESETS}/aos_rc/aos_7_tune.txt`, official: false },
  presetKarateWhoop: { title: 'Karate whoop presets (Betaflight presets)', url: `${PRESETS}/karate`, official: false },
  presetMouseToothpick: { title: 'mouseFPV Toothpick 3 preset (Betaflight presets)', url: `${PRESETS}/mouse_fpv/mouseFPV_toothpick3_3s.txt`, official: false },
};
