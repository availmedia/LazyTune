// Betaflight CLI over the same USB connection (firmware src/main/cli/cli.c).
//
// Facts this relies on, all checked in the firmware source:
//   * A single '#' on an idle MSP port enters the CLI after a 100 ms guard time
//     (msp_serial.c). Outside the CLI, the reboot character ('R') reboots to the bootloader,
//     so nothing but '#' is ever sent until the CLI prompt has been seen.
//   * The prompt is "\r\n# ". Characters are echoed. A command runs on '\n'.
//   * "set <exact name> = <value>" answers "<name> set to <value>", or "###ERROR IN set: ...###".
//   * "get <text>" matches by substring and prints "<name> = <value>" for every match.
//   * Nothing is permanent until "save" (which saves and reboots). "exit" reboots and throws
//     away unsaved changes. "defaults nosave" resets in memory only. Bare "defaults" would
//     wipe and save, so it is never allowed.

import { ALLOWED } from '../engine/validator.js';

export class CliError extends Error {
  constructor(message, code = 'cli', output = '') {
    super(message);
    this.code = code;
    this.output = output;
  }
}

const NAME = /^[a-z0-9_]+$/;

// Command words that appear in a "diff all" backup and are safe to replay during a full restore.
const RESTORE_WORDS = new Set([
  'board_name', 'manufacturer_id', 'mcu_id', 'signature', 'resource', 'timer', 'dma', 'feature', 'beeper',
  'beacon', 'map', 'serial', 'led', 'color', 'mode_color', 'aux', 'adjrange', 'rxrange', 'rxfail', 'vtxtable',
  'vtx', 'set', 'profile', 'rateprofile', 'battery_profile', 'servo', 'smix', 'mmix', 'name', 'osd_layout',
]);

/**
 * Decides whether a CLI line may be sent. mode 'tune' allows only what a tuning round needs;
 * mode 'restore' additionally allows "defaults nosave" and lines from a diff-all backup.
 */
