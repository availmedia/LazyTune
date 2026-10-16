// Every tuning claim in the app links to one of these. They are the sources listed in
// fpv-tuning-rulebook.md (official Betaflight docs first).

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
};
