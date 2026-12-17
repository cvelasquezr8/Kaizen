// Process tree helper of the danger guard: tells which PIDs belong to the session of the calling hook. The session root is
// the nearest ancestor of the hook process that is named claude; a PID is in the session when its parent chain reaches
// that root. Anything that cannot be shown (no table, PID missing, no root, a loop, a reused PID, a timeout) is outside.
// Environment, for tests only, read only when KAIZEN_GUARD_TEST=1 is also set: KAIZEN_GUARD_PROCESS_TABLE=<JSON file
// [{pid, ppid, name, created (ISO)}]> replaces the real process table; KAIZEN_GUARD_SELF_PID=<pid> replaces the pid of the hook process.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const READ_BUDGET_MS = 3500; // the whole table read; the guard budget is 14 s
const PS_TIMEOUT_MS = 2500; // a PowerShell start and read takes 1.1-1.4 s on a busy machine
const MIN_FALLBACK_MS = 500; // below this the wmic fallback is skipped
const testEnv = (name) => (process.env.KAIZEN_GUARD_TEST === '1' ? process.env[name] : undefined);
const PS = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate | ConvertTo-Json -Compress';

const toMs = (v) => {
  if (typeof v === 'number') return v;
  const s = String(v ?? '');
  const ps = /^\/Date\((\d+)\)\/$/.exec(s); // Windows PowerShell 5 writes a date as /Date(ms)/
  if (ps) return Number(ps[1]);
  const wm = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d+)([+-]\d+)$/.exec(s); // wmic: yyyymmddHHMMSS.ffffff+mmm
  if (wm) return Date.UTC(+wm[1], wm[2] - 1, +wm[3], +wm[4], +wm[5], +wm[6]) + Number(`0.${wm[7]}`) * 1000 - Number(wm[8]) * 60000; // the fraction orders processes of one second
  return Date.parse(s); // NaN when missing: such a process fails the creation-time check
};

const table = (rows) => new Map(rows.map((r) => [Number(r.pid), { ppid: Number(r.ppid), name: String(r.name ?? ''), created: toMs(r.created) }]));

export const parsePowerShell = (text) => {
  const rows = JSON.parse(text);
  return table((Array.isArray(rows) ? rows : [rows]).map((r) => ({ pid: r.ProcessId, ppid: r.ParentProcessId, name: r.Name, created: r.CreationDate })));
};

// shortcut: a row whose field count differs from the header (a process name with a comma) is skipped.
export const parseWmic = (text) => {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const head = lines.shift()?.split(',').map((h) => h.trim().toLowerCase()) ?? [];
  const col = (name) => head.indexOf(name);
  const rows = lines.map((l) => l.split(',')).filter((f) => f.length === head.length)
    .map((f) => ({ pid: f[col('processid')], ppid: f[col('parentprocessid')], name: f[col('name')], created: f[col('creationdate')] }));
  if (!rows.length) throw new Error('empty wmic output');
  return table(rows);
};

export const parsePs = (text) => { // ps -A -o pid=,ppid=,lstart=,comm=
  const rows = text.split(/\r?\n/).map((l) => /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]{8} \d{4})\s+(.+?)\s*$/.exec(l))
    .filter(Boolean).map((m) => ({ pid: m[1], ppid: m[2], name: m[4].replace(/^.*\//, ''), created: m[3] }));
  if (!rows.length) throw new Error('empty ps output');
  return table(rows);
};

const run = (cmd, args, timeout) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`${cmd} failed`);
  return r.stdout;
};

// The process table as Map(pid -> { ppid, name, created }), or null when it cannot be read in time.
export function readProcessTable() {
  try {
    const fake = testEnv('KAIZEN_GUARD_PROCESS_TABLE');
    if (fake) return table(JSON.parse(fs.readFileSync(fake, 'utf8')));
    if (process.platform !== 'win32') return parsePs(run('ps', ['-A', '-o', 'pid=,ppid=,lstart=,comm='], READ_BUDGET_MS));
    const deadline = Date.now() + READ_BUDGET_MS;
    try {
      return parsePowerShell(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS], PS_TIMEOUT_MS));
    } catch {
      const left = deadline - Date.now();
      if (left < MIN_FALLBACK_MS) return null;
      return parseWmic(run('wmic', ['process', 'get', 'ProcessId,ParentProcessId,Name,CreationDate', '/format:csv'], left));
    }
  } catch {
    return null;
  }
}

// The first ancestor of pid (its parent, then that one's parent ...) that `stop` accepts, or null. The walk breaks, with
// null, at a missing process, a loop, or a parent created after its child (the parent PID was reused).
const climb = (rows, pid, stop) => {
  const seen = new Set([pid]);
  for (let cur = rows.get(pid); cur; ) {
    const up = rows.get(cur.ppid);
    if (!up || seen.has(cur.ppid) || !(up.created <= cur.created)) return null;
    if (stop(cur.ppid, up)) return cur.ppid;
    seen.add(cur.ppid);
    cur = up;
  }
  return null;
};

// The PIDs of `pids` that are not shown to descend from the session of `self` (all of them when the table is null).
export function pidsOutsideSession(rows, self, pids) {
  if (!rows) return [...pids];
  const root = climb(rows, self, (pid, p) => /^claude(?:\.exe)?$/i.test(p.name));
  return pids.filter((pid) => root === null || climb(rows, pid, (up) => up === root) === null);
}

export const outsideSession = (pids) => pidsOutsideSession(readProcessTable(), Number(testEnv('KAIZEN_GUARD_SELF_PID')) || process.pid, pids.map(Number));
