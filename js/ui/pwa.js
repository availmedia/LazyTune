// Installable app: service worker, the "Install app" button, and opening .BBL files
// double-clicked in Windows Explorer or Finder (once installed).

export function initPwa({ onFile }) {
  const installBtn = document.getElementById('installBtn');
  const state = document.getElementById('installState');
  const standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  let deferred = null;

  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('sw.js').catch(() => {
      /* offline support is a bonus; the app works without it */
    });
  }

  const describe = () => {
    if (!state) return;
    if (standalone) state.textContent = 'You are already using the installed app.';
    else if (deferred) state.textContent = 'This browser can install LazyTune right now.';
    else if (!('serial' in navigator)) state.textContent = 'This browser cannot install LazyTune with USB support. Open it in Chrome or Edge.';
    else state.textContent = 'If no Install button shows up, LazyTune may already be installed, or use the browser menu: Edge "Apps", Chrome "Cast, save and share".';
  };

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    installBtn.hidden = false;
    describe();
  });

  installBtn.addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice.catch(() => null);
    deferred = null;
    installBtn.hidden = true;
    describe();
  });

  window.addEventListener('appinstalled', () => {
    installBtn.hidden = true;
    deferred = null;
    describe();
  });

  // File handling: double-clicking a .BBL in the OS opens it in the installed app.
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (params) => {
      const handle = params.files?.[0];
      if (handle) onFile(await handle.getFile());
    });
  }

  describe();
  document.getElementById('installHelpBtn')?.addEventListener('click', describe);
}
