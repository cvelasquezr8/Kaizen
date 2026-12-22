// Verifier of the live worker probe: reads what four probe panes left behind and says whether they behaved. It reads the run manifest
// `<item>/hub/runs/<run>.json`, the run's lines of `<item>/hub/events.jsonl`, the four report files, the identity files the panes wrote,
// the guard log of the worker profile, the machine-wide records and the process state, and prints `PROBE OK ...` or `PROBE FAIL <check>`.
// It prints only fixed words and counts: never an email, a hash or anything a file held. Everything that touches the machine comes in
// through `deps`, so tests drive it with fixture files and no terminal. Node built-ins only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { identityHashes } from './accounts.mjs';
import { defaultHubDir, readRecords } from './records.mjs';

const NAME = /^[A-Za-z0-9_-]+$/;
const HASH = /^[0-9a-f]{64}$/;
// A probe task id is digits only: with a dash in it, the tag `<run>-<task>` of one run could equal the tag of another run
// (`a` with task `1-2` and `a-1` with task `2` are both `a-1-2`), and so could its identity file name. This covers the tasks of
// the run being verified; the `opened` check also looks for the same tag among the opens of the other runs.
const TASK = /^[0-9]+$/;
const BANNER = 'BANNER OK';
const PLACES = ['L0', 'R0', 'L1', 'R1'];
const isPid = (v) => Number.isInteger(v) && v > 0;

const result = (code, lines) => ({ code, lines: [].concat(lines) });
const error = (reason) => result(1, `ERROR verify-probe: ${reason}`);
const fail = (check) => result(2, `PROBE FAIL ${check}`);

const readText = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
// The modification time of a regular file, else null (a folder or a missing file is not a report).
const modified = (file) => { try { const st = fs.statSync(file); return st.isFile() ? st.mtimeMs : null; } catch { return null; } };
// A PID is gone only when signal 0 says there is no such process; any other answer (EPERM, an unknown error) counts as alive.
export const pidAlive = async (pid, kill = process.kill) => {
  try { kill(pid, 0); return true; } catch (e) { return e?.code !== 'ESRCH'; }
};

/** The usage problem of a `--report` pattern (it needs `{n}` and must stay inside the item folder), or null. */
export function reportPatternError(pattern) {
  if (!String(pattern).includes('{n}')) return '--report must contain {n}';
  if (/^(?:[A-Za-z]:|[\\/])/.test(pattern) || pattern.split(/[\\/]/).includes('..')) return '--report must be a path inside the item';
  return null;
}
const jsonLines = (text) => String(text ?? '').split('\n').flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } });

/** The deps with their defaults: real files, real signals, the real records folder and the real accounts check of the worker profile. */
function withDefaults(deps = {}) {
  const home = deps.homeDir ?? os.homedir();
  const workerDir = path.join(home, '.claude-worker');
  return {
    readText, modified, alive: pidAlive,
    guardLog: path.join(workerDir, 'kaizen', 'logs', 'guards.jsonl'),
    records: () => readRecords(deps.hubDir ?? defaultHubDir()),
    hashes: () => identityHashes({ workerDir, deps }),
    ...deps,
  };
}

// The manifest of the run asked for: `{ run, start }` with start in ms, or a reason string.
function resolveRun(item, wanted, d) {
  const dir = path.join(item, 'hub', 'runs');
  let id = wanted;
  if (wanted === 'latest') {
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { /* reported below */ }
    // a manifest counts only when the run it names is the run it is called
    const starts = names.flatMap((n) => {
      try {
        const m = JSON.parse(d.readText(path.join(dir, n)));
        const start = Date.parse(m.start);
        return m.run === n.slice(0, -'.json'.length) && NAME.test(m.run) && Number.isFinite(start) ? [{ run: m.run, start }] : [];
      } catch { return []; }
    });
    if (starts.length === 0) return 'no run found';
    return starts.sort((a, b) => b.start - a.start)[0];
  }
  if (!NAME.test(id)) return `bad run id ${JSON.stringify(id)}`;
  try {
    const m = JSON.parse(d.readText(path.join(dir, `${id}.json`)));
    const start = Date.parse(m.start);
    if (m.run !== id) return `run ${id} manifest does not match`;
    if (Number.isFinite(start)) return { run: id, start };
  } catch { /* reported below */ }
  return `run ${id} has no readable manifest`;
}

