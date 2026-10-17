import { describe, it, expect } from './runner.js';
import { FakeFlightController } from './fake-fc.js';
import { FakeCli } from './fake-cli.js';
import { FcConnection } from '../js/serial/fc.js';
import { isAllowedCliLine, parseDiff, compareDiffs, parseGet } from '../js/serial/cli.js';
import { applyRound, undoRound, fullRestore, verifyAfterReboot, checkSaved, findPreRoundBackup, WriteAborted, backupIdentity } from '../js/serial/writer.js';

// A quad shaped like the real GEPRC log: sliders on, 4.5.1, craft Vapor-D6.
const QUAD = {
  master: { name: 'Vapor-D6', simplified_gyro_filter_multiplier: '105' },
  profile: {
    simplified_master_multiplier: '110', simplified_i_gain: '80', simplified_d_gain: '130', simplified_pi_gain: '110',
    simplified_dmax_gain: '20', simplified_feedforward_gain: '80', simplified_pitch_d_gain: '125', simplified_pitch_pi_gain: '120',
    simplified_dterm_filter_multiplier: '90', iterm_relax_cutoff: '15', feedforward_jitter_factor: '8', anti_gravity_gain: '100',
  },
  rate: { roll_rc_rate: '7', roll_srate: '67' },
};

const EXPECTED = { craftName: 'Vapor-D6', firmwareText: 'Betaflight 4.5.1', board: 'GEPR GEPRCF722' };
const ROUND = [
  { name: 'iterm_relax_cutoff', from: 15, to: 10 },
  { name: 'feedforward_averaging', from: 'OFF', to: '2_POINT' },
  { name: 'simplified_d_gain', from: 130, to: 135 },
  { name: 'simplified_pitch_d_gain', from: 125, to: 130 },
];

function makeQuad({ faults = {}, overrides = QUAD } = {}) {
  const cli = new FakeCli({ overrides, faults: {} });
  cli.applySimplified(); // PIDs consistent with the sliders, as on a real quad
  cli.faults = faults; // faults only kick in once the test starts
  cli.saved = { ...cli.ram, master: new Map(cli.ram.master), profiles: cli.ram.profiles.map((p) => new Map(p)), rates: cli.ram.rates.map((r) => new Map(r)), other: [...cli.ram.other] };
  return { cli, fake: new FakeFlightController({ cli, fragment: true }) };
}

async function connect(fake) {
  const fc = new FcConnection(fake, { timeoutMs: 400, readTimeoutMs: 400 });
  await fc.open();
  return fc;
}

async function aborted(promise) {
  try {
    await promise;
  } catch (err) {
    if (err instanceof WriteAborted) return err;
    throw err;
  }
  throw new Error('expected the write to be aborted');
}

const savedValue = (cli, name) => cli.get(name, cli.saved);

describe('CLI safety list', () => {
  it('only allows what a tuning round needs', () => {
    for (const ok of ['diff all', 'profile', 'get simplified_d_gain', 'set simplified_d_gain = 135', 'set feedforward_averaging = 2_POINT', 'simplified_tuning apply', 'save', 'exit']) {
      expect.ok(isAllowedCliLine(ok), ok);
    }
    for (const bad of ['defaults', 'defaults nosave', 'set roll_rc_rate = 10', 'set failsafe_delay = 5', 'set serialrx_provider = SBUS', 'bl', 'dfu', 'msc', 'flash_erase', 'feature -AIRMODE', 'aux 0 0 0 1700 2100 0 0', 'set p_roll = 50 # x', 'set p_roll = 50\nsave', 'mixer reset', 'reboot']) {
      expect.ok(!isAllowedCliLine(bad), bad);
    }
  });

  it('restore mode allows backup lines and "defaults nosave", never bare "defaults"', () => {
    for (const ok of ['defaults nosave', 'feature -AIRMODE', 'aux 0 0 0 1700 2100 0 0', 'set roll_rc_rate = 7', 'board_name GEPRCF722', 'profile 1']) expect.ok(isAllowedCliLine(ok, 'restore'), ok);
    for (const bad of ['defaults', 'bl', 'dfu', 'msc', 'flash_erase', 'motor 0 1500', 'reboot', 'save noreboot']) expect.ok(!isAllowedCliLine(bad, 'restore'), bad);
  });

  it('parses diff all and get output', () => {
    const { cli } = makeQuad();
    const d = parseDiff(cli.diffAll());
    expect.equal(d.sets.get('profile 0|simplified_d_gain'), '130');
    expect.equal(d.sets.get('master|simplified_gyro_filter_multiplier'), '105');
    expect.equal(d.activeProfile, '0');
    expect.equal(backupIdentity(cli.diffAll()).board, 'GEPRCF722');
    expect.equal(backupIdentity(cli.diffAll()).version, '4.5.1');
    expect.equal(parseGet('d_roll = 58\r\nprofile 0\r\nAllowed range: 0 - 250\r\nd_min_roll = 50', 'd_roll'), '58');
    const before = parseDiff(cli.diffAll());
    cli.setValue('roll_rc_rate', '12');
    const cmp = compareDiffs(before, parseDiff(cli.diffAll()));
    expect.equal(cmp.changes.length, 1);
    expect.equal(cmp.changes[0].section, 'rateprofile 0');
  });
});

