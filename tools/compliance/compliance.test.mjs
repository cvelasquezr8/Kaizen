import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tool = fileURLToPath(new URL('./compliance.mjs', import.meta.url));
const fallbackScript = fileURLToPath(new URL('../memory-fallback/memory-fallback.mjs', import.meta.url));
const ITEM = '001 - Sample';

const run = (args, env = {}) => {
  const base = { ...process.env };
  for (const k of ['KAIZEN_ROOT', 'KAIZEN_MEMORY_PROJECT', 'KAIZEN_ENGRAM_BIN', 'KAIZEN_MEMORY_DIR']) delete base[k];
  return spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', env: { ...base, ...env } });
};
const outLines = (r) => r.stdout.split(/\r?\n/).filter(Boolean);

const T = '2026-12-01T00:00:00.000Z';
const ledgerRow = {
  task: (id, type = 'tool') => ({ kind: 'task', time: T, task: id, type, estimate: { activeMs: 1, wallMs: 2, tokens: 3, costUsd: 4 } }),
  tdd: (id) => ({ kind: 'tdd', time: T, task: id, red: 'yes', green: 'yes', tests_added: 1 }),
  audit: (id) => ({ kind: 'audit', time: T, task: id, round: 1, auditor: 'validator', reported: 1, unique: 1, confirmed: 0, refuted: 0, unproven: 0 }),
  codex: (id) => ({ kind: 'codex', time: T, task: id, round: 1, log: 'x.log', tokens: 1 }),
  close: (id) => ({ kind: 'close', time: T, task: id }),
};
const everyRow = (id, type) => ['task', 'tdd', 'audit', 'codex', 'close'].map((k) => ledgerRow[k](id, type));

const taskRow = (id, { state = 'done', validator = '`npm test`', updated = '2026-12-01' } = {}) => `| ${id} Name | ${state} | ${validator} | | ${updated} |`;
const statusOf = (...rows) => ['# Status', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');
const readmeOf = (updated) => ['# Sample', '', 'Status: active', `Updated: ${updated}`, ''].join('\n');

// A stub Kaizen root holding the two check scripts; each exits with the given code (null: script absent).
// fallback: true also puts a copy of the memory fallback script where the tool looks for it.
function stubRoot(t, { audit = 0, lessons = 0, fallback = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-compliance-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, code) => {
    if (code === null) return;
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), `console.log('stub check'); process.exit(${code});\n`);
  };
  put('skills/table-audit/check-audit.mjs', audit);
  put('checks/check-lessons.mjs', lessons);
  if (fallback) {
    fs.mkdirSync(path.join(root, 'tools', 'memory-fallback'), { recursive: true });
    fs.copyFileSync(fallbackScript, path.join(root, 'tools', 'memory-fallback', 'memory-fallback.mjs'));
  }
  return root;
}

// An item folder named like a real one. Every artifact of a compliant close is there unless the option removes it.
function world(t, { rows = [taskRow('T1')], ledger = everyRow('T1'), reports = ['T1-validator.md', 'T1-codex.md'], legacy = [], readme = readmeOf('2026-12-01'), checks } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-compliance-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, ITEM);
  fs.mkdirSync(path.join(dir, 'audits'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'metrics'));
  fs.writeFileSync(path.join(dir, 'STATUS.md'), statusOf(...rows));
  if (readme !== null) fs.writeFileSync(path.join(dir, '00-README.md'), readme);
  fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), ledger.map((x) => JSON.stringify(x)).join('\n') + '\n');
  for (const r of reports) fs.writeFileSync(path.join(dir, 'audits', r), 'ok');
  for (const r of legacy) fs.writeFileSync(path.join(dir, r), 'ok');
  return { dir, base, root: stubRoot(t, checks) };
}
const check = (w, extra = [], env = {}) => run([w.dir, '--no-memory', '--kaizen-root', w.root, ...extra], env);

// S1 examples
test('a task with every artifact prints PASS and COMPLIANCE OK, exit 0', (t) => {
  const r = check(world(t));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(outLines(r), ['PASS T1', `COMPLIANCE OK ${ITEM}: 1 tasks`]);
});

