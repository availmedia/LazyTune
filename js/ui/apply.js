// "Write to quad" and "Undo or restore" dialogs.

import { FcConnection, serialSupported } from '../serial/fc.js';
import { APPLY_STEPS, WriteAborted, applyRound, undoRound, fullRestore, checkSaved, findPreRoundBackup } from '../serial/writer.js';
import { saveBackup, listBackups, getBackup, saveRound, listRounds, markRoundUndone, backupFilename } from '../serial/backups.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const STEP_LABELS = Object.fromEntries([...APPLY_STEPS, ['verify', 'Reconnect after the reboot and confirm the saved values']]);

function downloadText(name, text) {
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

/**
 * getContext() -> { changes, recs, config, craft } for the current Tune tab selection.
 * Returns hooks for tests: { setPortProvider(fn), setReopenDelay(ms) }.
 */
export function initApply({ getContext, toast }) {
  const dlg = document.getElementById('dlg-apply');
  const body = document.getElementById('applyBody');
  const rdlg = document.getElementById('dlg-restore');
  const rbody = document.getElementById('restoreBody');
  let busy = false;
  // While writing, the dialogs cannot be closed (Escape or the X), so a write is never orphaned.
  const setBusy = (on) => {
    busy = on;
    for (const d of [dlg, rdlg]) d.querySelector(".dialog-close").disabled = on;
  };
  let reopenDelayMs = 3500;
  let downloadBackups = true;

  // Where ports come from. The browser picker by default; tests swap in a simulated quad.
  let portProvider = async () => navigator.serial.requestPort();
  let reopenProvider = async (oldPort) => {
    // After a reboot the board re-enumerates; find it again among the ports already allowed.
    const info = oldPort.getInfo?.() ?? {};
    for (let i = 0; i < 10; i++) {
      const ports = await navigator.serial.getPorts();
      const match = ports.find((p) => {
        const pi = p.getInfo?.() ?? {};
        return pi.usbVendorId === info.usbVendorId && pi.usbProductId === info.usbProductId;
      });
      if (match) return match;
      await wait(500);
    }
    throw new Error('The quad did not come back after rebooting.');
  };

  async function openConnection(port) {
    const fc = new FcConnection(port);
    await fc.open();
    return fc;
  }

  const stepList = (ids) => `<ol class="steps">${ids.map((id) => `<li data-step="${id}"><i></i><span>${esc(STEP_LABELS[id] ?? id)}</span></li>`).join('')}</ol>`;

  const setStep = (root, id, status) => {
    const li = root.querySelector(`[data-step="${id}"]`);
    if (li) li.className = status;
  };

  const storeBackup = (craft, reason) => (text, id) => {
    const entry = saveBackup({ craft: craft || id.craft, board: `${id.manufacturer} ${id.board}`.trim(), firmware: id.version, text, reason });
    if (downloadBackups) downloadText(backupFilename(craft || id.craft, reason), text);
    return entry;
  };

  const failureHtml = (err, cliEntered) => `
    <div class="callout callout--error"><b>${esc(err.message)}</b><br>${err.saved || err.step === 'save' ? '' : cliEntered ? 'Nothing was saved. The quad rebooted with its old settings.' : 'Nothing on the quad was changed.'}</div>
    ${err.details?.length ? `<ul class="detail-list">${err.details.slice(0, 20).map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}`;

  // ---------------------------------------------------------------- apply

  function showReview() {
    const ctx = getContext();
    const { changes, config } = ctx;
    if (!changes.length) {
      body.innerHTML = '<div class="callout callout--info">Nothing is ticked yet. Pick the changes you want in the Tune tab first.</div>';
      return;
    }
    body.innerHTML = `
      <p class="hint" style="margin-top:0">For <b>${esc(config.craftName || 'this quad')}</b> (${esc(config.firmware.text)}). Only these settings are written; rates, modes, failsafe and receiver settings are never touched.</p>
      <table class="changes">${changes.map((c) => `<tr><td><code>${esc(c.name)}</code></td><td class="from">${esc(c.from)}</td><td class="arrow">&rarr;</td><td class="to">${esc(c.to)}</td></tr>`).join('')}</table>
      <div class="callout callout--info" style="margin-top:14px">
        What happens: a full backup (<code>diff all</code>) is saved to this browser and downloaded as a file, the quad is checked against the log, the values are written and read back, and a second backup is compared with the first to prove nothing else changed. Only then is it saved. If any check fails, the app leaves without saving and the quad reboots unchanged.
      </div>
      <div class="checks">
        <label><input type="checkbox" data-check> Props are off</label>
        <label><input type="checkbox" data-check> Betaflight Configurator is disconnected or closed</label>
      </div>
      <div class="btn-row usb-actions"><button class="btn btn--primary" data-act="write" disabled type="button">Back up and write to quad</button></div>`;
    const btn = body.querySelector('[data-act="write"]');
    body.querySelectorAll('[data-check]').forEach((cb) => cb.addEventListener('change', () => {
      btn.disabled = ![...body.querySelectorAll('[data-check]')].every((c) => c.checked);
    }));
    btn.addEventListener('click', () => runApply(ctx));
  }

  async function runApply(ctx) {
    if (busy) return;
    setBusy(true);
    const { changes, config } = ctx;
    const ids = [...APPLY_STEPS.map(([id]) => id), 'verify'];
    body.innerHTML = `${stepList(ids)}<div id="applyResult"></div>`;
    const result = body.querySelector('#applyResult');
    let port;
    let fc;
    let cliEntered = false;
    try {
      port = await portProvider();
      fc = await openConnection(port);
      const res = await applyRound(fc, {
        changes,
        expected: { craftName: config.craftName, firmwareText: config.firmware.text, board: config.board },
        dScheme: config.dScheme,
        onStep: (id, status) => {
          if (id === 'cli' && status === 'done') cliEntered = true;
          setStep(body, id, status);
        },
        onBackup: storeBackup(config.craftName, 'before_tune'),
      });
      await fc.close();
      // Confirm after the reboot. This is the real proof: on real boards the reboot often cuts
      // USB before the "saving" reply gets out, so the reply alone is not trusted either way.
      setStep(body, 'verify', 'running');
      let check = null;
      try {
        await wait(reopenDelayMs);
        check = await checkSaved(async () => openConnection(await reopenProvider(port)), changes);
        setStep(body, 'verify', check.state === 'saved' ? 'done' : 'failed');
      } catch {
        setStep(body, 'verify', 'skipped');
      }
      if (check?.state === 'not-saved') {
        setStep(body, 'save', 'failed');
        result.innerHTML = `
          <div class="callout callout--error"><b>The quad rebooted with its old settings, so this round did not save.</b><br>Nothing on the quad changed. Try the write again.</div>
          <div class="btn-row usb-actions"><button class="btn" data-act="close" type="button">Close</button></div>`;
        return;
      }
      // Saved, partly saved, or not checkable: record it so "Undo this round" is always there.
      const round = saveRound({ craft: config.craftName, board: res.backupIdentity.board, firmware: res.backupIdentity.version, changes, backupText: res.backupText, activeProfile: res.activeProfile });
      const list = (items) => `<ul class="detail-list">${items.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>`;
      const expectList = list(changes.map((c) => `${c.name} = ${c.to}`));
      let status;
      if (check?.state === 'saved') status = '<div class="callout callout--ok"><b>Round written and saved.</b> Confirmed after the reboot.</div>';
      else if (check) status = `<div class="callout callout--warn"><b>Saved, but after the reboot some values look different:</b>${list(check.problems)}Use "Undo this round" or check in Betaflight Configurator.</div>`;
      else if (res.saveStatus === 'confirmed') status = `<div class="callout callout--ok"><b>Round written and saved.</b> The quad did not reconnect after rebooting, so open Betaflight Configurator once to confirm these values:${expectList}</div>`;
      else status = `<div class="callout callout--warn"><b>Save sent. The quad rebooted before it could confirm, and it did not reconnect.</b> That almost always means it saved. Open Betaflight Configurator to check these values:${expectList}If they are there, you are good. If not, nothing changed and you can write again.</div>`;
      result.innerHTML = `
        ${status}
        <ol class="checklist" style="margin-top:12px">
          <li>Unplug, put the props on, fly one pack the same way as the log.</li>
          <li>Land and feel every motor right away. Too hot to hold means undo this round.</li>
          <li>Download the new log and tune the next round from it.</li>
        </ol>
        <div class="btn-row usb-actions"><button class="btn" data-act="undo" data-round="${round.id}" type="button">Undo this round</button><button class="btn btn--primary" data-act="close" type="button">Done</button></div>`;
      toast?.('Round written. Feel the motors after the next flight.');
    } catch (err) {
      for (const id of ids) {
        const li = body.querySelector(`[data-step="${id}"]`);
        if (li && li.className === 'running') li.className = 'failed';
      }
      const e = err instanceof WriteAborted ? err : new WriteAborted(err.message || String(err), {});
      if (e.code === 'already-applied') {
        // An earlier write saved without being recorded. Link it to the backup from before it,
        // so "Undo this round" works. Undo still checks against that backup exactly before saving.
        for (const id of ids) setStep(body, id, ['identify', 'cli', 'backup', 'precheck'].includes(id) ? 'done' : 'skipped');
        const known = listRounds(config.craftName).find((r) => !r.undone && r.changes.length === changes.length && r.changes.every((c, i) => c.name === changes[i].name && String(c.to) === String(changes[i].to)));
        const pre = known ? null : findPreRoundBackup(listBackups(config.craftName), { board: e.backupIdentity?.board, changes, activeProfile: e.activeProfile });
        const round = known ?? (pre && saveRound({ craft: config.craftName, board: e.backupIdentity.board, firmware: e.backupIdentity.version, changes, backupText: pre.text, activeProfile: e.activeProfile, recovered: true }));
        result.innerHTML = `
          <div class="callout callout--ok"><b>This round is already on the quad.</b> An earlier write saved it, so nothing new was written and nothing changed.${round ? '' : ' To go back to before it, use "Undo or restore" and restore the backup from before that write.'}</div>
          <ol class="checklist" style="margin-top:12px">
            <li>Unplug, put the props on, fly one pack the same way as the log.</li>
            <li>Land and feel every motor right away. Too hot to hold means undo this round.</li>
            <li>Download the new log and tune the next round from it.</li>
          </ol>
          <div class="btn-row usb-actions">${round ? `<button class="btn" data-act="undo" data-round="${round.id}" type="button">Undo this round</button>` : ''}<button class="btn btn--primary" data-act="close" type="button">Done</button></div>`;
      } else {
        result.innerHTML = `${failureHtml(e, cliEntered)}<div class="btn-row usb-actions"><button class="btn" data-act="close" type="button">Close</button></div>`;
      }
      try {
        await fc?.close();
      } catch {
        /* already closed */
      }
    } finally {
      setBusy(false);
    }
  }

  // ---------------------------------------------------------------- undo / restore

  function showRestore(craft) {
    const rounds = listRounds(craft).filter((r) => !r.undone);
    const backups = listBackups(craft);
    rbody.innerHTML = `
      ${!serialSupported() ? '<div class="callout callout--warn">Writing to the quad needs Chrome or Edge on a computer. You can still download backups here and paste them into the Betaflight CLI yourself.</div>' : ''}
      <h3 class="dlg-sub">Rounds written by this app${craft ? ` for ${esc(craft)}` : ''}</h3>
      ${rounds.length ? `<ul class="item-list">${rounds.slice(0, 8).map((r, i) => `<li><div><b>${esc(new Date(r.date).toLocaleString())}</b> <span class="hint">${esc(r.craft)} | ${r.changes.length} setting${r.changes.length === 1 ? '' : 's'}</span><div class="hint">${esc(r.changes.map((c) => `${c.name} ${c.from} to ${c.to}`).join(', '))}</div></div>${i === 0 && serialSupported() ? `<button class="btn btn--sm" data-act="undo" data-round="${r.id}" type="button">Undo this round</button>` : ''}</li>`).join('')}</ul><p class="hint">Only the newest round can be undone automatically. For older ones, use a full restore from the backup taken before it.</p>` : '<p class="hint">No rounds written yet.</p>'}
      <h3 class="dlg-sub">Backups</h3>
      ${backups.length ? `<ul class="item-list">${backups.slice(0, 12).map((b) => `<li><div><b>${esc(new Date(b.date).toLocaleString())}</b> <span class="hint">${esc(b.craft || 'unnamed')} | ${esc(b.board)} | Betaflight ${esc(b.firmware)} | ${esc(b.reason.replace(/_/g, ' '))}</span></div><div class="btn-row"><button class="btn btn--sm" data-act="dl" data-backup="${b.id}" type="button">Download</button>${serialSupported() ? `<button class="btn btn--sm" data-act="full" data-backup="${b.id}" type="button">Restore everything</button>` : ''}</div></li>`).join('')}</ul>` : '<p class="hint">No backups stored in this browser yet. One is made automatically before every write.</p>'}
      <div id="restoreRun"></div>`;
  }

  async function runUndo(roundId, root) {
    if (busy) return;
    const round = listRounds().find((r) => r.id === roundId);
    if (!round) return;
    setBusy(true);
    const ids = ['cli', 'backup', 'precheck', 'write', 'scope', 'save'];
    root.innerHTML = `<div class="callout callout--info">Plug the quad in (props off) and pick it in the list. The round is undone, checked against the backup from before it, and only then saved.</div>${stepList(ids)}<div class="run-result"></div>`;
    let fc;
    let cliEntered = false;
    try {
      fc = await openConnection(await portProvider());
      await undoRound(fc, {
        round,
        onStep: (id, status) => {
          if (id === 'cli' && status === 'done') cliEntered = true;
          setStep(root, id, status);
        },
        onBackup: storeBackup(round.craft, 'before_undo'),
      });
      markRoundUndone(round.id);
      root.querySelector('.run-result').innerHTML = '<div class="callout callout--ok"><b>Round undone.</b> The quad is back to exactly the settings it had before that round.</div>';
      toast?.('Round undone');
    } catch (err) {
      const e = err instanceof WriteAborted ? err : new WriteAborted(err.message || String(err), {});
      root.querySelector('.run-result').innerHTML = failureHtml(e, cliEntered);
    } finally {
      try {
        await fc?.close();
      } catch {
        /* closed */
      }
      setBusy(false);
    }
  }

  async function runFull(backupId, root) {
    if (busy) return;
    const b = getBackup(backupId);
    if (!b) return;
    if (!window.confirm(`Restore every setting from the backup taken ${new Date(b.date).toLocaleString()}? The app resets the quad to defaults in memory, replays the backup, checks it matches exactly, and only then saves.`)) return;
    setBusy(true);
    const ids = ['cli', 'backup', 'write', 'scope', 'save'];
    root.innerHTML = `${stepList(ids)}<div class="progress" style="margin-top:8px"><div class="progress-bar" id="restoreProgress"></div></div><div class="run-result"></div>`;
    let fc;
    let cliEntered = false;
    try {
      fc = await openConnection(await portProvider());
      await fullRestore(fc, {
        backupText: b.text,
        onStep: (id, status) => {
          if (id === 'cli' && status === 'done') cliEntered = true;
          setStep(root, id, status);
        },
        onBackup: storeBackup(b.craft, 'before_restore'),
        onProgress: (i, n) => {
          const bar = root.querySelector('#restoreProgress');
          if (bar) bar.style.width = `${((i / n) * 100).toFixed(1)}%`;
        },
      });
      root.querySelector('.run-result').innerHTML = '<div class="callout callout--ok"><b>Restored.</b> Every setting matches the backup.</div>';
      toast?.('Backup restored');
    } catch (err) {
      const e = err instanceof WriteAborted ? err : new WriteAborted(err.message || String(err), {});
      root.querySelector('.run-result').innerHTML = failureHtml(e, cliEntered);
    } finally {
      try {
        await fc?.close();
      } catch {
        /* closed */
      }
      setBusy(false);
    }
  }

  // ---------------------------------------------------------------- events

  body.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    if (t.dataset.act === 'close') dlg.close();
    if (t.dataset.act === 'undo') {
      dlg.close();
      showRestore(getContext().config?.craftName);
      rdlg.showModal();
      runUndo(t.dataset.round, rbody.querySelector('#restoreRun'));
    }
  });

  rbody.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    if (t.dataset.act === 'dl') {
      const b = getBackup(t.dataset.backup);
      if (b) downloadText(backupFilename(b.craft, b.reason || 'backup'), b.text);
    }
    if (t.dataset.act === 'undo') runUndo(t.dataset.round, rbody.querySelector('#restoreRun'));
    if (t.dataset.act === 'full') runFull(t.dataset.backup, rbody.querySelector('#restoreRun'));
  });

  dlg.addEventListener('cancel', (e) => {
    if (busy) e.preventDefault(); // do not close mid-write
  });
  rdlg.addEventListener('cancel', (e) => {
    if (busy) e.preventDefault();
  });

  document.getElementById('restoreBtn').addEventListener('click', () => {
    showRestore(getContext().config?.craftName);
    rdlg.showModal();
  });

  return {
    open() {
      showReview();
      dlg.showModal();
    },
    setPortProvider(fn, reopenFn) {
      portProvider = fn;
      if (reopenFn) reopenProvider = reopenFn;
    },
    setReopenDelay(ms) {
      reopenDelayMs = ms;
    },
    setDownloadBackups(on) {
      downloadBackups = on;
    },
  };
}
