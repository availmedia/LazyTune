import { describe, it, expect } from './runner.js';
import { writeLog } from './bbl-writer.js';
import { simulateFlight } from './sim.js';
import { FakeFlightController } from './fake-fc.js';
import { FakeCli } from './fake-cli.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, timeoutMs = 30000) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    const v = fn();
    if (v) return v;
    await wait(100);
  }
  throw new Error('timed out waiting for the page');
}

async function openApp({ keepStorage = false } = {}) {
  if (!keepStorage) {
    for (const k of Object.keys(localStorage)) if (k.startsWith('availtune.')) localStorage.removeItem(k);
  }
  const frame = document.createElement('iframe');
  frame.style.cssText = 'width:1300px;height:900px;position:absolute;left:-10000px;top:0';
  frame.src = '../index.html';
  document.body.appendChild(frame);
  await new Promise((r) => (frame.onload = r));
  const win = frame.contentWindow;
  const errors = [];
  win.addEventListener('error', (e) => errors.push(e.message));
  win.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  await until(() => win.__availTune);
  return { frame, win, doc: frame.contentDocument, errors };
}

describe('UI smoke test', () => {
  it('loads a log, answers motor temp, builds CLI and renders every tab without errors', async () => {
    const { frame, win, doc, errors } = await openApp();
    const sim = simulateFlight({ seed: 3, seconds: 25, frameAmp: 2, motorAmp: 3, axes: [{ wnHz: 11, zeta: 0.4, delayMs: 3 }, { wnHz: 11, zeta: 0.45, delayMs: 3 }, { wnHz: 8, zeta: 0.8, delayMs: 4 }] });
    const bytes = writeLog(sim.frames, { headers: sim.headers, iInterval: 64 });
    await win.__availTune.handleFile(new win.File([bytes], 'LOG00007.BBL'));
    await until(() => !doc.getElementById('results').hidden);

    // Motor temp unanswered: callout shown
    expect.ok(doc.querySelector('.temp-ask'), 'temperature question shown');
    doc.querySelector('[data-temp="cool"]').click();
    await wait(50);
    expect.ok(!doc.querySelector('.temp-ask'), 'question gone after answering');

    const cli = doc.getElementById('cliText').value;
    expect.ok(/diff all/.test(cli) && /\nsave\n/.test(cli), 'CLI has backup note and save');
    expect.ok(/set simplified_d_gain = 105/.test(cli), 'D slider in CLI');

    // Untick the D recommendation and the CLI updates
    const dCard = [...doc.querySelectorAll('.rec')].find((r) => /More D/.test(r.textContent));
    const cb = dCard.querySelector('.rec-check');
    cb.click();
    await wait(30);
    expect.ok(!/simplified_d_gain/.test(doc.getElementById('cliText').value), 'D removed from CLI');
    cb.click();
    await wait(30);

    // Switch style: racing has a 12% overshoot target, still above, so D stays
    const racing = doc.querySelector('input[name="style"][value="racing"]');
    racing.checked = true;
    racing.dispatchEvent(new win.Event('change'));
    await wait(50);
    expect.ok(/iterm_relax_cutoff = 20/.test(doc.getElementById('cliText').value), 'racing iterm relax in CLI');

    // Hot motors: no D increase anywhere in the CLI
    const hot = doc.querySelector('input[name="temp"][value="hot"]');
    hot.checked = true;
    hot.dispatchEvent(new win.Event('change'));
    await wait(50);
    expect.ok(!/simplified_d_gain = 1[01]/.test(doc.getElementById('cliText').value), 'no D increase with hot motors');

    for (const tab of ['step', 'noise', 'spectrogram', 'fr', 'log', 'tune']) {
      doc.querySelector(`[data-tab="${tab}"]`).click();
      await wait(80);
      expect.ok(!doc.getElementById(`tab-${tab}`).hidden, `${tab} visible`);
    }
    expect.ok(doc.querySelectorAll('#tab-step canvas').length >= 3, 'step charts drawn');
    expect.ok(doc.querySelectorAll('#tab-noise canvas').length >= 4, 'noise charts drawn');
    expect.ok(doc.querySelectorAll('#tab-spectrogram canvas').length === 1, 'heatmap drawn');

    // Header search filters rows
    const search = doc.getElementById('hdrSearch');
    search.value = 'dyn_notch';
    search.dispatchEvent(new win.Event('input'));
    const visible = [...doc.querySelectorAll('#hdrTable tr')].filter((tr) => !tr.hidden).length;
    expect.ok(visible >= 4 && visible < 10, `filtered header rows ${visible}`);

    expect.equal(errors.length, 0, `page errors: ${errors.join(' | ')}`);
    frame.remove();
  });

  it('asks for the size once per craft and remembers it', async () => {
    const sim = simulateFlight({ seed: 5, seconds: 10 });
    const bytes = writeLog(sim.frames, { headers: { ...sim.headers, 'Craft name': 'Meteor65' }, iInterval: 64 });
    let { frame, win, doc } = await openApp();
    await win.__availTune.handleFile(new win.File([bytes], 'a.BBL'));
    await until(() => !doc.getElementById('results').hidden);
    expect.ok(doc.querySelector('.size-ask'), 'size question shown for a new craft');
    expect.ok(doc.querySelectorAll('#sizeSelect optgroup').length >= 3, 'grouped size list');
    doc.getElementById('sizeInline').value = 'whoop65';
    doc.getElementById('sizeConfirm').click();
    await wait(50);
    expect.ok(!doc.querySelector('.size-ask'), 'question gone');
    expect.equal(doc.getElementById('sizeSelect').value, 'whoop65');
    expect.ok(/Saved for Meteor65/.test(doc.getElementById('sizeHint').textContent));
    frame.remove();

    // Same craft again in a fresh page: no question, size restored.
    ({ frame, win, doc } = await openApp({ keepStorage: true }));
    await win.__availTune.handleFile(new win.File([bytes], 'b.BBL'));
    await until(() => !doc.getElementById('results').hidden);
    expect.ok(!doc.querySelector('.size-ask'), 'no question for a known craft');
    expect.equal(doc.getElementById('sizeSelect').value, 'whoop65');
    frame.remove();
  });

  it('downloads a log over USB from a simulated quad and analyses it', async () => {
    const { frame, win, doc, errors } = await openApp();
    const sim = simulateFlight({ seed: 6, seconds: 8 });
    const log = writeLog(sim.frames, { headers: { ...sim.headers, 'Craft name': 'USBQUAD' }, iInterval: 64 });
    const fake = new FakeFlightController({ flash: log, craftName: 'USBQUAD', faults: { crcEvery: 13 } });
    await win.__availTune.connectPort(fake);
    const dlg = doc.getElementById('dlg-usb');
    expect.ok(dlg.open, 'dialog open');
    expect.ok(/USBQUAD/.test(dlg.textContent) && /Betaflight 4\.5\.1/.test(dlg.textContent), 'shows the quad');
    expect.ok(/used/.test(dlg.textContent), 'shows flash usage');
    dlg.querySelector('[data-act="download"]').click();
    await until(() => !doc.getElementById('results').hidden, 30000);
    expect.ok(!dlg.open, 'dialog closed after download');
    expect.ok(/downloaded over USB/.test(doc.getElementById('fileInfo').textContent));
    expect.ok(doc.getElementById('saveBbl'), 'save a copy button');
    expect.equal(doc.querySelector('#summary .stat-value').textContent, 'USBQUAD');
    expect.ok(!fake.isOpen, 'port closed afterwards');
    expect.ok(!fake.erased && fake.received.every((c) => [1, 2, 3, 4, 10, 70, 71].includes(c)), 'read-only traffic');
    expect.equal(errors.length, 0, errors.join(' | '));
    frame.remove();
  });

  it('explains a busy port and an empty flash in the USB dialog', async () => {
    const { frame, win, doc } = await openApp();
    await win.__availTune.connectPort(new FakeFlightController({ openError: new DOMException('Failed to open serial port.', 'NetworkError') }));
    const dlg = doc.getElementById('dlg-usb');
    expect.ok(/Betaflight Configurator/.test(dlg.textContent), 'busy port message');
    expect.ok(dlg.querySelector('[data-act="connect"]'), 'try again button');
    await win.__availTune.connectPort(new FakeFlightController({ flash: new Uint8Array(0) }));
    expect.ok(/flash is empty/.test(dlg.textContent), 'empty flash message');
    expect.ok(!dlg.querySelector('[data-act="download"]'), 'no download button');
    dlg.close();
    await wait(50);
    doc.getElementById('usbBtn').click();
    expect.ok(/Plug the quad/.test(dlg.textContent), 'reopening starts from step one, not a stale connection');
    dlg.close();
    frame.remove();
  });

  it('writes a round to a simulated quad, then undoes it, from the UI', async () => {
    const { frame, win, doc, errors } = await openApp();
    const sim = simulateFlight({ seed: 3, seconds: 25, frameAmp: 2, motorAmp: 3, axes: [{ wnHz: 11, zeta: 0.4, delayMs: 3 }, { wnHz: 11, zeta: 0.45, delayMs: 3 }, { wnHz: 8, zeta: 0.8, delayMs: 4 }] });
    const bytes = writeLog(sim.frames, { headers: { ...sim.headers, 'Craft name': 'Vapor-D6', 'Board information': 'GEPR GEPRCF722' }, iInterval: 64 });
    await win.__availTune.handleFile(new win.File([bytes], 'LOG.BBL'));
    await until(() => !doc.getElementById('results').hidden);
    doc.getElementById('sizeInline').value = '5';
    doc.getElementById('sizeConfirm').click();
    doc.querySelector('[data-temp="cool"]').click();
    await wait(50);

    // A quad that matches its log: every value the round changes starts where the log says.
    const changes = win.__availTune.selectedRecs().flatMap((r) => r.changes);
    expect.ok(changes.length >= 3, `changes selected: ${changes.length}`);
    const cli = new FakeCli({ overrides: { master: { name: 'Vapor-D6' } } });
    for (const c of changes) cli.setValue(c.name, String(c.from), cli.saved);
    cli.boot();
    cli.applySimplified();
    cli.saved = { ...cli.ram, master: new Map(cli.ram.master), profiles: cli.ram.profiles.map((p) => new Map(p)), rates: cli.ram.rates.map((r) => new Map(r)), other: [...cli.ram.other] };
    cli.faults = { dropSaveReply: true }; // like the real F722: the reboot eats the "saving" reply
    const fake = new FakeFlightController({ cli });
    const ui = win.__availTune.applyUi;
    ui.setPortProvider(async () => fake, async () => fake);
    ui.setReopenDelay(60);
    ui.setDownloadBackups(false);

    doc.getElementById('writeQuad').click();
    const dlg = doc.getElementById('dlg-apply');
    expect.ok(dlg.open, 'write dialog open');
    const writeBtn = dlg.querySelector('[data-act="write"]');
    expect.ok(writeBtn.disabled, 'locked until the checks are ticked');
    dlg.querySelectorAll('[data-check]').forEach((cb) => {
      cb.checked = true;
      cb.dispatchEvent(new win.Event('change'));
    });
    expect.ok(!writeBtn.disabled);
    writeBtn.click();
    await until(() => dlg.querySelector('.callout--ok, .callout--error'), 40000);
    expect.ok(dlg.querySelector('.callout--ok'), `write failed: ${dlg.querySelector('.callout--error')?.textContent} ${dlg.querySelector('.detail-list')?.textContent ?? ''}`);
    for (const c of changes) expect.equal(String(cli.get(c.name, cli.saved)).toUpperCase(), String(c.to).toUpperCase(), `${c.name} saved`);
    expect.ok(/Confirmed after the reboot/.test(dlg.textContent), 'verified after reboot');
    expect.ok(!fake.bootloaderTriggered);

    // Writing the same round again (what happened on a real quad) says it is already there
    dlg.close();
    doc.getElementById('writeQuad').click();
    dlg.querySelectorAll('[data-check]').forEach((cb) => {
      cb.checked = true;
      cb.dispatchEvent(new win.Event('change'));
    });
    dlg.querySelector('[data-act="write"]').click();
    await until(() => dlg.querySelector('#applyResult .callout'), 40000);
    expect.ok(/already on the quad/.test(dlg.textContent), `second write: ${dlg.querySelector('#applyResult')?.textContent}`);
    expect.ok(!dlg.querySelector('.callout--error'), 'not shown as an error');
    expect.equal(cli.saves, 1, 'no second save');

    // Undo from the result screen
    dlg.querySelector('[data-act="undo"]').click();
    const rdlg = doc.getElementById('dlg-restore');
    await until(() => rdlg.querySelector('#restoreRun .callout--ok, #restoreRun .callout--error'), 40000);
    expect.ok(rdlg.querySelector('#restoreRun .callout--ok'), `undo failed: ${rdlg.querySelector('#restoreRun')?.textContent}`);
    for (const c of changes) expect.equal(String(cli.get(c.name, cli.saved)).toUpperCase(), String(c.from).toUpperCase(), `${c.name} restored`);
    expect.ok(rdlg.querySelectorAll('.item-list li').length >= 1, 'backups listed');
    rdlg.close();
    expect.equal(errors.length, 0, errors.join(' | '));
    frame.remove();
  });

  it('shows a friendly error for a file that is not a log', async () => {
    const { frame, win, doc, errors } = await openApp();
    await win.__availTune.handleFile(new win.File([new TextEncoder().encode('nope')], 'notes.txt'));
    await until(() => !doc.getElementById('errorBox').hidden);
    expect.ok(/No Betaflight blackbox log/.test(doc.getElementById('errorBox').textContent));
    expect.ok(!doc.getElementById('emptyState').hidden, 'landing page still visible');
    expect.equal(errors.length, 0);
    frame.remove();
  });

  it('escapes text that comes from the log header', async () => {
    const { frame, win, doc } = await openApp();
    const sim = simulateFlight({ seed: 8, seconds: 8 });
    const bytes = writeLog(sim.frames, { headers: { ...sim.headers, 'Craft name': '<img src=x onerror=alert(1)>' }, iInterval: 64 });
    await win.__availTune.handleFile(new win.File([bytes], 'x.BBL'));
    await until(() => !doc.getElementById('results').hidden);
    expect.equal(doc.querySelectorAll('#summary img').length, 0, 'no injected element');
    expect.ok(/<img/.test(doc.getElementById('summary').textContent), 'shown as text');
    frame.remove();
  });
});
