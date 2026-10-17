// "Download from quad over USB" dialog. Read only: identify, flash summary, download.

import { FcConnection, SerialError, serialSupported } from '../serial/fc.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  if (sec < 60) return `${Math.ceil(sec)} s`;
  return `${Math.floor(sec / 60)} min ${Math.round(sec % 60)} s`;
}

function filenameFor(info) {
  const d = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  const craft = (info?.craftName || 'quad').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'quad';
  return `${craft}_${stamp}.BBL`;
}

/**
 * Wires the dialog. onLog(file, bytes) receives the downloaded log.
 * Returns { connectPort(port) } so tests can drive it with a simulated flight controller.
 */
export function initUsb({ onLog, toast }) {
  const btn = document.getElementById('usbBtn');
  const hint = document.getElementById('usbHint');
  const dlg = document.getElementById('dlg-usb');
  const body = document.getElementById('usbBody');
  let fc = null;
  let info = null;
  let summary = null;
  let abort = null;

  if (!serialSupported()) {
    btn.disabled = true;
    hint.textContent = 'Needs Chrome or Edge on a computer. Otherwise save the log from Betaflight Configurator\'s Blackbox tab and drop it above.';
  }

  const render = (html) => {
    body.innerHTML = html;
  };

  const showError = (msg) => {
    render(`
      <div class="callout callout--error">${esc(msg)}</div>
      <div class="btn-row usb-actions"><button class="btn btn--primary" data-act="connect" type="button">Try again</button></div>`);
  };

  const showStart = () => {
    render(`
      <ol class="usb-steps">
        <li>Plug the quad into this computer with USB. Props off. A battery is not needed.</li>
        <li>If Betaflight Configurator is open, click <b>Disconnect</b> there first (only one program can use the port).</li>
        <li>Click Connect and pick the flight controller in the list (often shown as "STM32" or "Betaflight").</li>
      </ol>
      <div class="callout callout--info">Read only: this downloads the log and nothing else. It never changes settings, erases the flash or reboots the quad.</div>
      <div class="btn-row usb-actions"><button class="btn btn--primary" data-act="connect" type="button">Connect</button></div>`);
  };

  const showConnected = () => {
    const pct = summary.totalSize ? Math.min(100, (summary.usedSize / summary.totalSize) * 100) : 0;
    const empty = summary.supported && summary.usedSize === 0;
    render(`
      <div class="usb-fc">
        <div><span class="stat-label">Quad</span><b>${esc(info.craftName || 'Unnamed craft')}</b></div>
        <div><span class="stat-label">Firmware</span><b>${esc(info.variant === 'BTFL' ? 'Betaflight' : info.variant)} ${esc(info.version)}</b></div>
        <div><span class="stat-label">Board</span><b>${esc(info.board || 'unknown')}</b></div>
      </div>
      ${info.variant !== 'BTFL' ? '<div class="callout callout--warn">This does not look like Betaflight firmware. The app is built for Betaflight 4.3 and newer.</div>' : ''}
      ${!summary.supported
        ? '<div class="callout callout--warn">No onboard flash found. This flight controller probably logs to an SD card: pull the card and drop the .BFL file instead.</div>'
        : `<div class="usb-flash">
            <div class="usb-flash-head"><span>Blackbox flash</span><span>${formatBytes(summary.usedSize)} of ${formatBytes(summary.totalSize)} used</span></div>
            <div class="progress"><div class="progress-bar" style="width:${pct.toFixed(1)}%"></div></div>
          </div>
          ${empty ? '<div class="callout callout--info">The flash is empty. Fly a pack with blackbox logging on, then come back.</div>' : ''}`}
      <div class="btn-row usb-actions">
        ${summary.supported && !empty ? `<button class="btn btn--primary" data-act="download" type="button">Download and analyse (${formatBytes(summary.usedSize)})</button>` : ''}
        <button class="btn" data-act="disconnect" type="button">Disconnect</button>
      </div>`);
  };

  const showProgress = (p) => {
    const pct = p.total ? (p.bytes / p.total) * 100 : 0;
    const eta = p.bytesPerSec > 0 ? (p.total - p.bytes) / p.bytesPerSec : NaN;
    const bar = body.querySelector('#usbProgress');
    if (!bar) {
      render(`
        <div class="usb-flash">
          <div class="usb-flash-head"><span id="usbProgressText"></span><span id="usbEta"></span></div>
          <div class="progress"><div class="progress-bar" id="usbProgress"></div></div>
        </div>
        <p class="hint">Keep the quad plugged in. Downloading a full 16 MB chip can take a few minutes.</p>
        <div class="btn-row usb-actions"><button class="btn" data-act="cancel" type="button">Cancel</button></div>`);
    }
    body.querySelector('#usbProgress').style.width = `${pct.toFixed(1)}%`;
    body.querySelector('#usbProgressText').textContent = `${formatBytes(p.bytes)} of ${formatBytes(p.total)}`;
    body.querySelector('#usbEta').textContent = p.bytesPerSec ? `${formatBytes(p.bytesPerSec)}/s${Number.isFinite(eta) && eta > 1 ? `, about ${formatTime(eta)} left` : ''}` : '';
  };

  async function disconnect() {
    abort?.abort();
    const c = fc;
    fc = null;
    if (c) await c.close();
  }

  async function connectPort(port) {
    await disconnect();
    render('<p class="hint">Connecting...</p>');
    const conn = new FcConnection(port);
    try {
      await conn.open();
      fc = conn;
      info = await conn.identify();
      summary = await conn.flashSummary();
      showConnected();
    } catch (err) {
      await conn.close();
      fc = null;
      showError(err instanceof SerialError && err.code === 'open'
        ? err.message
        : `${err.message || err} Make sure the quad is plugged in and nothing else is connected to it.`);
    }
  }

  async function connect() {
    let port;
    try {
      port = await navigator.serial.requestPort();
    } catch {
      showStart(); // the pilot closed the port picker
      return;
    }
    await connectPort(port);
  }

  async function download() {
    if (!fc) return;
    abort = new AbortController();
    showProgress({ bytes: 0, total: summary.usedSize, bytesPerSec: 0 });
    try {
      const bytes = await fc.downloadFlash({ onProgress: showProgress, signal: abort.signal });
      const name = filenameFor(info);
      await disconnect();
      dlg.close();
      onLog(new File([bytes], name, { type: 'application/octet-stream' }), bytes, name);
      toast?.('Log downloaded. Erase the flash in Betaflight Configurator once you have saved what you need.');
    } catch (err) {
      if (err.code === 'cancelled') {
        showConnected();
        return;
      }
      showError(err.message || String(err));
      await disconnect();
    }
  }

  body.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'connect') connect();
    if (act === 'download') download();
    if (act === 'cancel') abort?.abort();
    if (act === 'disconnect') disconnect().then(showStart);
  });

  // Closing the dialog always lets go of the port and resets to the first step.
  dlg.addEventListener('close', () => {
    disconnect();
    showStart();
  });

  // Opening the dialog always starts fresh: any leftover connection is released first.
  btn.addEventListener('click', () => {
    disconnect();
    showStart();
    dlg.showModal();
  });

  return {
    /** For tests: open the dialog connected to a given port, bypassing the browser's port picker. */
    async connectPort(port) {
      if (!dlg.open) dlg.showModal();
      await connectPort(port);
    },
  };
}