test('a task without its codex row prints the gap and exits 1', (t) => {
  const r = check(world(t, { ledger: everyRow('T1').filter((x) => x.kind !== 'codex') }));
  assert.equal(r.status, 1);
  assert.deepEqual(outLines(r), ['GAP T1 ledger: no codex row', `COMPLIANCE FAIL ${ITEM}: 1 tasks, 1 gaps`]);
});

test('`codex: n/a` in the Validator cell exempts the codex row', (t) => {
  const w = world(t, { rows: [taskRow('T1', { validator: '`npm test` codex: n/a' })], ledger: everyRow('T1').filter((x) => x.kind !== 'codex') });
  const r = check(w);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(outLines(r)[0], 'PASS T1');
});

test('each ledger kind that is missing is its own gap line', (t) => {
  for (const kind of ['task', 'tdd', 'audit', 'close']) {
    const r = check(world(t, { ledger: everyRow('T1').filter((x) => x.kind !== kind) }));
    assert.equal(r.status, 1, kind);
    assert.ok(outLines(r).includes(`GAP T1 ledger: no ${kind} row`), `${kind}: ${r.stdout}`);
  }
});

test('a task row without an estimate object is a ledger gap', (t) => {
  const noEstimate = { kind: 'task', time: T, task: 'T1', type: 'tool' };
  const r = check(world(t, { ledger: [noEstimate, ...everyRow('T1').filter((x) => x.kind !== 'task')] }));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^GAP T1 ledger: .*estimate/m);
});

test('a doc/method task needs no tdd row, a tool task does', (t) => {
  const noTdd = (type) => everyRow('T1', type).filter((x) => x.kind !== 'tdd');
  assert.equal(check(world(t, { ledger: noTdd('doc/method') })).status, 0);
  assert.equal(check(world(t, { ledger: noTdd('tool') })).status, 1);
});

test('`tdd: n/a` in the Validator cell exempts the tdd row', (t) => {
  const w = world(t, { rows: [taskRow('T1', { validator: '`npm test` tdd: n/a' })], ledger: everyRow('T1').filter((x) => x.kind !== 'tdd') });
  assert.equal(check(w).status, 0);
});

test('`audit: n/a` exempts the reports, the audit row and the codex row but not task and close', (t) => {
  const exempt = { rows: [taskRow('T1', { validator: '`npm test` audit: n/a' })], reports: [] };
  const ok = world(t, { ...exempt, ledger: [ledgerRow.task('T1'), ledgerRow.tdd('T1'), ledgerRow.close('T1')] });
  assert.equal(check(ok).status, 0, check(ok).stdout);
  const noClose = check(world(t, { ...exempt, ledger: [ledgerRow.task('T1'), ledgerRow.tdd('T1')] }));
  assert.equal(noClose.status, 1);
  assert.ok(outLines(noClose).includes('GAP T1 ledger: no close row'));
});

test('a Validator cell without a backtick-quoted command is a validator gap', (t) => {
  const r = check(world(t, { rows: [taskRow('T1', { validator: 'run the tests' })] }));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^GAP T1 validator: /m);
});

test('`codex: n/a` also exempts the codex report, and without the marker that report is a gap', (t) => {
  const noCodex = everyRow('T1').filter((x) => x.kind !== 'codex');
  const exempt = check(world(t, { rows: [taskRow('T1', { validator: '`npm test` codex: n/a' })], ledger: noCodex, reports: ['T1-validator.md'] }));
  assert.equal(exempt.status, 0, exempt.stdout);
  const plain = check(world(t, { ledger: noCodex, reports: ['T1-validator.md'] }));
  assert.equal(plain.status, 1);
  assert.match(plain.stdout, /^GAP T1 reports: .*audits\/T1-codex\.md/m);
});

test('missing audit reports are a reports gap per file', (t) => {
  const r = check(world(t, { reports: ['T1-validator.md'] }));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^GAP T1 reports: .*audits\/T1-codex\.md/m);
  assert.doesNotMatch(r.stdout, /T1-validator\.md/);
});

