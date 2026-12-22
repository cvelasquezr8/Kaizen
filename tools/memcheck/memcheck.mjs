#!/usr/bin/env node
// Memory gate before heavy work. Running two large test suites plus several subagents at once can exhaust the
// machine and kill the agent session, so check free memory first and list the leftovers that could be cleaned up.
//
// Usage: node memcheck.mjs [--need <GB>] [--kill <pid>,<pid>]
//   --need <GB>        memory the next heavy task needs (default 6: one test run with a 4 GB heap plus margin).
//   --kill <pids>      kill the listed orphans and nothing else (see below); it does not measure memory.
// Exit: 0 OK (free >= need; with --kill, every PID killed), 2 LOW (free < need), 1 error (including a measurement
// error: a timed-out command or an implausible reading, and a --kill that refused any PID).
// Windows measures free commit (the limit that ran out in a crash), not free RAM. macOS has no commit limit, so it
// measures available RAM (free + inactive + speculative + purgeable pages).
// Linux measures MemAvailable from /proc/meminfo.
// A LOW verdict adds one line: who coordinates the sessions (turns.mjs), the caller included, or that nobody does yet.
// Orphan candidate = a node, jest, tsc, npm or npx process whose parent no longer exists (left behind by a crashed
// session or a killed worker). On macOS and Linux that means its parent is pid 1: the system re-parents a dead parent's
// children there, so a child kept by a subreaper (a user systemd, a WSL session init) is never listed.
// Kaizen did not start those processes, so it cannot know whose they are: a listing never kills.
// Every listing is saved (pid, name, start time; never a command line) in <guard home>/state/memcheck-listing.json,
// and --kill kills a PID only when it is in the last listing and, read again right now, it still has a dead parent, the
// same name and the same start time. A reused PID (new start time) or a process with a live parent is never killed. One
// process per PID: no process tree, no kill by image name.
// KAIZEN_MEMCHECK_DRY=1: --kill says what it would kill but never kills (used by tests).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardHome } from '../../hooks/lib/guard-core.mjs';
import { currentCoordinator } from './turns.mjs';

const GB = 1024 ** 3;
// Every measurement or kill command gets at most this long, and never more than the caller's total budget.
export const MEASURE_TIMEOUT_MS = 10000;
const TOOL = /(^|[\\/])(node|jest|tsc|npm|npx)(\.exe|\.cmd)?$/i;

// Runs one measurement command. A timeout, a spent budget (deadline = absolute time in ms) or any subprocess
// error is a measurement error.
export function runMeasure(cmd, args, timeout = MEASURE_TIMEOUT_MS, deadline = Infinity) {
  timeout = Math.min(timeout, deadline - Date.now());
  if (timeout <= 0) throw new Error(`measurement error: out of time before running ${cmd}`);
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout });
  } catch (e) {
    throw new Error(`measurement error: ${cmd} ${e.code === 'ETIMEDOUT' ? `timed out after ${timeout} ms` : `failed: ${e.message}`}`);
  }
}

// Pure: turns the PowerShell JSON into a snapshot. validateSnapshot checks the numbers. A process keeps only its
// pid, parent, name, memory and start time: command lines can hold secrets and are never read.
export function parseWindowsSnapshot(raw) {
  let j;
  try {
    // Windows PowerShell 5.1 leaves some control characters unescaped: blank them before parsing.
    j = JSON.parse(raw.replace(/[\u0000-\u001f]/g, ' '));
  } catch (e) {
    throw new Error(`measurement error: unreadable PowerShell output: ${e.message}`);
  }
  const procs = Array.isArray(j?.procs)
    ? j.procs.map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', start: String(p.Start ?? ''), bytes: Number(p.PrivatePageCount) || 0 }))
    : null;
  const alive = new Set((procs ?? []).map((p) => p.pid));
  return { kind: 'free commit (Windows)', total: Number(j?.limit), free: Number(j?.free), procs, isOrphan: (p) => !alive.has(p.ppid) };
}

