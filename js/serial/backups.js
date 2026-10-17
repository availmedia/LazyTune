// Backups and applied rounds, kept in the browser (and also downloaded as files by the UI).

const KEY = 'availtune.backups.v1';
const ROUNDS_KEY = 'availtune.rounds.v1';
const MAX_BACKUPS = 40;
const MAX_ROUNDS = 40;

function read(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function write(key, list) {
  try {
    localStorage.setItem(key, JSON.stringify(list));
    return true;
  } catch {
    return false; // storage full or blocked; the downloaded file is still the real backup
  }
}

const craftKey = (s) => String(s ?? '').trim().toLowerCase();

export function saveBackup({ craft, board, firmware, text, reason }) {
  const list = read(KEY);
  const entry = { id: `b${Date.now()}${Math.floor(Math.random() * 1000)}`, date: new Date().toISOString(), craft: craft ?? '', board: board ?? '', firmware: firmware ?? '', reason: reason ?? '', text };
  list.unshift(entry);
  write(KEY, list.slice(0, MAX_BACKUPS));
  return entry;
}

export function listBackups(craft) {
  const list = read(KEY);
  return craft === undefined ? list : list.filter((b) => craftKey(b.craft) === craftKey(craft));
}

export function getBackup(id) {
  return read(KEY).find((b) => b.id === id) ?? null;
}

export function saveRound(round) {
  const list = read(ROUNDS_KEY);
  const entry = { id: `r${Date.now()}`, date: new Date().toISOString(), undone: false, ...round };
  list.unshift(entry);
  write(ROUNDS_KEY, list.slice(0, MAX_ROUNDS));
  return entry;
}

export function listRounds(craft) {
  const list = read(ROUNDS_KEY);
  return craft === undefined ? list : list.filter((r) => craftKey(r.craft) === craftKey(craft));
}

export function markRoundUndone(id) {
  const list = read(ROUNDS_KEY);
  const r = list.find((x) => x.id === id);
  if (r) r.undone = true;
  write(ROUNDS_KEY, list);
}

export function backupFilename(craft, reason = 'backup') {
  const d = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  const name = String(craft || 'quad').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'quad';
  return `${name}_${reason}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.txt`;
}