// Boundaries
test('a legacy root report whose id list holds the id counts for each id in it', (t) => {
  const w = world(t, {
    rows: [taskRow('T17'), taskRow('T21'), taskRow('T2')],
    ledger: [...everyRow('T17'), ...everyRow('T21'), ...everyRow('T2')],
    reports: ['T2-validator.md', 'T2-codex.md'],
    legacy: ['audits-T21-T17-validator.md', 'audits-T21-T17-codex.md'],
  });
  const r = check(w);
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(outLines(r).slice(0, 3), ['PASS T17', 'PASS T21', 'PASS T2']);
});

test('a legacy report for a longer id does not count for its prefix, and ids with a dash match whole', (t) => {
  const r = check(world(t, { reports: [], legacy: ['audits-T10-validator.md', 'audits-T10-codex.md'] }));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^GAP T1 reports: /m);
  const dashed = world(t, {
    rows: [taskRow('A5b-5')],
    ledger: everyRow('A5b-5'),
    reports: [],
    legacy: ['audits-A5b-5-validator.md', 'audits-A5b-5-codex.md'],
  });
  assert.equal(check(dashed).status, 0, check(dashed).stdout);
});

test('--last 1 on two done rows with the same date takes the later board row', (t) => {
  const w = world(t, { rows: [taskRow('T1'), taskRow('T2')], ledger: everyRow('T2'), reports: ['T2-validator.md', 'T2-codex.md'] });
  const r = check(w, ['--last', '1']);
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(outLines(r), ['PASS T2', `COMPLIANCE OK ${ITEM}: 1 tasks`]);
});

test('--last N takes the latest Updated dates, whatever the board order', (t) => {
  const w = world(t, {
    rows: [taskRow('T1', { updated: '2026-12-05' }), taskRow('T2', { updated: '2026-12-01' }), taskRow('T3', { state: 'pending', updated: '2026-12-09' })],
    ledger: everyRow('T1'),
    reports: ['T1-validator.md', 'T1-codex.md'],
    readme: readmeOf('2026-12-05'),
  });
  const r = check(w, ['--last', '1']);
  assert.deepEqual(outLines(r), ['PASS T1', `COMPLIANCE OK ${ITEM}: 1 tasks`]);
});

test('--task checks only the named done tasks, and without it every done row is checked', (t) => {
  const w = world(t, { rows: [taskRow('T1'), taskRow('T2')], ledger: everyRow('T1'), reports: ['T1-validator.md', 'T1-codex.md'] });
  assert.deepEqual(outLines(check(w, ['--task', 'T1'])), ['PASS T1', `COMPLIANCE OK ${ITEM}: 1 tasks`]);
  const all = check(w);
  assert.equal(all.status, 1);
  assert.match(all.stdout, /^PASS T1$/m);
  assert.match(all.stdout, /^GAP T2 /m);
  assert.match(all.stdout.trimEnd().split(/\r?\n/).at(-1), new RegExp(`^COMPLIANCE FAIL ${ITEM}: 2 tasks, \\d+ gaps$`));
});

test('rows that are not done are never checked', (t) => {
  const r = check(world(t, { rows: [taskRow('T1'), taskRow('T2', { state: 'pending' }), taskRow('T3', { state: 'blocked' })] }));
  assert.deepEqual(outLines(r), ['PASS T1', `COMPLIANCE OK ${ITEM}: 1 tasks`]);
});

// Errors
test('usage errors exit 2: --last 0, --last not a number, unknown option, unknown --task id, missing STATUS.md', (t) => {
  const w = world(t);
  for (const extra of [['--last', '0'], ['--last', 'abc'], ['--last', '1.5'], ['--bogus'], ['--task', 'T99']]) {
    const r = check(w, extra);
    assert.equal(r.status, 2, extra.join(' '));
    assert.ok(r.stderr.trim(), extra.join(' '));
  }
  fs.rmSync(path.join(w.dir, 'STATUS.md'));
  assert.equal(check(w).status, 2);
});

// Item checks
test('README Updated that differs from the latest done date is a readme gap, an equal one is not', (t) => {
  const stale = check(world(t, { readme: readmeOf('2026-11-01') }));
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /^GAP item readme: /m);
  assert.doesNotMatch(check(world(t)).stdout, /GAP item/);
});

