import { LineChart, Heatmap } from './ui/charts.js';
import { buildRecommendations, classifyStep } from './engine/rules.js';
import { validate } from './engine/validator.js';
import { buildCli, buildUndoCli } from './engine/cli.js';
import { STYLES, SIZES, SIZE_ORDER, SIZE_ALIASES, getSize } from './engine/styles.js';
import { SOURCES } from './engine/sources.js';
import { STEP_TARGETS } from './engine/thresholds.js';
import { initUsb } from './ui/usb.js';
import { initApply } from './ui/apply.js';
import { serialSupported } from './serial/fc.js';
import { initPwa } from './ui/pwa.js';

// ------------------------------------------------------------------ helpers

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const AXES = ['Roll', 'Pitch', 'Yaw'];
const AXIS_COLORS = ['var(--roll)', 'var(--pitch)', 'var(--yaw)'];
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const axisColor = (a) => cssVar(['--roll', '--pitch', '--yaw'][a]);
const fmtNum = (v, d = 0) => (Number.isFinite(v) ? v.toFixed(d) : 'n/a');

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(`availtune.${key}`);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`availtune.${key}`, JSON.stringify(value));
    } catch {
      /* private mode, ignore */
    }
  },
};

function toast(msg) {
  let el = $('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 1800);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

function download(name, text) {
  const blob = new Blob([text], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sourceLinks(ids) {
  const uniq = [...new Set(ids)];
  return uniq
    .map((id) => SOURCES[id])
    .filter(Boolean)
    .map((s) => (s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a>` : `<span>${esc(s.title)}</span>`))
    .join('');
}

// ------------------------------------------------------------------ state

const state = {
  fileName: '',
  logs: [],
  logIndex: null,
  summary: null,
  analysis: null,
  overview: null,
  recs: [],
  ctx: null,
  enabled: new Set(),
  validation: null,
  activeTab: 'tune',
  sizeConfirmed: false,
  charts: [],
  rendered: new Set(),
  inputs: {
    style: store.get('style', 'freestyle'),
    size: store.get('size', '5'),
    motorTemp: null, // asked fresh every log on purpose
    link: store.get('link', 'auto'),
  },
};

// ------------------------------------------------------------------ worker

let worker = null;
function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = onWorkerMessage;
  worker.onerror = (e) => {
    showError(`The analysis worker crashed: ${e.message || 'unknown error'}. Try reloading the page.`);
    worker = null;
  };
  return worker;
}

function onWorkerMessage(e) {
  const msg = e.data;
  switch (msg.type) {
    case 'logs':
      state.logs = msg.list;
      renderLogPicker();
      break;
    case 'progress':
      setProgress(msg.stage, msg.frac);
      break;
    case 'result':
      state.summary = msg.summary;
      state.analysis = msg.analysis;
      state.overview = msg.overview;
      state.logIndex = msg.index;
      showResults();
      break;
    case 'error':
      showError(msg.message);
      break;
    default:
      break;
  }
}

// ------------------------------------------------------------------ file handling

async function handleFile(file, downloaded = null) {
  if (!file) return;
  hideError();
  if (file.size === 0) return showError('That file is empty.');
  if (file.size > 1024 * 1024 * 1024) return showError('That file is over 1 GB. Split it or export a single log first.');
  state.fileName = file.name;
  // Every new flight needs its own motor temperature check.
  state.inputs.motorTemp = null;
  for (const r of document.querySelectorAll('input[name="temp"]')) r.checked = false;
  $('#tempGroup').closest('fieldset').classList.add('needs-answer');
  $('#tempHint').textContent = 'Answer this before using the recommendations. Filter reductions stay locked until you confirm the motors were not hot.';
  const info = $('#fileInfo');
  info.hidden = false;
  info.innerHTML = `<b>${esc(file.name)}</b><br>${(file.size / 1024 / 1024).toFixed(2)} MB${downloaded ? ' , downloaded over USB<br><button class="link-btn" id="saveBbl" type="button">Save a copy (.BBL)</button>' : ''}`;
  if (downloaded) {
    $('#saveBbl').addEventListener('click', () => {
      const blob = new Blob([downloaded], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }
  $('#dropzone').classList.add('compact');
  $('.dz-title').textContent = 'Load a different log';
  setProgress('Reading file', 0);
  const buffer = await file.arrayBuffer();
  getWorker().postMessage({ type: 'load', buffer }, [buffer]);
}

function renderLogPicker() {
  const wrap = $('#logPickerWrap');
  const sel = $('#logPicker');
  const usable = state.logs.filter((l) => !l.error);
  if (!usable.length) {
    showError(state.logs[0]?.error || 'No readable logs in this file.');
    return;
  }
  sel.innerHTML = state.logs
    .map((l) => `<option value="${l.index}" ${l.error ? 'disabled' : ''}>Log ${l.index + 1}: ${(l.bytes / 1024).toFixed(0)} KB${l.logStart ? ' , ' + esc(l.logStart.replace('T', ' ').slice(0, 16)) : ''}${l.error ? ' (unreadable)' : ''}</option>`)
    .join('');
  wrap.hidden = state.logs.length < 2;
  // Default to the biggest log, which is usually the real flight.
  const best = usable.reduce((a, b) => (b.bytes > a.bytes ? b : a));
  sel.value = String(best.index);
  analyze(best.index);
}

function analyze(index) {
  hideError();
  setProgress('Decoding', 0);
  getWorker().postMessage({ type: 'analyze', index });
}

// ------------------------------------------------------------------ view switching

function setProgress(stage, frac) {
  $('#emptyState').hidden = true;
  $('#results').hidden = true;
  $('#loading').hidden = false;
  $('#loadingLabel').textContent = `${stage}...`;
  $('#progressBar').style.width = `${Math.round(Math.min(1, Math.max(0, frac)) * 100)}%`;
}

function showError(message) {
  $('#loading').hidden = true;
  const box = $('#errorBox');
  box.hidden = false;
  box.innerHTML = `<b>Could not analyse this log.</b> ${esc(message)}`;
  if (!state.analysis) $('#emptyState').hidden = false;
}

function hideError() {
  $('#errorBox').hidden = true;
}

function destroyCharts() {
  for (const c of state.charts) c.destroy();
  state.charts = [];
  state.rendered.clear();
}

function showResults() {
  $('#loading').hidden = true;
  $('#emptyState').hidden = true;
  $('#results').hidden = false;
  destroyCharts();
  for (const id of ['tune', 'step', 'noise', 'spectrogram', 'fr', 'log']) $(`#tab-${id}`).innerHTML = '';
  updateLinkHint();
  applyCraftSize();
  renderSummary();
  renderWarnings();
  runEngine();
  selectTab(state.activeTab);
  // On phones the setup panels sit above the results, so bring the results into view.
  if (window.matchMedia('(max-width: 860px)').matches) $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** Throws away a rendered tab so it rebuilds with current inputs. */
function resetTab(id) {
  const panel = $(`#tab-${id}`);
  const keep = [];
  for (const c of state.charts) {
    if (panel.contains(c.container)) c.destroy();
    else keep.push(c);
  }
  state.charts = keep;
  panel.innerHTML = '';
  state.rendered.delete(id);
  if (state.activeTab === id) selectTab(id);
}

function selectTab(id) {
  state.activeTab = id;
  for (const b of $('#tabs').querySelectorAll('button')) b.setAttribute('aria-selected', String(b.dataset.tab === id));
  for (const p of document.querySelectorAll('.tab-panel')) p.hidden = p.id !== `tab-${id}`;
  if (!state.rendered.has(id)) {
    state.rendered.add(id);
    ({ tune: renderTune, step: renderStep, noise: renderNoise, spectrogram: renderSpectrogram, fr: renderFr, log: renderLogTab }[id])();
  }
}

// ------------------------------------------------------------------ summary + warnings

function renderSummary() {
  const s = state.summary;
  const c = s.config;
  const a = state.analysis;
  const L = a.noise.levels;
  const pidMode = c.simplified.pidsMode > 0 ? `Sliders (${c.simplified.pidsMode === 2 ? 'RPY' : 'RP'})` : 'Raw numbers';
  const filterMode = [c.simplified.gyroFilter ? 'gyro slider' : 'gyro raw', c.simplified.dtermFilter ? 'D-term slider' : 'D-term raw'].join(', ');
  const pill = (label, lvl) => `<span class="pill pill--${lvl}" title="${esc(label)}: ${lvl}">${esc(label)}</span>`;
  const mins = Math.floor(s.duration / 60);
  const secs = Math.round(s.duration % 60);
  $('#summary').innerHTML = `
    <div class="stat"><div class="stat-label">Quad</div><div class="stat-value">${esc(c.craftName || 'Unnamed craft')}</div><div class="stat-sub">${esc(c.board || 'Board unknown')}</div></div>
    <div class="stat"><div class="stat-label">Firmware</div><div class="stat-value">${esc(c.firmware.text)}</div><div class="stat-sub">${c.pidRateHz ? `${(c.pidRateHz / 1000).toFixed(c.pidRateHz % 1000 ? 1 : 0)} kHz PID loop` : 'PID loop unknown'}</div></div>
    <div class="stat"><div class="stat-label">Log</div><div class="stat-value">${mins}:${String(secs).padStart(2, '0')} at ${(s.rateHz / 1000).toFixed(s.rateHz % 1000 ? 1 : 0)} kHz</div><div class="stat-sub">${s.n.toLocaleString()} frames${a.isChirp ? ', CHIRP' : ''}</div></div>
    <div class="stat"><div class="stat-label">Tuning mode</div><div class="stat-value">${esc(pidMode)}</div><div class="stat-sub">${esc(filterMode)}</div></div>
    <div class="stat"><div class="stat-label">Noise</div><div class="pills">${pill('Motors', L.motor)}${pill('D-term', L.dterm)}${pill('Gyro', L.gyroFilt)}${pill('Raw gyro', L.gyroUnfilt)}</div></div>`;
}

function renderWarnings() {
  const list = state.summary.warnings.map((w) => `<div class="callout callout--${w.level === 'error' ? 'error' : w.level === 'warn' ? 'warn' : 'info'}">${esc(w.text)}</div>`);
  $('#warnings').innerHTML = list.join('');
}

// ------------------------------------------------------------------ engine

function linkRateHz() {
  if (state.inputs.link === 'auto') return state.summary?.rx?.hz ?? null;
  return Number(state.inputs.link);
}

function updateLinkHint() {
  const rx = state.summary?.rx;
  const hint = $('#linkHint');
  if (state.inputs.link !== 'auto') {
    hint.textContent = 'Using the rate you picked.';
  } else if (rx) {
    hint.textContent = `Detected ${rx.hz} Hz (${rx.source}).`;
  } else {
    hint.textContent = state.summary ? 'Could not detect the link rate. Pick it so feedforward rules can apply.' : 'Detected from the log when possible.';
  }
}

function runEngine() {
  if (!state.analysis) return;
  const inputs = {
    style: state.inputs.style,
    size: state.inputs.size,
    motorTemp: state.inputs.motorTemp ?? 'unknown',
    linkRateHz: linkRateHz(),
  };
  const logView = { config: state.summary.config, headers: state.summary.headers };
  const { ctx, recs } = buildRecommendations(logView, state.analysis, inputs);
  state.ctx = ctx;
  state.recs = recs;
  // Start with the defaults, then drop anything the validator blocks.
  let enabled = new Set(recs.filter((r) => r.kind === 'change' && r.defaultOn).map((r) => r.id));
  for (let pass = 0; pass < 4; pass++) {
    const { result } = validate(recs, ctx, [...enabled]);
    const next = new Set([...enabled].filter((id) => result.get(id).status !== 'blocked'));
    if (next.size === enabled.size) break;
    enabled = next;
  }
  state.enabled = enabled;
  revalidate();
  if (state.rendered.has('tune')) renderTune();
}

function revalidate() {
  state.validation = validate(state.recs, state.ctx, [...state.enabled]);
}

// ------------------------------------------------------------------ Tune tab

const CATEGORY_LABEL = {
  version: 'Heads up',
  mechanical: 'Hardware',
  filter: 'Filters',
  pid: 'P and D',
  iterm: 'I-term',
  throttle: 'Throttle',
  feedforward: 'Feedforward',
  setup: 'Style setup',
};
const CATEGORY_ORDER = ['version', 'mechanical', 'filter', 'pid', 'iterm', 'throttle', 'feedforward', 'setup'];

function renderTune() {
  const panel = $('#tab-tune');
  const { recs } = state;
  const tempMissing = !state.inputs.motorTemp;
  const changes = recs.filter((r) => r.kind === 'change');
  const advice = recs.filter((r) => r.kind !== 'change');

  const groups = CATEGORY_ORDER.map((cat) => ({ cat, items: changes.filter((r) => r.category === cat) })).filter((g) => g.items.length);

  panel.innerHTML = `
    <div class="tune-layout">
      <div>
        ${!state.sizeConfirmed ? `<div class="callout callout--info ask-row size-ask"><div><b>What size is ${esc(state.summary.config.craftName || 'this quad')}?</b> The safety ranges depend on it. Your pick is saved for this craft name.</div><select id="sizeInline" class="select-inline" aria-label="Quad size">${sizeOptionsHtml()}</select><button class="btn btn--sm" id="sizeConfirm" type="button">Use this size</button></div>` : ''}
        ${tempMissing ? `<div class="callout callout--warn ask-row temp-ask"><div><b>How hot were the motors right after this flight?</b> Until you answer, anything that reduces filtering stays locked.</div><div class="btn-row"><button class="btn btn--sm" data-temp="cool" type="button">Cool / warm</button><button class="btn btn--sm" data-temp="warm" type="button">Hot but holdable</button><button class="btn btn--sm" data-temp="hot" type="button">Too hot to hold</button></div></div>` : ''}
        <div class="section-title">This round <small>${changes.length ? 'Tick what you want in the CLI. Each item passed the same safety validator.' : 'No changes needed from this log.'}</small></div>
        <div class="rec-list" id="recList">
          ${groups.map((g) => `<div class="group-label">${CATEGORY_LABEL[g.cat] ?? g.cat}</div>${g.items.map(recCard).join('')}`).join('') || `<div class="callout callout--ok">Nothing to change for ${esc(STYLES[state.inputs.style].label.toLowerCase())} based on this log. Nice. Keep an eye on motor temps and fly another pack to confirm.</div>`}
        </div>
        ${advice.length ? `<div class="section-title">Notes and advice</div><div class="rec-list">${advice.map(recCard).join('')}</div>` : ''}
      </div>
      <div class="tune-side">
        <div class="card cli-box">
          <div class="cli-head"><h3>CLI for Betaflight</h3><span id="cliCount" class="tag"></span></div>
          <textarea class="cli" id="cliText" readonly spellcheck="false" aria-label="CLI commands"></textarea>
          <div class="btn-row">
            <button class="btn btn--primary" id="writeQuad" type="button" ${serialSupported() ? '' : 'disabled title="Needs Chrome or Edge on a computer"'}>Write to quad over USB</button>
            <button class="btn" id="copyCli" type="button">Copy CLI</button>
            <button class="btn" id="downloadCli" type="button">Download .txt</button>
          </div>
          <p class="hint" style="margin:0">${serialSupported() ? 'Writing backs up first, verifies everything and only saves if every check passes.' : 'Writing to the quad needs Chrome or Edge. You can still copy the CLI and paste it into Betaflight yourself.'}</p>
          <details class="undo">
            <summary>Undo this round</summary>
            <textarea class="cli" id="undoText" readonly spellcheck="false" aria-label="Undo CLI"></textarea>
            <div class="btn-row"><button class="btn btn--sm" id="copyUndo" type="button">Copy undo CLI</button></div>
          </details>
        </div>
        <div class="card">
          <div class="cli-head"><h3>PIDs after this round</h3></div>
          <div id="pidPreview"></div>
        </div>
        <div class="card">
          <h3 style="font-size:14px;margin-bottom:8px">After you fly</h3>
          <ol class="checklist">
            <li>Before pasting: <code>diff all</code>, save the output. That is your full restore.</li>
            <li>Fly one pack the same way you flew this log.</li>
            <li>Land and hand-feel every motor right away. Too hot to hold means undo this round.</li>
            <li>Listen for grinding or humming when arming. That means D is too high.</li>
            <li>Log again and drop the new file here for the next round.</li>
          </ol>
        </div>
      </div>
    </div>`;

  const inline = $('#sizeInline');
  if (inline) {
    inline.value = state.inputs.size;
    $('#sizeConfirm').addEventListener('click', () => {
      setSize(inline.value, true);
      runEngine();
      resetTab('step');
    });
  }
  panel.querySelectorAll('[data-temp]').forEach((b) => {
    b.addEventListener('click', () => {
      const radio = document.querySelector(`input[name="temp"][value="${b.dataset.temp}"]`);
      radio.checked = true;
      radio.dispatchEvent(new Event('change'));
    });
  });
  panel.querySelectorAll('.rec-check').forEach((cb) => {
    cb.addEventListener('change', () => {
      if (cb.checked) state.enabled.add(cb.dataset.id);
      else state.enabled.delete(cb.dataset.id);
      revalidate();
      refreshTuneState();
    });
  });
  $('#writeQuad').addEventListener('click', () => {
    if (!selectedRecs().length) return toast('Tick at least one change first');
    applyUi.open();
  });
  $('#copyCli').addEventListener('click', async () => {
    const text = $('#cliText').value;
    if (!text) return toast('Nothing selected yet');
    toast((await copyText(text)) ? 'CLI copied. Back up with diff all first.' : 'Copy failed, select the text manually');
  });
  $('#downloadCli').addEventListener('click', () => {
    const text = $('#cliText').value;
    if (!text) return toast('Nothing selected yet');
    download(`lazytune-${slug(state.summary.config.craftName || 'quad')}-${new Date().toISOString().slice(0, 10)}.txt`, text);
  });
  $('#copyUndo').addEventListener('click', async () => {
    const text = $('#undoText').value;
    if (!text) return toast('Nothing to undo');
    toast((await copyText(text)) ? 'Undo CLI copied' : 'Copy failed');
  });
  refreshTuneState();
}

/** Ticked recommendations that passed validation: exactly what the CLI text and the writer use. */
function selectedRecs() {
  if (!state.validation) return [];
  const { result } = state.validation;
  return state.recs.filter((r) => r.kind === 'change' && state.enabled.has(r.id) && result.get(r.id)?.status !== 'blocked');
}

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'quad';
}

function recCard(r) {
  const isChange = r.kind === 'change';
  const changes = isChange
    ? `<table class="changes">${r.changes.map((c) => `<tr><td><code>${esc(c.name)}</code></td><td class="from">${esc(c.from)}</td><td class="arrow">&rarr;</td><td class="to">${esc(c.to)}</td></tr>`).join('')}</table>`
    : '';
  const icon = r.severity === 'high' ? 'pill--high' : r.severity === 'medium' ? 'pill--moderate' : 'pill--info';
  return `
    <article class="rec ${isChange ? 'rec--change' : 'rec--advice'}" data-id="${r.id}">
      <div class="rec-head">
        ${isChange ? `<input type="checkbox" class="rec-check" data-id="${r.id}" aria-label="Include ${esc(r.title)}">` : `<svg class="rec-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 11v6M12 7.5v.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`}
        <div class="rec-body">
          <h4>${esc(r.title)}</h4>
          <div class="rec-meta">
            <span class="tag">${esc(CATEGORY_LABEL[r.category] ?? r.category)}</span>
            ${!isChange ? `<span class="pill ${icon} pill--plain">${r.severity === 'high' ? 'Important' : r.severity === 'medium' ? 'Worth doing' : 'FYI'}</span>` : ''}
            ${isChange && !r.defaultOn ? '<span class="tag">Optional</span>' : ''}
            <span class="val-badge"></span>
          </div>
          <p class="rec-why">${esc(r.why)}</p>
          ${changes}
          <ul class="val-msgs"></ul>
          <div class="sources">Sources: ${sourceLinks(r.src)}</div>
        </div>
      </div>
    </article>`;
}

function refreshTuneState() {
  const { result, predicted } = state.validation;
  for (const r of state.recs) {
    const el = document.querySelector(`.rec[data-id="${r.id}"]`);
    if (!el) continue;
    const v = result.get(r.id);
    const cb = el.querySelector('.rec-check');
    const on = state.enabled.has(r.id) && v.status !== 'blocked';
    if (cb) {
      cb.checked = on;
      cb.disabled = v.status === 'blocked' && !state.enabled.has(r.id);
    }
    el.classList.toggle('is-on', on);
    el.classList.toggle('is-blocked', v.status === 'blocked');
    const badge = el.querySelector('.val-badge');
    if (r.kind === 'change') {
      badge.innerHTML = v.status === 'blocked' ? '<span class="pill pill--blocked">Blocked by safety check</span>' : v.status === 'warn' ? '<span class="pill pill--warn">Check the note</span>' : '<span class="pill pill--ok">Passes safety checks</span>';
    }
    el.querySelector('.val-msgs').innerHTML = v.messages.map((m) => `<li class="${v.status === 'blocked' && !m.startsWith('Uses') ? 'blocked' : v.status === 'warn' ? 'warn' : ''}">${esc(m)}</li>`).join('');
  }
  // A blocked item that is still ticked gets unticked so it never reaches the CLI.
  const selected = selectedRecs();
  const meta = {
    craft: state.summary.config.craftName,
    style: STYLES[state.inputs.style].label,
    firmware: state.summary.config.firmware.text,
    fileName: state.fileName,
    logIndex: state.logs.length > 1 ? state.logIndex : undefined,
    date: new Date().toISOString().slice(0, 16).replace('T', ' '),
  };
  const cli = buildCli(selected, meta);
  $('#cliText').value = cli || '# Nothing selected. Tick a recommendation to build the CLI.';
  $('#undoText').value = buildUndoCli(selected, meta);
  $('#copyCli').disabled = !cli;
  $('#downloadCli').disabled = !cli;
  const n = selected.reduce((s, r) => s + r.changes.length, 0);
  $('#cliCount').textContent = `${n} setting${n === 1 ? '' : 's'}`;
  renderPidPreview(predicted);
}

function renderPidPreview(predicted) {
  const cfg = state.summary.config;
  const showDmax = cfg.axes.some((a) => a.peakD !== a.baseD) || predicted.some((a) => a.peakD !== a.baseD);
  const cell = (before, after) => (before === after ? `<td>${after}</td>` : `<td class="changed" title="was ${before}">${after}</td>`);
  const rows = [0, 1, 2].map((a) => {
    const b = cfg.axes[a];
    const p = predicted[a];
    return `<tr><td class="axis" style="color:${AXIS_COLORS[a]}">${AXES[a]}</td>${cell(b.P, p.P)}${cell(b.I, p.I)}${cell(b.baseD, p.baseD)}${showDmax ? cell(b.peakD, p.peakD) : ''}${cell(b.F, p.F)}</tr>`;
  });
  const note = cfg.simplified.pidsMode > 0 ? '<p class="hint">Slider maths from Betaflight simplified_tuning.c. Firmware rounds, so expect plus or minus 1.</p>' : '';
  $('#pidPreview').innerHTML = `<table class="pid-table"><thead><tr><th></th><th>P</th><th>I</th><th>${showDmax ? 'D base' : 'D'}</th>${showDmax ? '<th>D max</th>' : ''}<th>FF</th></tr></thead><tbody>${rows.join('')}</tbody></table>${note}`;
}

// ------------------------------------------------------------------ Step tab

function renderStep() {
  const panel = $('#tab-step');
  const step = state.analysis.step;
  const targets = state.ctx?.targets ?? STEP_TARGETS[state.inputs.style];
  panel.innerHTML = `
    <p class="legend-note">How the quad follows your sticks. A perfect response climbs to 1.0 and stays there. Overshoot above 1.0 with wiggles means not enough damping. A slow climb with no overshoot means P can go up. Method: Plasmatree PID-Analyzer style Wiener deconvolution, ${step.axes[0].windows} windows per axis.</p>
    <div class="grid-3" id="stepCharts"></div>
    <div class="section-title">Below vs above TPA breakpoint <small>Roll and pitch. Split at ${(step.tpaThrottle * 100).toFixed(0)}% throttle.</small></div>
    <div class="grid-2" id="tpaCharts"></div>`;
  const wrap = $('#stepCharts');
  for (let a = 0; a < 3; a++) {
    const ax = step.axes[a];
    const card = document.createElement('div');
    card.className = 'card';
    const chartEl = document.createElement('div');
    card.appendChild(chartEl);
    const series = [];
    const color = axisColor(a);
    if (ax.all.resp) series.push({ x: step.timeMs, y: ax.all.resp, color, label: 'All', width: 2.2 });
    if (ax.low.resp) series.push({ x: step.timeMs, y: ax.low.resp, color: cssVar('--text-2'), label: '< 500 deg/s', width: 1.2, dash: [5, 4], alpha: 0.8 });
    if (ax.high.resp) series.push({ x: step.timeMs, y: ax.high.resp, color: cssVar('--accent'), label: '> 500 deg/s', width: 1.2, dash: [2, 3], alpha: 0.9 });
    const maxY = Math.max(1.4, ...series.map((s) => Math.max(...Array.from(s.y).filter(Number.isFinite))) .map((v) => v + 0.08));
    wrap.appendChild(card);
    state.charts.push(new LineChart(chartEl, {
      title: AXES[a],
      series,
      xRange: [0, 500],
      yRange: [0, Math.min(2.5, maxY)],
      xLabel: 'Time (ms)',
      xUnit: ' ms',
      hLines: [{ y: 1, color: cssVar('--muted'), dash: [4, 4] }],
      height: 250,
    }));
    const m = ax.all.metrics;
    const info = document.createElement('div');
    if (m) {
      const cls = a < 2 ? classifyStep(m, targets) : { issue: 'n/a' };
      const verdict = {
        ok: ['ok', `On target for ${STYLES[state.inputs.style].label.toLowerCase()}.`],
        overshoot: ['moderate', 'Overshoots more than the style target.'],
        ringing: ['moderate', 'Overshoot with ringing: wants more damping.'],
        slow: ['info', 'Slow rise with no overshoot: room for more P.'],
        windup: ['moderate', 'Slow overshoot that fades late: I-term windup.'],
        none: ['info', 'Not enough data.'],
        'n/a': ['info', 'Yaw is shown for reference only.'],
      }[cls.issue];
      info.innerHTML = `
        <div class="metrics">
          <span>Overshoot <b>${fmtNum(m.overshootPct, 1)}%</b></span>
          <span>Rise <b>${fmtNum(m.riseMs, 0)} ms</b></span>
          <span>Delay <b>${fmtNum(m.delayMs, 0)} ms</b></span>
          <span>Peak at <b>${fmtNum(m.peakMs, 0)} ms</b></span>
          <span>Settles <b>${fmtNum(m.settleMs, 0)} ms</b></span>
          <span>Windows <b>${ax.all.used}/${ax.windows}</b></span>
        </div>
        <div class="verdict"><span class="pill pill--${verdict[0]}">${esc(verdict[1])}</span></div>`;
    } else {
      info.innerHTML = `<div class="verdict"><span class="pill pill--info">Not enough stick input on ${AXES[a].toLowerCase()} (${ax.all.used} usable windows).</span></div>`;
    }
    const rej = Object.entries(ax.rejected);
    if (rej.length) info.innerHTML += `<p class="hint">Dropped windows: ${rej.map(([k, v]) => `${esc(k)} ${v}`).join(', ')}.</p>`;
    card.appendChild(info);
  }

  const tpaWrap = $('#tpaCharts');
  for (let a = 0; a < 2; a++) {
    const ax = step.axes[a];
    const card = document.createElement('div');
    card.className = 'card';
    const chartEl = document.createElement('div');
    card.appendChild(chartEl);
    tpaWrap.appendChild(card);
    const series = [];
    if (ax.belowTpa.resp) series.push({ x: step.timeMs, y: ax.belowTpa.resp, color: axisColor(a), label: `Below (${ax.belowTpa.used})`, width: 2 });
    if (ax.aboveTpa.resp) series.push({ x: step.timeMs, y: ax.aboveTpa.resp, color: cssVar('--warn'), label: `Above (${ax.aboveTpa.used})`, width: 2, dash: [5, 3] });
    if (!series.length) {
      chartEl.innerHTML = `<p class="hint">${AXES[a]}: not enough data on both sides of the TPA breakpoint.</p>`;
      continue;
    }
    state.charts.push(new LineChart(chartEl, {
      title: AXES[a],
      series,
      xRange: [0, 500],
      yRange: [0, 1.8],
      xLabel: 'Time (ms)',
      xUnit: ' ms',
      hLines: [{ y: 1, color: cssVar('--muted') }],
      height: 220,
    }));
  }
}

// ------------------------------------------------------------------ Noise tab

function filterMarkers() {
  const f = state.summary.config.filters;
  const markers = [];
  const bands = [];
  if (f.gyroLpf1DynMin) markers.push({ x: f.gyroLpf1DynMin, label: `Gyro LPF1 ${f.gyroLpf1DynMin}-${f.gyroLpf1DynMax}`, color: cssVar('--warn') });
  else if (f.gyroLpf1Hz) markers.push({ x: f.gyroLpf1Hz, label: `Gyro LPF1 ${f.gyroLpf1Hz}`, color: cssVar('--warn') });
  if (f.gyroLpf2Hz) markers.push({ x: f.gyroLpf2Hz, label: `Gyro LPF2 ${f.gyroLpf2Hz}`, color: cssVar('--warn'), row: 1 });
  if (f.dynNotchCount > 0 && f.dynNotchMin && f.dynNotchMax) bands.push({ x0: f.dynNotchMin, x1: f.dynNotchMax, color: 'rgba(147,164,255,0.07)' });
  return { markers, bands };
}

function renderNoise() {
  const panel = $('#tab-noise');
  const a = state.analysis;
  const n = a.noise;
  const nyq = a.fs / 2;
  const xMax = Math.min(nyq, 1000);
  const { markers, bands } = filterMarkers();
  const peakMarkers = n.peaks.map((p, i) => ({ x: p.freq, label: `${Math.round(p.freq)} Hz ${p.kind === 'frame' ? 'frame' : p.kind === 'motor' ? 'motor' : ''}`.trim(), color: cssVar(p.kind === 'frame' ? '--bad' : '--info'), row: 2 + (i % 2) }));
  const m = n.metrics;
  const lvl = n.levels;
  const fmtArr = (arr, d = 2) => (arr ? arr.map((v) => (v === null ? 'n/a' : v.toFixed(d))).join(' / ') : 'n/a');

  panel.innerHTML = `
    <p class="legend-note">Gyro noise spectrum, roll, pitch and yaw. The faint line is raw gyro, the coloured line is what the PID loop sees after filtering. Shaded band is the dynamic notch range. ${state.summary.unfiltSource ? `Unfiltered source: ${esc(state.summary.unfiltSource)}.` : 'No unfiltered gyro in this log.'}</p>
    <div class="grid-3" id="noiseCharts"></div>
    <div class="section-title">D-term noise <small>High D-term noise is the main cause of hot motors.</small></div>
    <div class="card"><div id="dtermChart"></div></div>
    <div class="section-title">Noise levels <small>Thresholds are provisional until calibrated against real logs.</small></div>
    <div class="card">
      <table class="kv">
        <tr><td>Motor output noise above 80 Hz (max motor, % of range)</td><td>${fmtNum(m.motorHfPct, 2)}% <span class="pill pill--${lvl.motor}">${lvl.motor}</span></td></tr>
        <tr><td>D-term above 80 Hz (roll / pitch / yaw, % of motor range)</td><td>${fmtArr(m.dtermHfPct)} <span class="pill pill--${lvl.dterm}">${lvl.dterm}</span></td></tr>
        <tr><td>Filtered gyro above 80 Hz (deg/s RMS)</td><td>${fmtArr(m.gyroFiltHf)} <span class="pill pill--${lvl.gyroFilt}">${lvl.gyroFilt}</span></td></tr>
        <tr><td>Raw gyro above 80 Hz (deg/s RMS)</td><td>${fmtArr(m.gyroUnfiltHf, 1)} <span class="pill pill--${lvl.gyroUnfilt}">${lvl.gyroUnfilt}</span></td></tr>
      </table>
    </div>
    <div class="section-title">Resonance peaks <small>Found in the raw roll and pitch gyro, tracked across throttle.</small></div>
    <div class="card">${n.peaks.length ? `<table class="kv">${n.peaks.map((p) => `<tr><td>${Math.round(p.freq)} Hz, ${p.prominence.toFixed(1)} dB above the floor</td><td>${p.kind === 'frame' ? 'Fixed frequency: frame resonance (dynamic notch job)' : p.kind === 'motor' ? `Moves with throttle: motor noise${p.motorHarmonic ? ` (harmonic ${p.motorHarmonic})` : ''} (RPM filter job)` : 'Could not classify'}${p.attenuationDb !== null ? `, filters knock it down ${p.attenuationDb.toFixed(0)} dB` : ''}</td></tr>`).join('')}</table>` : '<p class="hint" style="margin:0">No clear resonance peaks. Clean build.</p>'}</div>`;

  const wrap = $('#noiseCharts');
  for (let ax = 0; ax < 3; ax++) {
    const card = document.createElement('div');
    card.className = 'card';
    const el = document.createElement('div');
    card.appendChild(el);
    wrap.appendChild(card);
    const series = [];
    if (n.gyroUnfiltDb) series.push({ x: n.freq, y: n.gyroUnfiltDb[ax], color: cssVar('--muted'), label: 'Raw', width: 1.1, alpha: 0.75 });
    series.push({ x: n.freq, y: n.gyroFiltDb[ax], color: axisColor(ax), label: 'Filtered', width: 1.8 });
    state.charts.push(new LineChart(el, {
      title: AXES[ax],
      series,
      xRange: [0, xMax],
      xLabel: 'Frequency (Hz)',
      yLabel: 'dB',
      xUnit: ' Hz',
      yUnit: ' dB',
      markers: ax < 2 ? [...markers, ...peakMarkers] : markers,
      bands,
      height: 250,
    }));
  }

  const dSeries = [];
  n.dtermDb.forEach((d, ax) => {
    if (d && ax < 3) dSeries.push({ x: n.freq, y: d, color: axisColor(ax), label: AXES[ax], width: 1.5 });
  });
  if (dSeries.length) {
    state.charts.push(new LineChart($('#dtermChart'), { series: dSeries, xRange: [0, xMax], xLabel: 'Frequency (Hz)', yLabel: 'dB', xUnit: ' Hz', yUnit: ' dB', height: 240 }));
  } else {
    $('#dtermChart').innerHTML = '<p class="hint">No D-term data in this log.</p>';
  }
}

// ------------------------------------------------------------------ Spectrogram tab

function renderSpectrogram() {
  const panel = $('#tab-spectrogram');
  const sgs = state.analysis.noise.spectrograms;
  const options = [
    sgs.unfiltered && ['unfiltered', 'Raw gyro (roll + pitch)'],
    ['filtered', 'Filtered gyro (roll + pitch)'],
    sgs.dterm && ['dterm', 'D-term (roll + pitch)'],
  ].filter(Boolean);
  panel.innerHTML = `
    <p class="legend-note">Noise by throttle. Bright lines that slant up with throttle are motor noise, which the RPM filter handles. Bright vertical stripes that stay put are frame resonance, which the dynamic notch handles.${state.summary.hasERpm ? ' Dashed lines are the motor fundamental and its 2nd and 3rd harmonics from eRPM.' : ''}</p>
    <div style="margin-bottom:12px"><select id="sgSource" class="select-inline" aria-label="Spectrogram source">${options.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
    <div class="card"><div id="sgChart"></div></div>`;
  const draw = () => {
    const key = $('#sgSource').value;
    const sg = sgs[key];
    const old = state.charts.find((c) => c.container.id === 'sgChart');
    if (old) {
      old.destroy();
      state.charts.splice(state.charts.indexOf(old), 1);
    }
    const overlays = [];
    if (state.summary.hasERpm) {
      for (const h of [1, 2, 3]) {
        const pts = sg.bins.filter((b) => b.motorHz && b.count).map((b) => ({ x: b.motorHz * h, y: b.throttle })).filter((p) => p.x <= sg.freq[sg.freq.length - 1]);
        overlays.push({ points: pts, color: h === 1 ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.45)', dash: h === 1 ? [6, 4] : [2, 4] });
      }
    }
    state.charts.push(new Heatmap($('#sgChart'), {
      x: sg.freq,
      rows: sg.bins.map((b) => ({ y: b.throttle, values: b.db, overlay: b.motorHz })),
      xLabel: 'Frequency (Hz)',
      yLabel: 'Throttle',
      yFormat: (v) => `${Math.round(v * 100)}%`,
      overlays,
      height: 360,
    }));
  };
  $('#sgSource').addEventListener('change', draw);
  draw();
}

// ------------------------------------------------------------------ Frequency response tab

function renderFr() {
  const panel = $('#tab-fr');
  const fr = state.analysis.fr;
  panel.innerHTML = `
    <p class="legend-note">Closed-loop frequency response from setpoint to gyro. Flat at 0 dB means the quad follows the stick perfectly. A hump above 0 dB is a resonant peak (underdamped), and the -3 dB point is the bandwidth. ${state.analysis.isChirp ? 'This is a CHIRP log, so this view is the most reliable one.' : 'On normal freestyle logs this is rough, only trust it where coherence is high. CHIRP logs from Betaflight 2026.6 give a much cleaner picture.'}</p>
    <div class="grid-2">
      <div class="card"><div id="frMag"></div></div>
      <div class="card"><div id="frCoh"></div></div>
    </div>
    <div class="section-title">Summary</div>
    <div class="card"><table class="kv">${fr.map((r, a) => `<tr><td>${AXES[a]}</td><td>${r.metrics.valid ? `bandwidth ${r.metrics.bandwidthHz ? r.metrics.bandwidthHz.toFixed(0) + ' Hz' : 'above range'}, resonant peak ${r.metrics.peakDb.toFixed(1)} dB at ${r.metrics.peakHz?.toFixed(0)} Hz, low-frequency latency about ${r.metrics.delayMs !== null ? r.metrics.delayMs.toFixed(0) + ' ms' : 'n/a'}` : 'not enough coherent data'}</td></tr>`).join('')}</table></div>`;
  const masked = (r, key) => Float64Array.from(r[key], (v, i) => (r.coherence[i] >= 0.5 ? v : NaN));
  state.charts.push(new LineChart($('#frMag'), {
    title: 'Magnitude (coherence above 0.5)',
    series: fr.map((r, a) => ({ x: r.freq, y: masked(r, 'magDb'), color: axisColor(a), label: AXES[a], width: 1.6 })),
    xLog: true,
    xRange: [2, 150],
    yRange: [-15, 10],
    xLabel: 'Frequency (Hz)',
    yLabel: 'dB',
    xUnit: ' Hz',
    yUnit: ' dB',
    hLines: [{ y: 0, color: cssVar('--muted') }, { y: -3, color: cssVar('--warn'), dash: [2, 4] }],
    height: 260,
  }));
  state.charts.push(new LineChart($('#frCoh'), {
    title: 'Coherence',
    series: fr.map((r, a) => ({ x: r.freq, y: r.coherence, color: axisColor(a), label: AXES[a], width: 1.4 })),
    xLog: true,
    xRange: [2, 150],
    yRange: [0, 1],
    xLabel: 'Frequency (Hz)',
    xUnit: ' Hz',
    height: 260,
  }));
}

// ------------------------------------------------------------------ Log tab

function renderLogTab() {
  const panel = $('#tab-log');
  const s = state.summary;
  const ov = state.overview;
  const headers = Object.entries(s.headers).sort(([a], [b]) => a.localeCompare(b));
  panel.innerHTML = `
    <div class="card"><div id="ovThrottle"></div></div>
    <div class="card" style="margin-top:14px"><div id="ovRoll"></div></div>
    <div class="grid-2" style="margin-top:14px">
      <div class="card">
        <h3 style="font-size:14px;margin-bottom:8px">Decoder</h3>
        <table class="kv">
          <tr><td>Frames decoded</td><td>${s.n.toLocaleString()} (I ${s.stats.validI.toLocaleString()}, P ${s.stats.validP.toLocaleString()})</td></tr>
          <tr><td>Corrupt frames skipped</td><td>${s.stats.corruptFrames}</td></tr>
          <tr><td>Contiguous segments</td><td>${s.segments}</td></tr>
          <tr><td>Events</td><td>${s.events} (${s.disarms} disarm)</td></tr>
          <tr><td>Setpoint source</td><td>${esc(s.setpointSource)}</td></tr>
          <tr><td>Motors / eRPM</td><td>${s.motorCount} motors, ${s.hasERpm ? 'eRPM logged' : 'no eRPM'}</td></tr>
          <tr><td>Debug mode</td><td>${esc(s.config.debugMode)}</td></tr>
          <tr><td>Fields</td><td>${esc(s.fieldNames.join(', '))}</td></tr>
        </table>
      </div>
      <div class="card">
        <h3 style="font-size:14px;margin-bottom:8px">Header (${headers.length})</h3>
        <input class="search" id="hdrSearch" type="search" placeholder="Filter settings, e.g. dyn_notch" aria-label="Filter header">
        <div class="kv-wrap"><table class="kv" id="hdrTable">${headers.map(([k, v]) => `<tr data-k="${esc(k.toLowerCase())}"><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table></div>
      </div>
    </div>`;
  $('#hdrSearch').addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    for (const tr of $('#hdrTable').rows) tr.hidden = q && !tr.dataset.k.includes(q) && !tr.cells[1].textContent.toLowerCase().includes(q);
  });
  const thrPct = Float32Array.from(ov.throttle, (v) => v * 100);
  state.charts.push(new LineChart($('#ovThrottle'), {
    title: 'Throttle',
    series: [{ x: ov.t, y: thrPct, color: cssVar('--accent'), label: 'Throttle', width: 1.2 }],
    yRange: [0, 100],
    xLabel: 'Time (s)',
    xUnit: ' s',
    yUnit: '%',
    height: 170,
  }));
  state.charts.push(new LineChart($('#ovRoll'), {
    title: 'Roll setpoint vs gyro',
    series: [
      { x: ov.t, y: ov.setpoint[0], color: cssVar('--text-2'), label: 'Setpoint', width: 1 },
      { x: ov.t, y: ov.gyro[0], color: axisColor(0), label: 'Gyro', width: 1 },
    ],
    xLabel: 'Time (s)',
    xUnit: ' s',
    yUnit: ' deg/s',
    height: 220,
  }));
}

// ------------------------------------------------------------------ size per craft

/** craft name -> size id, so each quad keeps its own size class. */
function sizeMemory() {
  const m = store.get('sizeByCraft', {});
  return m && typeof m === 'object' ? m : {};
}

function craftKey() {
  const name = state.summary?.config.craftName?.trim();
  return name ? name.toLowerCase() : null;
}

function setSize(id, fromUser) {
  if (!SIZES[id]) id = SIZE_ALIASES[id] ?? '5';
  state.inputs.size = id;
  $('#sizeSelect').value = id;
  const inline = $('#sizeInline');
  if (inline) inline.value = id;
  store.set('size', id);
  if (fromUser) {
    state.sizeConfirmed = true;
    const key = craftKey();
    if (key) {
      const m = sizeMemory();
      m[key] = id;
      store.set('sizeByCraft', m);
    }
  }
  updateSizeHint();
}

function updateSizeHint() {
  const s = getSize(state.inputs.size);
  const key = craftKey();
  const remembered = key && sizeMemory()[key] === state.inputs.size;
  const checks = s.pid
    ? 'P and D are sanity-checked against reviewed Betaflight presets for this size.'
    : 'No sourced P and D range for this size yet, so only the 10% per round cap and firmware limits apply.';
  $('#sizeHint').textContent = `${checks}${remembered ? ` Saved for ${state.summary.config.craftName}.` : ''}`;
}

/** After a log loads: use the size saved for this craft, or ask. */
function applyCraftSize() {
  const key = craftKey();
  const saved = key ? sizeMemory()[key] : null;
  if (saved && SIZES[saved]) {
    setSize(saved, false);
    state.sizeConfirmed = true;
  } else {
    state.sizeConfirmed = false;
    updateSizeHint();
  }
}

function sizeOptionsHtml() {
  const groups = new Map();
  for (const id of SIZE_ORDER) {
    const s = SIZES[id];
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group).push([id, s]);
  }
  return [...groups].map(([g, items]) => `<optgroup label="${esc(g)}">${items.map(([id, s]) => `<option value="${id}">${esc(s.label)}</option>`).join('')}</optgroup>`).join('');
}

// ------------------------------------------------------------------ inputs

function initInputs() {
  // Style
  const styleRadios = document.querySelectorAll('input[name="style"]');
  for (const r of styleRadios) {
    r.checked = r.value === state.inputs.style;
    r.addEventListener('change', () => {
      state.inputs.style = r.value;
      store.set('style', r.value);
      $('#styleBlurb').textContent = STYLES[r.value].blurb;
      if (state.analysis) {
        runEngine();
        resetTab('step'); // verdicts depend on the style targets
      }
    });
  }
  $('#styleBlurb').textContent = STYLES[state.inputs.style].blurb;

  // Size: grouped dropdown built from the size classes.
  const sizeSel = $('#sizeSelect');
  sizeSel.innerHTML = sizeOptionsHtml();
  state.inputs.size = SIZES[state.inputs.size] ? state.inputs.size : SIZE_ALIASES[state.inputs.size] ?? '5';
  sizeSel.value = state.inputs.size;
  updateSizeHint();
  sizeSel.addEventListener('change', () => {
    setSize(sizeSel.value, true);
    if (state.analysis) {
      runEngine();
      resetTab('step'); // slow-rise verdicts scale with size
    }
  });

  // Motor temp
  const tempField = $('#tempGroup').closest('fieldset');
  tempField.classList.add('needs-answer');
  for (const r of document.querySelectorAll('input[name="temp"]')) {
    r.addEventListener('change', () => {
      state.inputs.motorTemp = r.value;
      tempField.classList.remove('needs-answer');
      $('#tempHint').textContent = {
        cool: 'Good. Filter reductions are allowed if the log is clean too.',
        warm: 'Holdable but hot: no filter reductions and no D increases this round.',
        hot: 'Too hot: no filter reductions and no P or D increases. Fix the heat first.',
      }[r.value];
      if (state.analysis) runEngine();
    });
  }

  // Link
  const linkSel = $('#linkSelect');
  linkSel.value = state.inputs.link;
  if (linkSel.value !== state.inputs.link) linkSel.value = 'auto';
  linkSel.addEventListener('change', () => {
    state.inputs.link = linkSel.value;
    store.set('link', linkSel.value);
    updateLinkHint();
    if (state.analysis) runEngine();
  });
  updateLinkHint();

  // File
  const input = $('#fileInput');
  input.addEventListener('change', () => {
    handleFile(input.files[0]);
    input.value = '';
  });
  const dz = $('#dropzone');
  for (const ev of ['dragenter', 'dragover']) dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.add('drag');
  });
  for (const ev of ['dragleave', 'drop']) dz.addEventListener(ev, () => dz.classList.remove('drag'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    handleFile(e.dataTransfer.files[0]);
  });
  // Dropping anywhere on the page works too.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer?.files?.[0]) handleFile(e.dataTransfer.files[0]);
  });

  $('#logPicker').addEventListener('change', (e) => analyze(Number(e.target.value)));

  // Tabs
  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (b) selectTab(b.dataset.tab);
  });
  $('#tabs').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const buttons = [...$('#tabs').querySelectorAll('button')];
    const i = buttons.findIndex((b) => b.dataset.tab === state.activeTab);
    const next = buttons[(i + (e.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length];
    selectTab(next.dataset.tab);
    next.focus();
  });

  // Dialogs
  for (const b of document.querySelectorAll('[data-open]')) {
    b.addEventListener('click', () => $(`#dlg-${b.dataset.open}`).showModal());
  }
}

initInputs();
const usb = initUsb({ onLog: (file, bytes) => handleFile(file, bytes), toast });
initPwa({ onFile: (file) => handleFile(file) });
const applyUi = initApply({
  getContext: () => ({
    changes: selectedRecs().flatMap((r) => r.changes.map((c) => ({ name: c.name, from: c.from, to: c.to }))),
    config: state.summary?.config,
  }),
  toast,
});

// Exposed for the test page and debugging.
window.__availTune = { state, handleFile, connectPort: (port) => usb.connectPort(port), applyUi, selectedRecs };
