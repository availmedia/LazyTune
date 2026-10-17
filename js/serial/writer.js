// Writing a tuning round to the quad, undoing it, and full restore from a backup.
//
// Every write follows the rulebook's safety rules (section 9):
//   1. full "diff all" backup before anything changes
//   2. the quad must still hold the values the log was recorded with
//   3. P and D may not move more than 10% (checked again on the quad's real numbers)
//   4. after writing, every value is read back, and a second "diff all" must show that nothing
//      else changed (rates, modes, failsafe, receiver, other profiles). Otherwise the app leaves
//      the CLI with "exit", which reboots and throws every unsaved change away.
//   5. only then "save".

import { CliSession, CliError, compareDiffs, parseDiff } from './cli.js';
import { ROUND_CAP_PCT } from '../engine/validator.js';

const AXES = ['roll', 'pitch', 'yaw'];
const PID_NAMES = (dKey) => AXES.flatMap((a) => [`p_${a}`, `i_${a}`, `d_${a}`, `f_${a}`, ...(dKey ? [`${dKey}_${a}`] : [])]);
const PID_SLIDERS = new Set([
  'simplified_master_multiplier', 'simplified_pi_gain', 'simplified_i_gain', 'simplified_d_gain',
  'simplified_feedforward_gain', 'simplified_pitch_d_gain', 'simplified_pitch_pi_gain', 'simplified_dmax_gain', 'simplified_d_max_gain',
]);
const GYRO_FILTER_DERIVED = ['gyro_lpf1_static_hz', 'gyro_lpf1_dyn_min_hz', 'gyro_lpf1_dyn_max_hz', 'gyro_lpf2_static_hz'];
const DTERM_FILTER_DERIVED = ['dterm_lpf1_static_hz', 'dterm_lpf1_dyn_min_hz', 'dterm_lpf1_dyn_max_hz', 'dterm_lpf2_static_hz'];
const CAP_TOLERANCE_PCT = 0.6;

export const APPLY_STEPS = [
  ['identify', 'Check this is the quad the log came from'],
  ['cli', 'Open the Betaflight CLI'],
  ['backup', 'Back up every setting (diff all)'],
  ['precheck', 'Check the quad still has the settings from the log'],
  ['write', 'Write the new settings'],
  ['readback', 'Read every value back'],
  ['scope', 'Check nothing else changed (rates, modes, failsafe, receiver)'],
  ['save', 'Save and reboot'],
];

export class WriteAborted extends Error {
  constructor(message, { step, saved = false, details = [], code = '' } = {}) {
    super(message);
    this.step = step;
    this.saved = saved;
    this.details = details;
    this.code = code;
  }
}

const norm = (v) => String(v).trim().toUpperCase();

/** Pulls board and firmware identity out of a diff-all backup. */
export function backupIdentity(text) {
  const board = /^board_name (\S+)/m.exec(text)?.[1] ?? '';
  const manufacturer = /^manufacturer_id (\S+)/m.exec(text)?.[1] ?? '';
  const versionLine = /^# (Betaflight .*)$/m.exec(text)?.[1] ?? '';
  const version = /(\d+\.\d+\.\d+)/.exec(versionLine)?.[1] ?? '';
  const craft = /^set name = (.*)$/m.exec(text)?.[1]?.trim() ?? /^# name: (.*)$/m.exec(text)?.[1]?.trim() ?? '';
  return { board, manufacturer, version, craft: craft === '-' ? '' : craft };
}

/** Which settings a set of changes is allowed to touch, including what the sliders recompute. */
export function allowedChangeNames(changes, dKey) {
  const names = new Set(changes.map((c) => c.name));
  if (changes.some((c) => PID_SLIDERS.has(c.name))) for (const n of PID_NAMES(dKey)) names.add(n);
  if (changes.some((c) => c.name === 'simplified_gyro_filter_multiplier')) for (const n of GYRO_FILTER_DERIVED) names.add(n);
  if (changes.some((c) => c.name === 'simplified_dterm_filter_multiplier')) for (const n of DTERM_FILTER_DERIVED) names.add(n);
  return names;
}

/** Changes in a diff comparison that are outside what this round may touch. */
export function unexpectedChanges(cmp, allowedNames, activeProfile) {
  const bad = [];
  for (const c of cmp.changes) {
    const sectionOk = c.section === 'master' || c.section === `profile ${activeProfile}`;
    if (!sectionOk || !allowedNames.has(c.name)) bad.push(`${c.section}: ${c.name} ${c.before} -> ${c.after}`);
  }
  for (const o of cmp.otherChanges) bad.push(`${o.change}: ${o.line.replace('|', ': ')}`);
  return bad;
}