test('the check scripts decide the audit-table and lessons gaps by exit code', (t) => {
  const bad = check(world(t, { checks: { audit: 1, lessons: 1 } }));
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^GAP item audit-table: /m);
  assert.match(bad.stdout, /^GAP item lessons: /m);
  assert.doesNotMatch(check(world(t, { checks: { audit: 1, lessons: 0 } })).stdout, /GAP item lessons/);
});

test('in the tool a check script that is not found is a gap, not a skip', (t) => {
  const r = check(world(t, { checks: { audit: null, lessons: null } }));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^GAP item audit-table: .*check-audit\.mjs not found$/m);
  assert.match(r.stdout, /^GAP item lessons: .*check-lessons\.mjs not found$/m);
});

test('the Kaizen root comes from --kaizen-root, else KAIZEN_ROOT, else two folders above the tool', (t) => {
  const w = world(t, { checks: { audit: 1, lessons: 1 } });
  const viaEnv = run([w.dir, '--no-memory'], { KAIZEN_ROOT: w.root });
  assert.match(viaEnv.stdout, /^GAP item audit-table: .*(?<!not found)$/m);
  // The real scripts of this clone are found by default: the fixture has no AUDIT.md, so the real check fails.
  const byDefault = run([w.dir, '--no-memory']);
  assert.match(byDefault.stdout, /^GAP item audit-table: /m);
  assert.doesNotMatch(byDefault.stdout, /not found/);
});

test('--sync-readme brings the README to the last close date before the checks run', (t) => {
  const w = world(t, { readme: readmeOf('2026-11-01') });
  const r = check(w, ['--sync-readme']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(fs.readFileSync(path.join(w.dir, '00-README.md'), 'utf8'), /^Updated: 2026-12-01$/m);
  assert.doesNotMatch(r.stdout, /GAP item readme/);
});

// Memory
function engramStub(t, titles, sleepMs = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-compliance-engram-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'engram.mjs');
  const argsFile = path.join(dir, 'args.txt');
  const lines = titles.map((title, i) => `[${i + 1}] #${100 + i} (decision) \u2014 ${title}`);
  fs.writeFileSync(bin, `import fs from 'node:fs';\nif (${sleepMs}) await new Promise((r) => setTimeout(r, ${sleepMs}));\nfs.appendFileSync(${JSON.stringify(argsFile)}, process.argv.slice(2).join(' ') + '\\n');\nprocess.stdout.write(${JSON.stringify(lines.join('\n') + '\n')});\n`);
  return { bin, argsFile };
}
const memoryRun = (w, env, extra = ['--memory-project', 'workspace']) => run([w.dir, '--kaizen-root', w.root, ...extra], env);

test('memory: a stub Engram result whose title holds the id passes, and the call carries the id, project and limit', (t) => {
  const stub = engramStub(t, ['001 T1 closed: all validated']);
  const r = memoryRun(world(t), { KAIZEN_ENGRAM_BIN: stub.bin });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(stub.argsFile, 'utf8').trim(), 'search T1 --project workspace --limit 10');
});

test('memory: no result, or a title that holds only a longer id, is a memory gap', (t) => {
  for (const titles of [[], ['001 T10 closed', 'notes about XT1 and T1b']]) {
    const r = memoryRun(world(t), { KAIZEN_ENGRAM_BIN: engramStub(t, titles).bin });
    assert.equal(r.status, 1, JSON.stringify(titles));
    assert.match(r.stdout, /^GAP T1 memory: /m);
  }
});