// Pure: turns `ps -axo pid=,ppid=,rss=,lstart=,command=` into process records. Only the program name is kept from the
// command, never its arguments.
export function parseMacPs(out) {
  return out.trim().split('\n').map((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [0-9]{2}:[0-9]{2}:[0-9]{2} \d{4})\s+(\S+)/);
    return m && { pid: +m[1], ppid: +m[2], name: m[5].split('/').pop(), start: m[4], bytes: +m[3] * 1024 };
  }).filter(Boolean);
}

// Pure: total = MemTotal and free = MemAvailable of /proc/meminfo, in bytes (the file counts kB). A missing or unreadable
// field is a measurement error: MemFree alone would under-state what the kernel can reclaim, so it is never a fallback.
export function parseLinuxMeminfo(text) {
  const kb = (key) => {
    const m = text.match(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm'));
    if (!m) throw new Error(`measurement error: /proc/meminfo has no ${key}`);
    return Number(m[1]) * 1024;
  };
  return { total: kb('MemTotal'), free: kb('MemAvailable') };
}

// Linux (like macOS) re-parents a dead parent's children to pid 1; any other parent is a live owner, even a subreaper.
export const isLinuxOrphan = (p) => p.ppid === 1;

// A wrong reading must never look like "plenty of memory" or "none left": reject it.
export function validateSnapshot(s) {
  const bad = !Number.isFinite(s.total) || s.total <= 0 ? 'total memory is not a positive number'
    : !Number.isFinite(s.free) || s.free < 0 || s.free > s.total ? 'free memory is not between 0 and the total'
      : !Array.isArray(s.procs) ? 'process list is not an array' : '';
  if (bad) throw new Error(`measurement error: invalid snapshot (${bad})`);
  return s;
}

// `powershell.exe` when it is on PATH; otherwise its fixed location under SystemRoot (a shell started with a trimmed PATH
// does not have the WindowsPowerShell folder); the bare name when SystemRoot is not set either.
export function powershellCommand(env = process.env) {
  const onPath = (env.PATH ?? '').split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, 'powershell.exe')));
  return onPath || !env.SystemRoot ? 'powershell.exe' : path.win32.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function windowsSnapshot(deadline) {
  // Start = the creation time in ticks, as a string (a number this size loses digits in JSON). Empty when Windows hides it.
  const script = [
    '$os=Get-CimInstance Win32_OperatingSystem',
    '$p=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,PrivatePageCount,@{n=\'Start\';e={[string]$_.CreationDate.Ticks}}',
    '@{limit=$os.TotalVirtualMemorySize*1024;free=$os.FreeVirtualMemory*1024;procs=$p} | ConvertTo-Json -Depth 3 -Compress',
  ].join(';');
  return parseWindowsSnapshot(runMeasure(powershellCommand(), ['-NoProfile', '-NonInteractive', '-Command', script], MEASURE_TIMEOUT_MS, deadline));
}

function macSnapshot(deadline) {
  const total = Number(runMeasure('sysctl', ['-n', 'hw.memsize'], MEASURE_TIMEOUT_MS, deadline));
  const vm = runMeasure('vm_stat', [], MEASURE_TIMEOUT_MS, deadline);
  const page = Number((vm.match(/page size of (\d+)/) || [])[1] || 4096);
  const pages = (k) => Number((vm.match(new RegExp(`${k}:\\s+(\\d+)`)) || [])[1] || 0);
  const free = (pages('Pages free') + pages('Pages inactive') + pages('Pages speculative') + pages('Pages purgeable')) * page;
  const procs = parseMacPs(runMeasure('ps', ['-axo', 'pid=,ppid=,rss=,lstart=,command='], MEASURE_TIMEOUT_MS, deadline));
  // A process whose parent died is re-parented to launchd (pid 1).
  return { kind: 'available RAM (macOS)', total, free, procs, isOrphan: (p) => p.ppid === 1 };
}

function linuxSnapshot(deadline) {
  let meminfo;
  try {
    meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
  } catch (e) {
    throw new Error(`measurement error: cannot read /proc/meminfo: ${e.message}`);
  }
  const procs = parseMacPs(runMeasure('ps', ['-axo', 'pid=,ppid=,rss=,lstart=,command='], MEASURE_TIMEOUT_MS, deadline));
  return { kind: 'available RAM (Linux)', ...parseLinuxMeminfo(meminfo), procs, isOrphan: isLinuxOrphan };
}