/**
 * For a round that is already on the quad (an earlier write saved but was not recorded):
 * finds the newest stored backup that still shows the quad as it was before that round.
 * It must be the same board, must not hold any of the new values, and must show at least one
 * of the old values. Undo still checks the result against this backup exactly before saving.
 */
export function findPreRoundBackup(backups, { board, changes, activeProfile }) {
  const sections = ['master', `profile ${activeProfile}`];
  for (const b of backups) {
    if (b.reason !== 'before_tune') continue;
    const id = backupIdentity(b.text);
    if (board && id.board && id.board !== board) continue;
    const sets = parseDiff(b.text).sets;
    let oldSeen = 0;
    let newSeen = false;
    for (const c of changes) {
      if (norm(c.from) === norm(c.to)) continue;
      for (const s of sections) {
        const v = sets.get(`${s}|${c.name}`);
        if (v === undefined) continue;
        if (norm(v) === norm(c.from)) oldSeen++;
        else newSeen = true;
      }
    }
    if (oldSeen && !newSeen) return b;
  }
  return null;
}

function pctChange(a, b) {
  const x = Number(a);
  const y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
  if (x === 0) return y === 0 ? 0 : 100;
  return Math.abs((y - x) / x) * 100;
}

async function readPids(cli, dKey) {
  const out = {};
  for (const n of PID_NAMES(dKey)) {
    try {
      out[n] = await cli.get(n);
    } catch {
      /* not present on this firmware */
    }
  }
  return out;
}

/**
 * Applies a round. Returns { backupText, backupIdentity, before, after, verifiedPids }.
 * expected: { craftName, firmwareText, board } from the log header.
 * dScheme: 'd_min' | 'd_max' | 'none' (which dynamic-D setting this firmware has).
 */