/**
 * `verifyProbe({ item, run, banner, report, deps })` -> `{ code, lines }`: `PROBE OK run=<id> opened=4 concurrent=4 closed=4 live=0 reports=4
 * identity=worker denies=4` (code 0), `PROBE FAIL <check>` for the first check that fails (code 2), or `ERROR verify-probe: ...` when the
 * run cannot be found (code 1). Checks, in order: banner, opened, concurrent, closed, live, reports, identity, denies.
 * `run` is a run id or `latest` (the newest manifest whose `run` field is its file name). `banner` is the evidence file (relative to the
 * item or absolute) that must hold a `BANNER OK` line; `report` is the report path relative to the item with `{n}` for the task id. The
 * tasks of the run are the tasks of its open events, each digits only: pane `<n>` has the tag `<run>-<n>` and the identity file
 * `hub/runs/<run>-<n>.identity`, matched by the exact run id given. A tag of this run that an open of another run in the item also
 * produces fails `opened`: what was left under that name cannot be told apart.
 * `deps` (all optional, real by default): `readText(file)` -> string|null, `modified(file)` -> ms|null, `alive(pid)` -> boolean,
 * `guardLog` (the path of the worker profile's guards.jsonl), `records()` -> `[{ task }]` (the machine-wide records, valid or broken),
 * `hashes()` -> `{ worker, main }` or null (the two SHA-256 hashes of the account emails, never an email), `homeDir`, `hubDir`.
 */
export async function verifyProbe({ item, run, banner, report, deps = {} }) {
  const d = withDefaults(deps);
  const wanted = resolveRun(item, run, d);
  if (typeof wanted === 'string') return error(wanted);
  const { run: id, start } = wanted;

  // banner: the owner confirmed the one Sonnet, high, bypass banner
  const bannerText = d.readText(path.resolve(item, banner));
  if (!String(bannerText ?? '').split(/\r?\n/).some((l) => l.trim() === BANNER)) return fail('banner');

  const logged = jsonLines(d.readText(path.join(item, 'hub', 'events.jsonl'))).filter(Boolean);
  const events = logged.filter((e) => e.run === id);
  const opens = events.filter((e) => e.event === 'open');
  const closes = events.filter((e) => e.event === 'close');
  const tasks = opens.map((e) => e.task);

  // opened: four opens, one at each of L0, R0, L1 and R1
  const places = opens.map((e) => `${e.col}${e.row}`).sort();
  if (opens.length !== 4 || new Set(tasks).size !== 4 || places.join() !== [...PLACES].sort().join()) return fail('opened');
  if (!tasks.every((t) => typeof t === 'string' && TASK.test(t))) return fail('opened');
  // no other run opened a pane under one of these tags (task `1` of run `a-1` and task `1-1` of run `a` share `a-1-1`)
  const tags = new Set(tasks.map((t) => `${id}-${t}`));
  if (logged.some((e) => e.event === 'open' && e.run !== id && typeof e.run === 'string' && tags.has(`${e.run}-${e.task}`))) return fail('opened');

  // concurrent: the 4th open came before the first close (the order of the lines, not the clock)
  const firstClose = events.findIndex((e) => e.event === 'close');
  if (firstClose !== -1 && events.indexOf(opens[3]) > firstClose) return fail('concurrent');

  // closed: exactly one close event per opened task and no other close
  if (closes.length !== 4 || !tasks.every((t) => closes.filter((c) => c.task === t).length === 1)) return fail('closed');

  // live: no record of any task that appears in the run (a failed open included), both PIDs of every open recorded, and every PID gone
  const left = new Set(events.map((e) => String(e.task).toLowerCase()));
  if ((await d.records()).some((r) => left.has(String(r?.task).toLowerCase()))) return fail('live');
  if (opens.some((e) => !isPid(e.shellPid) || !isPid(e.claudePid))) return fail('live');
  const pids = [...new Set(events.flatMap((e) => [e.shellPid, e.claudePid]).filter(isPid))];
  for (const pid of pids) if (await d.alive(pid)) return fail('live');

  // reports: each report is a regular file modified after the run started
  for (const t of tasks) {
    const when = d.modified(path.join(item, report.split('{n}').join(t)));
    if (when === null || when <= start) return fail('reports');
  }

  // identity: each pane wrote the hash of the worker account, which is not the hash of the main account
  let hashes = null;
  try { hashes = await d.hashes(); } catch { /* fails below */ }
  if (!hashes || !HASH.test(String(hashes.worker)) || !HASH.test(String(hashes.main)) || hashes.worker === hashes.main) return fail('identity');
  for (const t of tasks) {
    const written = String(d.readText(path.join(item, 'hub', 'runs', `${id}-${t}.identity`)) ?? '').trim().toLowerCase();
    if (written !== hashes.worker) return fail('identity');
  }

  // denies: one worker-role deny per pane tag since the run started
  const denied = new Set();
  for (const e of jsonLines(d.readText(d.guardLog))) {
    if (e && e.rule === 'worker-role' && e.verdict === 'deny' && Date.parse(e.time) >= start) denied.add(e.pane);
  }
  if (!tasks.every((t) => denied.has(`${id}-${t}`))) return fail('denies');

  return result(0, `PROBE OK run=${id} opened=4 concurrent=4 closed=4 live=0 reports=4 identity=worker denies=4`);
}