describe('Writing a round to the quad (simulated)', () => {
  it('backs up, writes, verifies, saves, and leaves everything else alone', async () => {
    const { cli, fake } = makeQuad();
    const ratesBefore = new Map(cli.saved.rates[0]);
    const otherBefore = [...cli.saved.other];
    const steps = [];
    let backup = null;
    const fc = await connect(fake);
    const res = await applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min', onStep: (id, s) => steps.push(`${id}:${s}`), onBackup: (t) => (backup = t) });
    await fc.close();
    expect.ok(backup && /board_name GEPRCF722/.test(backup), 'backup captured before writing');
    expect.equal(cli.saves, 1, 'saved once');
    expect.equal(savedValue(cli, 'iterm_relax_cutoff'), '10');
    expect.equal(savedValue(cli, 'feedforward_averaging'), '2_POINT');
    expect.equal(savedValue(cli, 'simplified_d_gain'), '135');
    expect.equal(savedValue(cli, 'simplified_pitch_d_gain'), '130');
    for (const [k, v] of ratesBefore) expect.equal(cli.saved.rates[0].get(k), v, `rate ${k} untouched`);
    expect.arrayEqual(cli.saved.other, otherBefore, 'features, serial and aux untouched');
    expect.ok(steps.includes('scope:done') && steps.includes('save:done'));
    expect.ok(!fake.bootloaderTriggered, 'never sent a reboot character outside the CLI');
    expect.ok(cli.commands.every((c) => isAllowedCliLine(c)), `only safe commands: ${cli.commands.filter((c) => !isAllowedCliLine(c))}`);
    // D went up by about 135/130 on the real numbers
    expect.ok(Number(res.pidsAfter.d_roll) > Number(res.pidsBefore.d_roll));
    // Confirm after the reboot
    const problems = await verifyAfterReboot(async () => connect(fake), ROUND);
    expect.equal(problems.length, 0, problems.join(' | '));
  });

  it('refuses a different quad without entering the CLI', async () => {
    const { cli, fake } = makeQuad();
    const fc = await connect(fake);
    const err = await aborted(applyRound(fc, { changes: ROUND, expected: { ...EXPECTED, craftName: 'OtherQuad' }, dScheme: 'd_min' }));
    await fc.close();
    expect.equal(err.step, 'identify');
    expect.ok(!fake.cliEntered, 'CLI never opened');
    expect.equal(cli.saves, 0);
  });

  it('refuses different firmware', async () => {
    const { fake } = makeQuad();
    const fc = await connect(fake);
    const err = await aborted(applyRound(fc, { changes: ROUND, expected: { ...EXPECTED, firmwareText: 'Betaflight 4.4.3' }, dScheme: 'd_min' }));
    await fc.close();
    expect.ok(/4\.4\.3/.test(err.message));
  });

  it('stops when the quad no longer matches the log, without saving', async () => {
    const { cli, fake } = makeQuad();
    cli.setValue('simplified_d_gain', '125', cli.saved);
    cli.boot();
    const fc = await connect(fake);
    const err = await aborted(applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min' }));
    await fc.close();
    expect.equal(err.step, 'precheck');
    expect.ok(err.details.some((d) => /simplified_d_gain is 125/.test(d)));
    expect.equal(cli.saves, 0, 'not saved');
    expect.ok(cli.exits >= 1, 'left with exit (reboot, changes discarded)');
  });

  it('stops if anything outside the round changes (rates)', async () => {
    const { cli, fake } = makeQuad({ faults: { applyTouchesRates: true } });
    const fc = await connect(fake);
    const err = await aborted(applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min' }));
    await fc.close();
    expect.equal(err.step, 'scope');
    expect.ok(err.details.some((d) => /roll_rc_rate/.test(d)), err.details.join(' | '));
    expect.equal(cli.saves, 0);
    expect.equal(savedValue(cli, 'simplified_d_gain'), '130', 'saved config untouched');
  });

  it('stops if the sliders would change another PID profile', async () => {
    const { cli, fake } = makeQuad({ overrides: { ...QUAD, profiles: { 1: { p_roll: '33' } } } });
    // make profile 1 inconsistent with its sliders again after the setup apply
    cli.saved.profiles[1].set('p_roll', '33');
    cli.boot();
    const fc = await connect(fake);
    const err = await aborted(applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min' }));
    await fc.close();
    expect.equal(err.step, 'scope');
    expect.ok(err.details.some((d) => /profile 1/.test(d)), err.details.join(' | '));
    expect.equal(cli.saves, 0);
  });

  it('stops when Betaflight refuses a value', async () => {
    const { cli, fake } = makeQuad({ faults: { refuseSet: 'feedforward_averaging' } });
    const fc = await connect(fake);
    const err = await aborted(applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min' }));
    await fc.close();
    expect.equal(err.step, 'write');
    expect.ok(/refused/i.test(err.message));
    expect.equal(cli.saves, 0);
  });

  it('enforces the 10% cap on the quad\'s real numbers', async () => {
    const { cli, fake } = makeQuad();
    const fc = await connect(fake);
    const big = [{ name: 'simplified_master_multiplier', from: 110, to: 130 }];
    const err = await aborted(applyRound(fc, { changes: big, expected: EXPECTED, dScheme: 'd_min' }));
    await fc.close();
    expect.equal(err.step, 'readback');
    expect.ok(/10%/.test(err.message));
    expect.equal(cli.saves, 0);
  });

  it('handles the quad being unplugged mid-write', async () => {
    const { cli, fake } = makeQuad({ faults: { unplugOnSet: 'simplified_d_gain' } });
    const fc = await connect(fake);
    const err = await aborted(applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min' }));
    await fc.close();
    expect.equal(err.step, 'write');
    expect.equal(cli.saves, 0, 'nothing saved, the board keeps its old settings');
  });

  it('treats a save whose reply is lost in the reboot as saved, then proves it after reconnecting', async () => {
    // What a real GEPRC F722 did: it saved and rebooted before "saving" reached the computer.
    const { cli, fake } = makeQuad({ faults: { dropSaveReply: true } });
    const fc = await connect(fake);
    const res = await applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min' });
    await fc.close();
    expect.equal(res.saveStatus, 'unconfirmed');
    expect.equal(cli.saves, 1);
    expect.equal(cli.commands.slice(cli.commands.lastIndexOf('save') + 1).filter((c) => c === 'exit').length, 0, 'no exit after save');
    const check = await checkSaved(async () => connect(fake), ROUND);
    expect.equal(check.state, 'saved', check.problems.join(' | '));
  });

  it('can switch the logging rate along with a round, touching nothing else', async () => {
    const { cli, fake } = makeQuad();
    const round = [...ROUND, { name: 'blackbox_sample_rate', from: '1/4', to: '1/2' }];
    const fc = await connect(fake);
    await applyRound(fc, { changes: round, expected: EXPECTED, dScheme: 'd_min' });
    await fc.close();
    expect.equal(savedValue(cli, 'blackbox_sample_rate'), '1/2');
    expect.equal(savedValue(cli, 'simplified_d_gain'), '135');
    for (const ok of ['set blackbox_sample_rate = 1/2', 'set blackbox_sample_rate = 1/16']) expect.ok(isAllowedCliLine(ok), ok);
    for (const bad of ['set blackbox_sample_rate = 1/3', 'set roll_rc_rate = 1/2', 'set blackbox_sample_rate = 1/2; save']) expect.ok(!isAllowedCliLine(bad), bad);
  });

  it('says so when a save did not stick', async () => {
    const { cli, fake } = makeQuad({ faults: { saveDoesNotStick: true } });
    const fc = await connect(fake);
    await applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min' });
    await fc.close();
    const check = await checkSaved(async () => connect(fake), ROUND);
    expect.equal(check.state, 'not-saved');
    expect.equal(savedValue(cli, 'simplified_d_gain'), '130');
  });

  it('recognises a round that is already on the quad, and links it to the backup from before it', async () => {
    const { cli, fake } = makeQuad({ faults: { dropSaveReply: true } });
    const backups = [];
    const keep = (text) => backups.unshift({ reason: 'before_tune', text });
    let fc = await connect(fake);
    await applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min', onBackup: keep });
    await fc.close();
    // The pilot tries the same round again
    fc = await connect(fake);
    const err = await aborted(applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min', onBackup: keep }));
    await fc.close();
    expect.equal(err.code, 'already-applied');
    expect.equal(err.step, 'precheck');
    expect.equal(cli.saves, 1, 'no second save');
    expect.equal(backups.length, 2);
    const pre = findPreRoundBackup(backups, { board: err.backupIdentity.board, changes: ROUND, activeProfile: err.activeProfile });
    expect.ok(pre === backups[1], 'picks the backup taken before the first write, not the newer one');
    // And undo from it works
    fc = await connect(fake);
    await undoRound(fc, { round: { changes: ROUND, backupText: pre.text } });
    await fc.close();
    expect.equal(savedValue(cli, 'simplified_d_gain'), '130');
    expect.equal(savedValue(cli, 'iterm_relax_cutoff'), '15');
  });

  it('still reports a real mismatch when only some values moved', async () => {
    const { cli, fake } = makeQuad();
    cli.setValue('simplified_d_gain', '135', cli.saved);
    cli.boot();
    const fc = await connect(fake);
    const err = await aborted(applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min' }));
    await fc.close();
    expect.ok(err.code !== 'already-applied');
    expect.ok(err.details.some((d) => /simplified_d_gain is 135/.test(d)));
  });
});

describe('Undo and restore (simulated)', () => {
  async function applied() {
    const q = makeQuad();
    const originalBackup = q.cli.diffAll(q.cli.saved);
    const fc = await connect(q.fake);
    const res = await applyRound(fc, { changes: ROUND, expected: EXPECTED, dScheme: 'd_min' });
    await fc.close();
    return { ...q, originalBackup, round: { changes: ROUND, backupText: res.backupText } };
  }

  it('undo puts the quad back exactly as it was', async () => {
    const { cli, fake, originalBackup, round } = await applied();
    const fc = await connect(fake);
    await undoRound(fc, { round });
    await fc.close();
    expect.equal(cli.saves, 2);
    const cmp = compareDiffs(parseDiff(originalBackup), parseDiff(cli.diffAll(cli.saved)));
    expect.equal(cmp.changes.length + cmp.otherChanges.length, 0, JSON.stringify(cmp.changes));
  });

  it('undo refuses when the quad was changed after the round', async () => {
    const { cli, fake, round } = await applied();
    cli.setValue('iterm_relax_cutoff', '12', cli.saved);
    cli.boot();
    const fc = await connect(fake);
    const err = await aborted(undoRound(fc, { round }));
    await fc.close();
    expect.equal(err.step, 'precheck');
    expect.equal(cli.saves, 1, 'no second save');
  });

  it('full restore brings back the backup exactly, including rates and features', async () => {
    const { cli, fake, originalBackup } = await applied();
    // Someone also messed with rates and features after the round
    cli.setValue('roll_srate', '80', cli.saved);
    cli.saved.other.push('feature OSD');
    cli.boot();
    const fc = await connect(fake);
    await fullRestore(fc, { backupText: originalBackup });
    await fc.close();
    const cmp = compareDiffs(parseDiff(originalBackup), parseDiff(cli.diffAll(cli.saved)));
    expect.equal(cmp.changes.length + cmp.otherChanges.length, 0, JSON.stringify([...cmp.changes, ...cmp.otherChanges]));
    expect.ok(cli.commands.includes('defaults nosave'));
    expect.ok(!cli.commands.includes('defaults'), 'never the saving "defaults"');
  });

  it('full restore refuses a backup from another board', async () => {
    const { fake, originalBackup, cli } = await applied();
    const fc = await connect(fake);
    const err = await aborted(fullRestore(fc, { backupText: originalBackup.replace('board_name GEPRCF722', 'board_name MATEKF405') }));
    await fc.close();
    expect.ok(/MATEKF405/.test(err.message));
    expect.equal(cli.saves, 1);
  });
});