export async function applyRound(fc, { changes, expected, dScheme = 'none', onStep = () => {}, onBackup = () => {} }) {
  if (!changes.length) throw new WriteAborted('Nothing selected to write.', { step: 'identify' });
  const dKey = dScheme === 'd_min' ? 'd_min' : dScheme === 'd_max' ? 'd_max' : null;
  const cli = new CliSession(fc, { mode: 'tune' });
  let step = 'identify';
  const fail = async (message, details = []) => {
    await cli.exitWithoutSaving();
    throw new WriteAborted(message, { step, details });
  };
  try {
    // 1. Same quad, same firmware
    onStep(step, 'running');
    const info = await fc.identify();
    if (expected.firmwareText && !expected.firmwareText.includes(info.version)) {
      throw new WriteAborted(`This quad runs Betaflight ${info.version}, but the log was recorded on ${expected.firmwareText}. Fly a new log on this firmware first.`, { step });
    }
    if (expected.craftName && info.craftName && norm(expected.craftName) !== norm(info.craftName)) {
      throw new WriteAborted(`This quad is named "${info.craftName}" but the log came from "${expected.craftName}". Plug in the right quad, or fly a new log with this one.`, { step });
    }
    onStep(step, 'done');

    // 2. CLI
    step = 'cli';
    onStep(step, 'running');
    await cli.enter();
    onStep(step, 'done');

    // 3. Backup
    step = 'backup';
    onStep(step, 'running');
    const backupText = await cli.diffAll();
    const id = backupIdentity(backupText);
    await onBackup(backupText, id);
    if (expected.board && id.board && !norm(expected.board).includes(norm(id.board))) {
      await fail(`The connected board is ${id.manufacturer} ${id.board}, but the log came from ${expected.board}.`);
    }
    const before = parseDiff(backupText);
    const activeProfile = await cli.activeProfile();
    onStep(step, 'done');

    // 4. Pre-check: the quad must still hold the values the log was recorded with
    step = 'precheck';
    onStep(step, 'running');
    const mismatches = [];
    let alreadyThere = 0;
    for (const c of changes) {
      const now = await cli.get(c.name);
      if (norm(now) === norm(c.to)) alreadyThere++;
      if (norm(now) !== norm(c.from)) mismatches.push(`${c.name} is ${now} on the quad but ${c.from} in the log`);
    }
    if (mismatches.length && alreadyThere === changes.length) {
      await cli.exitWithoutSaving();
      const err = new WriteAborted('This round is already on the quad. An earlier write saved it, so there is nothing new to write. Fly a pack and tune the next round from a new log.', { step, code: 'already-applied' });
      Object.assign(err, { backupIdentity: id, activeProfile });
      throw err;
    }
    if (mismatches.length) {
      await fail('The quad\'s settings changed since this log was recorded, so these recommendations no longer fit. Fly a new log and tune from that.', mismatches);
    }
    const pidsBefore = await readPids(cli, dKey);
    onStep(step, 'done');

    // 5. Write
    step = 'write';
    onStep(step, 'running');
    const plain = changes.filter((c) => !c.name.startsWith('simplified_'));
    const sliders = changes.filter((c) => c.name.startsWith('simplified_'));
    for (const c of [...plain, ...sliders]) await cli.set(c.name, c.to);
    if (sliders.length) {
      const out = await cli.run('simplified_tuning apply');
      if (!/Applied simplified tuning/i.test(out)) await fail(`Betaflight did not confirm "simplified_tuning apply": ${out}`);
    }
    onStep(step, 'done');

    // 6. Read back
    step = 'readback';
    onStep(step, 'running');
    const wrong = [];
    for (const c of changes) {
      const now = await cli.get(c.name);
      if (norm(now) !== norm(c.to)) wrong.push(`${c.name} reads ${now}, expected ${c.to}`);
    }
    if (wrong.length) await fail('Some values did not stick. Nothing was saved.', wrong);
    const pidsAfter = await readPids(cli, dKey);
    // The 10% rule, checked on the quad's own numbers this time.
    const capHits = [];
    for (const a of AXES) {
      for (const key of [`p_${a}`, `d_${a}`, ...(dKey ? [`${dKey}_${a}`] : [])]) {
        if (pidsBefore[key] === undefined || pidsAfter[key] === undefined) continue;
        const p = pctChange(pidsBefore[key], pidsAfter[key]);
        if (p > ROUND_CAP_PCT + CAP_TOLERANCE_PCT && Number(pidsBefore[key]) >= 10) capHits.push(`${key} ${pidsBefore[key]} -> ${pidsAfter[key]} (${p.toFixed(1)}%)`);
      }
    }
    if (capHits.length) await fail(`That would move P or D more than ${ROUND_CAP_PCT}% in one round. Nothing was saved.`, capHits);
    onStep(step, 'done');

    // 7. Scope: nothing else may have changed
    step = 'scope';
    onStep(step, 'running');
    const afterText = await cli.diffAll();
    const cmp = compareDiffs(before, parseDiff(afterText));
    const bad = unexpectedChanges(cmp, allowedChangeNames(changes, dKey), activeProfile);
    if (bad.length) await fail('Something outside this tuning round would have changed, so nothing was saved.', bad);
    onStep(step, 'done');

    // 8. Save
    step = 'save';
    onStep(step, 'running');
    const saveStatus = await cli.save();
    onStep(step, 'done');
    return { backupText, backupIdentity: id, activeProfile, pidsBefore, pidsAfter, diffChanges: cmp.changes, saveStatus, transcript: cli.log };
  } catch (err) {
    if (err instanceof WriteAborted) throw err;
    await cli.exitWithoutSaving();
    throw new WriteAborted(err instanceof CliError ? err.message : `Stopped: ${err.message || err}`, { step, details: err.output ? [err.output] : [] });
  }
}

/**
 * After "save" the board reboots. Reconnects with openFc() and confirms the saved values.
 * Leaves with "exit" (another reboot, nothing changed). Returns a list of problems (empty = good).
 */
export async function verifyAfterReboot(openFc, changes) {
  return (await checkSaved(openFc, changes)).problems;
}

/**
 * Like verifyAfterReboot, but also says what the quad holds now:
 * 'saved' (every new value), 'not-saved' (every old value) or 'mixed'.
 */
export async function checkSaved(openFc, changes) {
  const fc = await openFc();
  const cli = new CliSession(fc, { mode: 'tune' });
  try {
    await cli.enter();
    const problems = [];
    let old = 0;
    for (const c of changes) {
      const now = await cli.get(c.name);
      if (norm(now) !== norm(c.to)) problems.push(`${c.name} is ${now} after reboot, expected ${c.to}`);
      if (norm(now) === norm(c.from) && norm(c.from) !== norm(c.to)) old++;
    }
    const state = !problems.length ? 'saved' : old === changes.length ? 'not-saved' : 'mixed';
    return { state, problems };
  } finally {
    await cli.exitWithoutSaving();
    await fc.close();
  }
}

/**
 * Undoes a round written by applyRound: puts every changed value back, then checks the result
 * is identical to the backup taken just before that round.
 */