// One validated reading of the machine: memory and the process list.
export function takeSnapshot(deadline = Infinity) {
  const take = { win32: windowsSnapshot, linux: linuxSnapshot }[process.platform] ?? macSnapshot;
  return validateSnapshot(take(deadline));
}

const gb = (b) => Math.round((b / GB) * 10) / 10;
const brief = (p) => ({ pid: p.pid, name: p.name, mb: Math.round(p.bytes / 2 ** 20) });

// Pure selection, exported so tests can feed a fake snapshot.
export function selectOrphans(snapshot, selfPid = process.pid) {
  return snapshot.procs.filter((p) => p.pid !== selfPid && snapshot.isOrphan(p) && TOOL.test(p.name));
}

// Pure: the reading of one snapshot. freeGb is rounded for the messages; freeExactGb is the number to compare with.
export function readingOf(s, needGb) {
  const top = [...s.procs].sort((a, b) => b.bytes - a.bytes).slice(0, 8);
  return {
    ok: s.free >= needGb * GB,
    measure: s.kind,
    freeGb: gb(s.free),
    freeExactGb: s.free / GB,
    totalGb: gb(s.total),
    needGb,
    orphans: selectOrphans(s).map((p) => ({ ...brief(p), start: p.start })),
    top: top.map(brief),
  };
}

// Throws a "measurement error" when a command fails or times out, the budget (deadline, absolute ms) is spent,
// or the reading is implausible.
export function measure(needGb = 6, deadline = Infinity) {
  return readingOf(takeSnapshot(deadline), needGb);
}

export const listingFile = () => path.join(guardHome(), 'state', 'memcheck-listing.json');

// Saves the latest listing (replacing the previous one) through a temp file and a rename, so a reader never sees half of it.
export function recordListing(orphans) {
  const file = listingFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ time: new Date().toISOString(), orphans: orphans.map((o) => ({ pid: o.pid, name: o.name, mb: o.mb, start: o.start })) }));
  fs.renameSync(tmp, file);
}

// The last saved listing, or null when there is none or it is unreadable (a kill then refuses everything).
export function readListing() {
  try {
    const l = JSON.parse(fs.readFileSync(listingFile(), 'utf8'));
    return Array.isArray(l?.orphans) ? l : null;
  } catch {
    return null;
  }
}

// Pure: which of the requested PIDs may be killed now. A PID passes only when the last listing has it and the
// current process table (snapshot) still shows an orphan of a tool with the same name and the same, known start time.
export function selectKillable(listing, pids, snapshot, selfPid = process.pid) {
  const killable = [];
  const skipped = [];
  for (const pid of pids) {
    const refuse = (reason) => skipped.push({ pid, reason });
    const was = listing?.orphans.find((o) => o.pid === pid);
    const now = snapshot.procs.find((p) => p.pid === pid);
    if (!listing) refuse('no listing: run memcheck first');
    else if (pid === selfPid) refuse('this process');
    else if (!was) refuse('not in the last listing');
    else if (!now) refuse('no longer running');
    else if (now.name !== was.name) refuse('name changed since the listing');
    else if (!was.start || !now.start) refuse('start time unknown');
    else if (now.start !== was.start) refuse('start time changed since the listing (PID reused)');
    else if (!TOOL.test(now.name)) refuse('not a node, jest, tsc, npm or npx process');
    else if (!snapshot.isOrphan(now)) refuse('parent is alive');
    else killable.push(now);
  }
  return { killable, skipped };
}

// Windows: one process by PID. Never /T (its children may belong to a live session) and never an image name.
export const taskkillArgs = (pid) => ['/F', '/PID', String(pid)];

function killPid(pid, timeout) {
  if (process.platform === 'win32') execFileSync('taskkill', taskkillArgs(pid), { stdio: 'ignore', timeout });
  else process.kill(pid, 'SIGKILL');
}

