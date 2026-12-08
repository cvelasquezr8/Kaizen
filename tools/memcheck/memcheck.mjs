#!/usr/bin/env node
// Memory gate before heavy work. Running two large test suites plus several subagents at once can exhaust the
// machine and kill the agent session, so check free memory first and clean up leftovers if it is low.
//
// Usage: node memcheck.mjs [--need <GB>] [--kill-orphans]
//   --need <GB>      memory the next heavy task needs (default 6: one test run with a 4 GB heap plus margin).
//   --kill-orphans   kill the orphan candidates and measure again.
// Exit: 0 OK (free >= need), 2 LOW (free < need, also after cleanup), 1 error (including a measurement error:
// a timed-out command or an implausible reading).
// Windows measures free commit (the limit that ran out in a crash), not free RAM. macOS has no commit limit, so it
// measures available RAM (free + inactive + speculative + purgeable pages).
// Orphan candidate = a node, jest, tsc, npm or npx process whose parent no longer exists (left behind by a crashed
// session or a killed worker). Nothing else is ever killed: other heavy processes are only listed.
// KAIZEN_MEMCHECK_DRY=1 lists orphans but never kills (used by tests).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

// Pure: turns the PowerShell JSON into a snapshot. validateSnapshot checks the numbers.
export function parseWindowsSnapshot(raw) {
  let j;
  try {
    // Windows PowerShell 5.1 leaves some control characters of process command lines unescaped: blank them before parsing.
    j = JSON.parse(raw.replace(/[\u0000-\u001f]/g, ' '));
  } catch (e) {
    throw new Error(`measurement error: unreadable PowerShell output: ${e.message}`);
  }
  const procs = Array.isArray(j?.procs)
    ? j.procs.map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', cmd: p.CommandLine || '', bytes: Number(p.PrivatePageCount) || 0 }))
    : null;
  const alive = new Set((procs ?? []).map((p) => p.pid));
  return { kind: 'free commit (Windows)', total: Number(j?.limit), free: Number(j?.free), procs, isOrphan: (p) => !alive.has(p.ppid) };
}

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
  const script = [
    '$os=Get-CimInstance Win32_OperatingSystem',
    '$p=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,PrivatePageCount',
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
  const out = runMeasure('ps', ['-axo', 'pid=,ppid=,rss=,command='], MEASURE_TIMEOUT_MS, deadline);
  const procs = out.trim().split('\n').map((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    return m && { pid: +m[1], ppid: +m[2], name: m[4].split(' ')[0].split('/').pop(), cmd: m[4], bytes: +m[3] * 1024 };
  }).filter(Boolean);
  // A process whose parent died is re-parented to launchd (pid 1).
  return { kind: 'available RAM (macOS)', total, free, procs, isOrphan: (p) => p.ppid === 1 };
}

const gb = (b) => Math.round((b / GB) * 10) / 10;
const brief = (p) => ({ pid: p.pid, name: p.name, mb: Math.round(p.bytes / 2 ** 20), cmd: p.cmd.replace(/\s+/g, ' ').slice(0, 140) });

// Pure selection, exported so tests can feed a fake snapshot.
export function selectOrphans(snapshot, selfPid = process.pid) {
  return snapshot.procs.filter((p) => p.pid !== selfPid && snapshot.isOrphan(p) && TOOL.test(p.name));
}

// Throws a "measurement error" when a command fails or times out, the budget (deadline, absolute ms) is spent,
// or the reading is implausible.
export function measure(needGb = 6, deadline = Infinity) {
  const s = validateSnapshot(process.platform === 'win32' ? windowsSnapshot(deadline) : macSnapshot(deadline));
  const top = [...s.procs].sort((a, b) => b.bytes - a.bytes).slice(0, 8);
  return {
    ok: s.free >= needGb * GB,
    measure: s.kind,
    freeGb: gb(s.free),
    totalGb: gb(s.total),
    needGb,
    orphans: selectOrphans(s).map(brief),
    top: top.map(brief),
  };
}

// Kills the given orphans, then waits for the system to release their memory. Stops as soon as the budget
// (deadline, absolute ms) is spent. Returns the processes it killed.
export async function killOrphans(orphans, deadline = Infinity) {
  if (process.env.KAIZEN_MEMCHECK_DRY === '1') return [];
  const killed = [];
  for (const o of orphans) {
    const timeout = Math.min(MEASURE_TIMEOUT_MS, deadline - Date.now());
    if (timeout <= 0) break;
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/F', '/T', '/PID', String(o.pid)], { stdio: 'ignore', timeout });
      else process.kill(o.pid, 'SIGKILL');
      killed.push(o);
    } catch { /* already gone or not allowed: not counted as killed */ }
  }
  const wait = Math.min(1500, deadline - Date.now());
  if (killed.length && wait > 0) await new Promise((r) => setTimeout(r, wait));
  return killed;
}

function parseArgs(argv) {
  const opts = { need: 6, kill: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--kill-orphans') opts.kill = true;
    else if (argv[i] === '--need' && /^\d+(\.\d+)?$/.test(argv[i + 1] ?? '')) opts.need = Number(argv[++i]);
    else return null;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts) {
    console.error('usage: node memcheck.mjs [--need <GB>] [--kill-orphans]');
    return 1;
  }
  let r = measure(opts.need);
  const before = r.freeGb;
  let killed = [];
  if (opts.kill && r.orphans.length) {
    killed = await killOrphans(r.orphans);
    if (killed.length) r = measure(opts.need);
  }
  console.log(`${r.ok ? 'OK' : 'LOW'}: ${r.freeGb} GB free of ${r.totalGb} GB (${r.measure}); next task needs ${opts.need} GB`);
  if (killed.length) console.log(`killed ${killed.length} orphan(s), freed ~${Math.round((r.freeGb - before) * 10) / 10} GB: ${killed.map((k) => `${k.pid} ${k.name}`).join(', ')}`);
  if (r.orphans.length) {
    console.log(`orphan candidates (${r.orphans.length})${opts.kill ? '' : ', rerun with --kill-orphans to kill them'}:`);
    for (const o of r.orphans) console.log(`  ${o.pid} ${o.name} ${o.mb} MB ${o.cmd}`);
  } else console.log('orphan candidates: none');
  console.log('top processes by private memory:');
  for (const t of r.top) console.log(`  ${String(t.pid).padStart(6)} ${t.name.padEnd(24)} ${String(t.mb).padStart(6)} MB  ${t.cmd.slice(0, 80)}`);
  return r.ok ? 0 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => process.exit(code), (e) => {
    console.error(`memcheck failed: ${e.message}`);
    process.exit(1);
  });
}