export function isAllowedCliLine(line, mode = 'tune') {
  const l = line.trim();
  if (!l || l.length > 200 || /[\r\n#]/.test(l)) return false;
  if (l === 'diff all' || l === 'profile' || l === 'rateprofile' || l === 'version' || l === 'simplified_tuning apply' || l === 'save' || l === 'exit') return true;
  let m = /^get ([a-z0-9_]+)$/.exec(l);
  if (m) return true;
  if (mode === 'tune' && /^set blackbox_sample_rate = 1\/(1|2|4|8|16)$/.test(l)) return true; // only setting with a "/" value
  m = /^set ([a-z0-9_]+) = ([A-Za-z0-9_.,\- ]+)$/.exec(l);
  if (m && mode === 'tune') return Object.prototype.hasOwnProperty.call(ALLOWED, m[1]);
  if (mode === 'restore') {
    if (l === 'defaults nosave') return true;
    const word = l.split(/\s+/)[0];
    return RESTORE_WORDS.has(word);
  }
  return false;
}

/** Parses "diff all" output into set values per section plus all other lines. */
export function parseDiff(text) {
  const sets = new Map(); // `${section}|${name}` -> value
  const other = []; // other command lines with their section
  let section = 'master';
  let activeProfile = null;
  let activeRateProfile = null;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let version = '';
  for (const line of lines) {
    if (line.startsWith('# ')) {
      if (/^# Betaflight|^# version|^# INAV/.test(line) && !version && line !== '# version') version = line.slice(2);
      continue;
    }
    if (line === '#') continue;
    let m;
    if ((m = /^profile (\d+)$/.exec(line))) {
      section = `profile ${m[1]}`;
      activeProfile = m[1];
      continue;
    }
    if ((m = /^rateprofile (\d+)$/.exec(line))) {
      section = `rateprofile ${m[1]}`;
      activeRateProfile = m[1];
      continue;
    }
    if ((m = /^battery_profile (\d+)$/.exec(line))) {
      section = `battery_profile ${m[1]}`;
      continue;
    }
    if ((m = /^set ([a-z0-9_]+) = (.*)$/.exec(line))) {
      sets.set(`${section}|${m[1]}`, m[2].trim());
      continue;
    }
    if (/^(batch|save|defaults|diff)/.test(line)) continue;
    other.push(`${section}|${line}`);
  }
  // diff all ends with the "restore original profile selection" lines, so the last profile and
  // rateprofile lines seen are the active ones.
  return { sets, other, version, activeProfile, activeRateProfile };
}

/** Everything that differs between two parsed diffs. */
export function compareDiffs(before, after) {
  const changes = [];
  const keys = new Set([...before.sets.keys(), ...after.sets.keys()]);
  for (const k of keys) {
    const a = before.sets.get(k);
    const b = after.sets.get(k);
    if (a !== b) {
      const [section, name] = k.split('|');
      changes.push({ section, name, before: a ?? '(default)', after: b ?? '(default)' });
    }
  }
  const otherBefore = new Set(before.other);
  const otherAfter = new Set(after.other);
  const otherChanges = [
    ...[...otherBefore].filter((l) => !otherAfter.has(l)).map((l) => ({ line: l, change: 'removed' })),
    ...[...otherAfter].filter((l) => !otherBefore.has(l)).map((l) => ({ line: l, change: 'added' })),
  ];
  return { changes, otherChanges };
}

/** Parses the output of "get <name>" for the exact name. */
export function parseGet(output, name) {
  for (const line of output.split(/\r?\n/)) {
    const m = /^([a-z0-9_]+) = (.*)$/.exec(line.trim());
    if (m && m[1] === name) return m[2].trim();
  }
  return undefined;
}

export class CliSession {
  constructor(fc, { mode = 'tune', quietMs = 120, enterTimeoutMs = 4000, commandTimeoutMs = 4000, diffTimeoutMs = 20000 } = {}) {
    this.fc = fc;
    this.mode = mode;
    this.quietMs = quietMs;
    this.enterTimeoutMs = enterTimeoutMs;
    this.commandTimeoutMs = commandTimeoutMs;
    this.diffTimeoutMs = diffTimeoutMs;
    this.active = false;
    this.log = []; // transcript, shown to the pilot if something goes wrong
  }

  async enter() {
    const fc = this.fc;
    await fc.queue; // let any MSP request finish first
    fc.textMode = true;
    fc.text = '';
    await fc.writeRaw(Uint8Array.of(0x23)); // '#'
    await fc.waitForText(() => fc.text.includes('\r\n# ') && fc.text.endsWith('# ') && performance.now() - fc.lastTextAt > this.quietMs, this.enterTimeoutMs).catch((err) => {
      throw new CliError(`Could not open the Betaflight CLI (${err.message}).`, err.code === 'disconnected' ? 'disconnected' : 'cli-enter');
    });
    this.active = true;
    this.log.push('# entered CLI');
  }

  /** Runs one command and returns its output lines (echo and prompt removed). */
  async run(line, { timeoutMs } = {}) {
    if (!this.active) throw new CliError('CLI is not active.', 'cli-inactive');
    if (!isAllowedCliLine(line, this.mode)) throw new CliError(`Refusing to send "${line}". It is not on this app's list of safe commands.`, 'forbidden');
    const fc = this.fc;
    fc.text = '';
    this.log.push(line);
    await fc.writeRaw(new TextEncoder().encode(`${line}\n`));
    await fc.waitForText(
      () => fc.text.endsWith('\r\n# ') && performance.now() - fc.lastTextAt > this.quietMs,
      timeoutMs ?? (line === 'diff all' ? this.diffTimeoutMs : this.commandTimeoutMs),
    ).catch((err) => {
      throw new CliError(`No answer to "${line}" (${err.message}).`, err.code ?? 'timeout', fc.text);
    });
    let out = fc.text.slice(0, -'\r\n# '.length);
    const lines = out.split(/\r?\n/);
    if (lines.length && lines[0].trim() === line.trim()) lines.shift(); // echo
    out = lines.join('\n').trim();
    this.log.push(out);
    if (/###ERROR|UNKNOWN COMMAND|ERR_CMD_NA/.test(out)) throw new CliError(`Betaflight refused "${line}": ${out.replace(/#/g, '').trim()}`, 'refused', out);
    return out;
  }

  async get(name) {
    if (!NAME.test(name)) throw new CliError(`Bad setting name ${name}.`, 'forbidden');
    const v = parseGet(await this.run(`get ${name}`), name);
    if (v === undefined) throw new CliError(`Betaflight did not report ${name}.`, 'missing');
    return v;
  }

  async set(name, value) {
    const out = await this.run(`set ${name} = ${value}`);
    if (!new RegExp(`^${name} set to `, 'm').test(out)) throw new CliError(`Betaflight did not confirm ${name} = ${value}: ${out}`, 'refused', out);
  }

  async diffAll() {
    const out = await this.run('diff all');
    if (!/set |# version|board_name/.test(out)) throw new CliError('The backup ("diff all") came back empty.', 'backup');
    return out;
  }

  async activeProfile() {
    const m = /profile (\d+)/.exec(await this.run('profile'));
    if (!m) throw new CliError('Could not read the active PID profile.', 'profile');
    return m[1];
  }

  /**
   * Saves and reboots. The connection is gone afterwards.
   * Returns 'confirmed' when the "saving" reply arrived, or 'unconfirmed' when the port dropped
   * (or went quiet) first. On real boards the reboot often cuts USB before that reply gets out,
   * so 'unconfirmed' usually still means saved: the caller must reconnect and read the values.
   * Throws only if "save" could not be sent at all.
   */
  async save({ timeoutMs = 15000 } = {}) {
    const fc = this.fc;
    fc.text = '';
    this.log.push('save');
    this.active = false; // never follow a sent "save" with "exit"
    await fc.writeRaw(new TextEncoder().encode('save\n')).catch((err) => {
      throw new CliError(`Could not send "save" (${err.message}). Nothing was saved.`, 'save');
    });
    const said = () => /saving|rebooting/i.test(fc.text);
    try {
      await fc.waitForText(said, timeoutMs);
    } catch {
      /* port dropped or no reply: decided below */
    }
    return said() ? 'confirmed' : 'unconfirmed';
  }

  /** Leaves without saving. The board reboots and every unsaved change is thrown away. */
  async exitWithoutSaving() {
    if (!this.active) return;
    const fc = this.fc;
    this.active = false;
    this.log.push('exit');
    try {
      fc.text = '';
      await fc.writeRaw(new TextEncoder().encode('exit\n'));
      await fc.waitForText(() => /leaving CLI|unsaved/i.test(fc.text), 3000);
    } catch {
      // The reboot can cut the port before the reply arrives. Nothing was saved either way.
    }
  }
}