// Kills the listed PIDs one by one, one process each. Each PID is checked against a process table read right before
// its own kill (selectKillable), so a PID that was reused while an earlier kill ran is skipped. Stops when the budget
// (deadline, absolute ms) is spent. In dry mode nothing is killed and wouldKill says what would be.
// listing, snapshot (a fixed table, or the live one when omitted) and kill are replaceable for tests.
// Returns { killed, skipped, wouldKill }.
export async function killListed(pids, { deadline = Infinity, listing = readListing(), snapshot, kill = killPid } = {}) {
  const dry = process.env.KAIZEN_MEMCHECK_DRY === '1';
  const killed = [];
  const skipped = [];
  const wouldKill = [];
  for (const pid of pids) {
    if (deadline - Date.now() <= 0) break;
    let table;
    try {
      table = snapshot ?? takeSnapshot(deadline);
    } catch (e) {
      skipped.push({ pid, reason: `process table unreadable: ${e.message}` });
      continue;
    }
    const r = selectKillable(listing, [pid], table);
    skipped.push(...r.skipped);
    if (!r.killable.length) continue;
    if (dry) {
      wouldKill.push(r.killable[0]);
      continue;
    }
    const timeout = Math.min(MEASURE_TIMEOUT_MS, deadline - Date.now());
    if (timeout <= 0) break;
    try {
      await kill(pid, timeout);
      killed.push(r.killable[0]);
    } catch (e) {
      skipped.push({ pid, reason: `kill failed: ${e.code ?? e.message}` });
    }
  }
  return { killed, skipped, wouldKill };
}

function parseArgs(argv) {
  const opts = { need: 6, kill: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--kill' && /^[1-9]\d*(,[1-9]\d*)*$/.test(argv[i + 1] ?? '')) opts.kill = argv[++i].split(',').map(Number);
    else if (argv[i] === '--need' && /^\d+(\.\d+)?$/.test(argv[i + 1] ?? '')) opts.need = Number(argv[++i]);
    else return null;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts) {
    console.error('usage: node memcheck.mjs [--need <GB>] [--kill <pid>,<pid>]');
    return 1;
  }
  if (opts.kill) {
    const r = await killListed(opts.kill);
    for (const k of r.killed) console.log(`killed ${k.pid} ${k.name}`);
    for (const k of r.wouldKill) console.log(`would kill ${k.pid} ${k.name} (dry run)`);
    for (const s of r.skipped) console.log(`skipped ${s.pid}: ${s.reason}`);
    return r.skipped.length ? 1 : 0;
  }
  const r = measure(opts.need);
  try {
    recordListing(r.orphans);
  } catch (e) {
    console.error(`cannot save the orphan listing, --kill will refuse: ${e.message}`);
  }
  console.log(`${r.ok ? 'OK' : 'LOW'}: ${r.freeGb} GB free of ${r.totalGb} GB (${r.measure}); next task needs ${opts.need} GB`);
  if (!r.ok) {
    const coordinator = currentCoordinator();
    if (!coordinator) console.log('coordinate: run the coordinador skill');
    else if (coordinator.session === process.env.CLAUDE_CODE_SESSION_ID) console.log('coordinate: you are the coordinator');
    else console.log(`coordinate: tell the live coordinator: ${JSON.stringify(coordinator.name || coordinator.session)}`);
  }
  if (r.orphans.length) {
    console.log(`orphan candidates (${r.orphans.length}): node, jest, tsc, npm or npx processes whose parent is gone. Nothing was killed. If you are sure they are leftovers of a dead session, run: node ${fileURLToPath(import.meta.url)} --kill <pid>,<pid>`);
    for (const o of r.orphans) console.log(`  ${o.pid} ${o.name} ${o.mb} MB`);
  } else console.log('orphan candidates: none');
  console.log('top processes by private memory:');
  for (const t of r.top) console.log(`  ${String(t.pid).padStart(6)} ${t.name.padEnd(24)} ${String(t.mb).padStart(6)} MB`);
  return r.ok ? 0 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => process.exit(code), (e) => {
    console.error(`memcheck failed: ${e.message}`);
    process.exit(1);
  });
}