test('memory: with no Engram binary the memory fallback store is searched', (t) => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-compliance-store-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  const env = { KAIZEN_ENGRAM_BIN: path.join(store, 'no-such-engram.mjs'), KAIZEN_MEMORY_DIR: store };
  const w = world(t, { checks: { fallback: true } });
  assert.match(memoryRun(w, env).stdout, /^GAP T1 memory: /m);
  const save = spawnSync(process.execPath, [fallbackScript, 'save', '--project', 'workspace', '--title', '001 T1 closed', '--type', 'decision', '--content', 'validated'], { encoding: 'utf8', env: { ...process.env, KAIZEN_MEMORY_DIR: store } });
  assert.equal(save.status, 0, save.stderr);
  const r = memoryRun(w, env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('memory: an Engram call that exceeds KAIZEN_ENGRAM_TIMEOUT_MS is a gap that says it timed out', (t) => {
  const r = memoryRun(world(t), { KAIZEN_ENGRAM_BIN: engramStub(t, ['001 T1 closed'], 5000).bin, KAIZEN_ENGRAM_TIMEOUT_MS: '500' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^GAP T1 memory: .*timed out/m);
});

test('memory: no Engram binary and no fallback script under the Kaizen root is a gap, never a crash', (t) => {
  const missing = path.join(os.tmpdir(), 'kaizen-compliance-no-such-engram.mjs');
  const r = memoryRun(world(t), { KAIZEN_ENGRAM_BIN: missing });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^GAP T1 memory: memory save not provable/m);
});

test('memory: without a project the save is not provable, the project may come from the environment, and --no-memory skips the check', (t) => {
  const stub = engramStub(t, ['001 T1 closed']);
  const w = world(t);
  const none = memoryRun(w, { KAIZEN_ENGRAM_BIN: stub.bin }, []);
  assert.equal(none.status, 1);
  assert.match(none.stdout, /^GAP T1 memory: memory save not provable \(no memory project\)$/m);
  assert.equal(memoryRun(w, { KAIZEN_ENGRAM_BIN: stub.bin, KAIZEN_MEMORY_PROJECT: 'workspace' }, []).status, 0);
  assert.equal(check(w).status, 0);
});

test('F1 a done row whose Updated cell is not a date ranks oldest for --last and is an item board gap', (t) => {
  // An unescaped pipe in the Validator cell shifts the cells: the Updated column then holds an empty cell.
  const shifted = '| T2 Name | done | `a | b` | | 2026-12-09 |';
  const w = world(t, { rows: [taskRow('T1'), shifted], ledger: [...everyRow('T1'), ...everyRow('T2')], reports: ['T1-validator.md', 'T1-codex.md', 'T2-validator.md', 'T2-codex.md'] });
  const r = check(w, ['--last', '1']);
  assert.deepEqual(outLines(r), ['PASS T1', 'GAP item board: T2 Updated cell is not a date (6 cells, expected 5)', `COMPLIANCE FAIL ${ITEM}: 1 tasks, 1 gaps`]);
  const same = world(t, { rows: [taskRow('T1'), taskRow('T3', { updated: 'soon' })], ledger: [...everyRow('T1'), ...everyRow('T3')], reports: ['T1-validator.md', 'T1-codex.md', 'T3-validator.md', 'T3-codex.md'] });
  assert.ok(outLines(check(same)).includes('GAP item board: T3 Updated cell is not a date'));
});

test('F3 a legacy report counts only for ids that are whole dash-separated parts', (t) => {
  const only = (rows, legacy) => check(world(t, { rows: rows.map((id) => taskRow(id)), ledger: rows.flatMap((id) => everyRow(id)), reports: [], legacy }));
  assert.equal(only(['T7b'], ['audits-T7b-1-validator.md', 'audits-T7b-1-codex.md']).status, 1);
  assert.equal(only(['T7b'], ['audits-T7b-a-validator.md', 'audits-T7b-a-codex.md']).status, 1);
  assert.equal(only(['T7b-1'], ['audits-T7b-1-validator.md', 'audits-T7b-1-codex.md']).status, 0);
  const both = only(['T21', 'T17'], ['audits-T21-T17-validator.md', 'audits-T21-T17-codex.md']);
  assert.equal(both.status, 0, both.stdout);
});

test('F5 a malformed ledger line is one item gap that names its line', (t) => {
  const w = world(t);
  fs.appendFileSync(path.join(w.dir, 'metrics', 'ledger.jsonl'), 'not json\n');
  const r = check(w);
  assert.equal(r.status, 1);
  assert.deepEqual(outLines(r), ['PASS T1', 'GAP item ledger: 1 malformed ledger line(s), first at line 6', `COMPLIANCE FAIL ${ITEM}: 1 tasks, 1 gaps`]);
});

test('F6 a State that is not exactly done is not a closed task', (t) => {
  const r = check(world(t, { rows: [taskRow('T1', { state: 'Done' })] }));
  assert.equal(r.status, 0, r.stdout);
  assert.equal(outLines(r).at(-1), `COMPLIANCE OK ${ITEM}: 0 tasks`);
});

test('F8 a bad --task id is refused before --sync-readme writes anything', (t) => {
  const w = world(t, { readme: readmeOf('2026-11-01') });
  const before = fs.readFileSync(path.join(w.dir, '00-README.md'));
  const r = check(w, ['--sync-readme', '--task', 'T99']);
  assert.equal(r.status, 2);
  assert.ok(fs.readFileSync(path.join(w.dir, '00-README.md')).equals(before));
});

test('F9 a dash-joined id in a memory title matches each id of the list, not a longer one', (t) => {
  const two = world(t, { rows: [taskRow('T21'), taskRow('T17')], ledger: [...everyRow('T21'), ...everyRow('T17')], reports: ['T21-validator.md', 'T21-codex.md', 'T17-validator.md', 'T17-codex.md'] });
  const ok = memoryRun(two, { KAIZEN_ENGRAM_BIN: engramStub(t, ['001 T21-T17 closed']).bin });
  assert.equal(ok.status, 0, ok.stdout);
  const child = world(t, { rows: [taskRow('A5b')], ledger: everyRow('A5b'), reports: ['A5b-validator.md', 'A5b-codex.md'] });
  assert.match(memoryRun(child, { KAIZEN_ENGRAM_BIN: engramStub(t, ['001 A5b-5 done']).bin }).stdout, /^GAP A5b memory: /m);
  const longer = world(t, { rows: [taskRow('T4')], ledger: everyRow('T4'), reports: ['T4-validator.md', 'T4-codex.md'] });
  assert.match(memoryRun(longer, { KAIZEN_ENGRAM_BIN: engramStub(t, ['001 T4a closed']).bin }).stdout, /^GAP T4 memory: /m);
});

test('F10 a marker inside a longer word is not a marker, one after punctuation is', (t) => {
  const noAudit = check(world(t, { rows: [taskRow('T1', { validator: '`npm test` table-audit: n/a' })], ledger: [ledgerRow.task('T1'), ledgerRow.tdd('T1'), ledgerRow.close('T1')], reports: [] }));
  assert.equal(noAudit.status, 1);
  assert.match(noAudit.stdout, /^GAP T1 reports: /m);
  const noCodex = check(world(t, { rows: [taskRow('T1', { validator: '`npm test` codex-audit: n/a' })], ledger: everyRow('T1').filter((x) => x.kind !== 'codex') }));
  assert.ok(outLines(noCodex).includes('GAP T1 ledger: no codex row'), noCodex.stdout);
  const exempt = check(world(t, { rows: [taskRow('T1', { validator: '`npm test` (audit: n/a)' })], ledger: [ledgerRow.task('T1'), ledgerRow.tdd('T1'), ledgerRow.close('T1')], reports: [] }));
  assert.equal(exempt.status, 0, exempt.stdout);
});

test('F12 the files of this tool carry no internal task ids', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const files = ['tools/compliance/compliance.mjs', 'tools/compliance/compliance.test.mjs', 'tools/compliance/readme-status.mjs', 'tools/compliance/readme-status.test.mjs', 'tools/compliance/README.md', 'hooks/task-close-check/task-close-check.mjs', 'hooks/task-close-check/task-close-check.test.mjs', 'hooks/task-close-check/README.md'];
  for (const f of files) assert.deepEqual(fs.readFileSync(path.join(root, f), 'utf8').match(/\b[NR]\d+[a-z]?\b/g) ?? [], [], f);
});

test('F7 the readme check reads only the Updated line of the header', (t) => {
  const body = ['# Sample', '', 'Status: active', '', '## Notes', 'Updated: 2026-12-01', ''].join('\n');
  const r = check(world(t, { readme: body }));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^GAP item readme: /m);
});