export async function undoRound(fc, { round, onStep = () => {}, onBackup = () => {} }) {
  const reverse = round.changes.map((c) => ({ ...c, from: c.to, to: c.from }));
  const cli = new CliSession(fc, { mode: 'tune' });
  let step = 'cli';
  const fail = async (message, details = []) => {
    await cli.exitWithoutSaving();
    throw new WriteAborted(message, { step, details });
  };
  try {
    onStep(step, 'running');
    await cli.enter();
    onStep(step, 'done');
    step = 'backup';
    onStep(step, 'running');
    const nowText = await cli.diffAll();
    await onBackup(nowText, backupIdentity(nowText));
    const original = backupIdentity(round.backupText);
    const current = backupIdentity(nowText);
    if (original.board && current.board && original.board !== current.board) await fail(`This is a different board (${current.board}) from the one this round was written to (${original.board}).`);
    onStep(step, 'done');

    step = 'precheck';
    onStep(step, 'running');
    const mismatches = [];
    for (const c of reverse) {
      const now = await cli.get(c.name);
      if (norm(now) !== norm(c.from)) mismatches.push(`${c.name} is ${now}, expected ${c.from} from the round`);
    }
    if (mismatches.length) await fail('The quad was changed after this round, so an automatic undo is not safe. Use the full restore instead.', mismatches);
    onStep(step, 'done');

    step = 'write';
    onStep(step, 'running');
    const plain = reverse.filter((c) => !c.name.startsWith('simplified_'));
    const sliders = reverse.filter((c) => c.name.startsWith('simplified_'));
    for (const c of [...plain, ...sliders]) await cli.set(c.name, c.to);
    if (sliders.length) await cli.run('simplified_tuning apply');
    onStep(step, 'done');

    step = 'scope';
    onStep(step, 'running');
    const cmp = compareDiffs(parseDiff(round.backupText), parseDiff(await cli.diffAll()));
    const left = [...cmp.changes.map((c) => `${c.section}: ${c.name} ${c.after}, backup had ${c.before}`), ...cmp.otherChanges.map((o) => `${o.change}: ${o.line}`)];
    if (left.length) await fail('After undoing, the settings still do not match the backup, so nothing was saved. Use the full restore instead.', left);
    onStep(step, 'done');

    step = 'save';
    onStep(step, 'running');
    await cli.save();
    onStep(step, 'done');
    return { transcript: cli.log };
  } catch (err) {
    if (err instanceof WriteAborted) throw err;
    await cli.exitWithoutSaving();
    throw new WriteAborted(err.message || String(err), { step });
  }
}

/**
 * Full restore: "defaults nosave", replay the backup, check the result matches the backup
 * exactly, and only then save. Any mismatch leaves without saving.
 */
export async function fullRestore(fc, { backupText, onStep = () => {}, onBackup = () => {}, onProgress = () => {} }) {
  const cli = new CliSession(fc, { mode: 'restore' });
  let step = 'cli';
  const fail = async (message, details = []) => {
    await cli.exitWithoutSaving();
    throw new WriteAborted(message, { step, details });
  };
  try {
    onStep(step, 'running');
    await cli.enter();
    onStep(step, 'done');
    step = 'backup';
    onStep(step, 'running');
    const nowText = await cli.diffAll();
    await onBackup(nowText, backupIdentity(nowText));
    const target = backupIdentity(backupText);
    const current = backupIdentity(nowText);
    if (target.board && current.board && target.board !== current.board) await fail(`This backup is from a ${target.board} board, but a ${current.board} is connected.`);
    if (target.version && current.version && target.version !== current.version) await fail(`This backup is from Betaflight ${target.version}, but the quad runs ${current.version}. Restore it with the same firmware version.`);
    onStep(step, 'done');

    step = 'write';
    onStep(step, 'running');
    const lines = backupText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !/^(batch|save|diff|defaults)\b/.test(l));
    await cli.run('defaults nosave', { timeoutMs: 10000 });
    for (let i = 0; i < lines.length; i++) {
      await cli.run(lines[i]);
      onProgress(i + 1, lines.length);
    }
    onStep(step, 'done');

    step = 'scope';
    onStep(step, 'running');
    const cmp = compareDiffs(parseDiff(backupText), parseDiff(await cli.diffAll()));
    const left = [...cmp.changes.map((c) => `${c.section}: ${c.name} is ${c.after}, backup has ${c.before}`), ...cmp.otherChanges.map((o) => `${o.change}: ${o.line}`)];
    if (left.length) await fail('The restored settings do not match the backup exactly, so nothing was saved.', left);
    onStep(step, 'done');

    step = 'save';
    onStep(step, 'running');
    await cli.save();
    onStep(step, 'done');
    return { transcript: cli.log };
  } catch (err) {
    if (err instanceof WriteAborted) throw err;
    await cli.exitWithoutSaving();
    throw new WriteAborted(err.message || String(err), { step });
  }
}
