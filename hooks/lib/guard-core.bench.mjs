// Cold-start benchmark of the guard core: runs a minimal guard 20 times, each in a fresh node process, and prints the
// p95 wall time. Exit 0 when p95 < 400 ms, else 1. It lives outside the default test run because other test processes
// inflate cold-start time; run it alone.
//   node hooks/lib/guard-core.bench.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RUNS = 20;
const LIMIT_MS = 400;
const core = pathToFileURL(fileURLToPath(new URL('./guard-core.mjs', import.meta.url))).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-guard-bench-'));
try {
  const guard = path.join(dir, 'bench-guard.mjs');
  fs.writeFileSync(guard, `import { runGuard } from ${JSON.stringify(core)};\nrunGuard({ name: 'bench-guard', rules: [{ name: 'never', check: () => null }] });\n`);
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'bench', cwd: dir, tool_name: 'Bash', tool_input: { command: 'ls -la' } });
  const env = { ...process.env, KAIZEN_GUARD_HOME: path.join(dir, 'home') };
  const times = [];
  for (let i = 0; i < RUNS; i++) {
    const start = process.hrtime.bigint();
    const r = spawnSync(process.execPath, [guard], { input, env });
    times.push(Number(process.hrtime.bigint() - start) / 1e6);
    if (r.status !== 0) { console.error(`bench guard exited ${r.status}: ${r.stderr}`); process.exitCode = 1; break; }
  }
  if (process.exitCode !== 1) {
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(0.95 * RUNS) - 1];
    console.log(`p95 ${p95.toFixed(0)} ms (p50 ${times[RUNS / 2 - 1].toFixed(0)} ms, max ${times[RUNS - 1].toFixed(0)} ms, ${RUNS} cold starts, limit ${LIMIT_MS} ms)`);
    process.exitCode = p95 < LIMIT_MS ? 0 : 1;
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
