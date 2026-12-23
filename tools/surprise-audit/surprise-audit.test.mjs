import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG, readRule, mulberry32, nextTime, pick, parseBoard } from './surprise-audit.mjs';

const script = fileURLToPath(new URL('./surprise-audit.mjs', import.meta.url));
const kaizen = path.resolve(path.dirname(script), '..', '..');

// Fake codex: writes FAKE_OUT to the -o file and behaves by FAKE_MODE (ok, quota, crash, sleep). The codex-audit
// wrapper runs a .mjs KAIZEN_CODEX_BIN with the current node, so the real wrapper sits between the tool and the fake.
const FAKE = [
  "import fs from 'node:fs';",
  "const a = process.argv.slice(2);",
  "fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\\n');",
  "const mode = process.env.FAKE_MODE;",
  "if (mode === 'quota') { console.error(\"ERROR: You've hit your usage limit.\"); process.exit(1); }",
  "if (mode === 'crash') { console.error('ERROR: network down'); process.exit(7); }",
  "if (mode === 'sleep') { fs.writeFileSync(process.env.FAKE_PIDFILE, String(process.pid)); setTimeout(() => process.exit(0), 20000); }",
  "else {",
  "  let brief = ''; try { brief = fs.readFileSync(0, 'utf8'); } catch {}",
  "  const out = process.env.FAKE_OUT === 'AUTO_PASS' || process.env.FAKE_OUT === 'AUTO_FAIL' ? answerFor(brief, process.env.FAKE_OUT === 'AUTO_FAIL') : process.env.FAKE_OUT;",
  "  fs.writeFileSync(a[a.indexOf('-o') + 1], out); console.error('tokens used\\n100'); process.exit(0);",
  "}",
].join('\n');

// A complete answer for the brief's own checks: one CHECK line per numbered check, the last one FAIL when asked.
function answerFor(brief, fail = false) {
  const n = ((/## Checks\n([\s\S]*?)\n## /.exec(brief.replace(/\r/g, '')) ?? ['', ''])[1].match(/^\d+\. /gm) ?? []).length;
  const lines = Array.from({ length: n }, (_, i) => `CHECK ${i + 1}: ${fail && i === n - 1 ? 'FAIL' : 'PASS'} - STATUS.md:${i + 3} evidence`);
  return `${lines.join('\n')}\nVERDICT: ${fail ? 'FAIL' : 'PASS'}\n`;
}
const FAKE_WITH_ANSWER = `${FAKE}\n${answerFor.toString()}\n`;
const PASS_OUT = 'AUTO_PASS';
const FAIL_OUT = 'AUTO_FAIL';

let tmp;
let fake;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'surprise-audit-test-'));
  fake = path.join(tmp, 'fake-codex.mjs');
  fs.writeFileSync(fake, FAKE_WITH_ANSWER);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
// Items root: Alpha has 12 done rows (T1 oldest .. T12 newest) and one pending row; Beta has no done row;
// items-resolved holds a done row that must never be picked.
function makeRoot() {
  const root = path.join(tmp, `root-${++n}`);
  const board = (rows) => ['# Board', '', '| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...rows, ''].join('\n');
  const alpha = Array.from({ length: 12 }, (_, i) => `| T${i + 1} Task ${i + 1} | done | \`node a.mjs \\| grep b\` | detail | 2026-01-${String(i + 1).padStart(2, '0')} |`);
  alpha.push('| T13 Later task | pending | | detail | 2026-01-20 |');
  for (const [dir, rows] of [['100 - Alpha', alpha], ['101 - Beta', ['| B1 Open task | pending | | d | 2026-01-05 |']], ['items-resolved/102 - Old', ['| O1 Old task | done | v | d | 2026-01-30 |']]]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'STATUS.md'), board(rows));
    fs.writeFileSync(path.join(root, dir, 'TODO.md'), '# TODO\n\n## Log\n- 2026-01-12 T12 closed.\n');
  }
  return root;
}

function cli(args, env = {}) {
  const e = { ...process.env, KAIZEN_CODEX_BIN: fake, CODEX_HOME: path.join(tmp, 'home'), FAKE_LOG: path.join(tmp, 'calls.jsonl'), FAKE_MODE: 'ok', FAKE_OUT: PASS_OUT, ...env };
  delete e.KAIZEN_CODEX_SECOND_HOME;
  delete e.KAIZEN_ITEMS_ROOT;
  // An inherited KAIZEN_SECOND_AUDITOR=critic would make the wrapper skip the fake codex (exit 3). Windows env names are
  // case-insensitive, so drop any casing.
  for (const k of Object.keys(e)) if (/^kaizen_second_auditor$/i.test(k)) delete e[k];
  const r = spawnSync(process.execPath, [script, ...args], { env: e, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
// In-process pick for the many-seed loops; the CLI path is covered by pickJson.
const pickFn = (root, seed) => pick({ seed, itemsRoot: root });
const pickJson = (root, extra = []) => JSON.parse(cli(['pick', '--items-root', root, '--json', ...extra]).out);
const alphaDir = (root) => path.join(root, '100 - Alpha');
const surpriseDir = (root) => path.join(alphaDir(root), 'audits', 'surprise');
const reports = (root) => (fs.existsSync(surpriseDir(root)) ? fs.readdirSync(surpriseDir(root)).filter((f) => /^\d{4}-\d\d-\d\d-.+\.md$/.test(f) && !f.endsWith('.brief.md')) : []);
const ledger = (root) => { try { return fs.readFileSync(path.join(alphaDir(root), 'metrics', 'ledger.jsonl'), 'utf8'); } catch { return ''; } };
const runArgs = (root, seed = 7) => ['run', '--items-root', root, '--seed', String(seed), '--date', '2026-02-03'];
function listTree(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out.push(p);
    if (e.isDirectory()) out.push(...listTree(p));
  }
  return out.sort();
}

// --- picker ---
test('picker: same seed gives the same pick and seeds vary the process', () => {
  const root = makeRoot();
  assert.deepEqual(pickJson(root, ['--seed', '42']), pickJson(root, ['--seed', '42']));
  const procs = new Set(Array.from({ length: 30 }, (_, i) => pickFn(root, i + 1).process));
  assert.ok(procs.size >= 5, `only ${procs.size} distinct processes over 30 seeds`);
  assert.equal(pickJson(root, ['--seed', '42']).seed, 42);
});

test('picker: the catalog covers the ten method processes and every rule heading resolves', () => {
  const ids = CATALOG.map((c) => c.id).sort();
  assert.deepEqual(ids, ['audits', 'board-verbatim', 'done-means', 'estimate', 'hooks', 'ledger', 'lessons', 'memory', 'plan-gate', 'tools'].sort());
  for (const c of CATALOG) {
    assert.ok(c.sources.length > 0 && c.checks.length > 0, c.id);
    for (const s of c.sources) assert.ok(readRule(kaizen, s).trim().length > 20, `${c.id}: ${s.file} "${s.heading}"`);
  }
});

test('picker: the plan gate reads the plan judge file and accepts a logged skip for one of its two reasons', () => {
  const gate = CATALOG.find((c) => c.id === 'plan-gate');
  assert.deepEqual(gate.sources.slice(1), [
    { file: 'method/plan-judge.md', heading: 'Plan judge rubric' },
    { file: 'method/plan-judge.md', heading: 'When the plan judge is skipped' },
  ]);
  for (const part of [/90 or more/, /accepted exception/, /Log records `plan judge skipped: <reason>`/, /already CONFIRMED/, /risk tier is low/]) assert.match(gate.checks[1], part);
  assert.match(readRule(kaizen, gate.sources[2]), /plan judge skipped: /);
});

test('picker: resolved items and items without a done row are skipped', () => {
  const root = makeRoot();
  for (let s = 1; s <= 30; s++) assert.equal(pickFn(root, s).item, '100 - Alpha');
  assert.equal(pickJson(root, ['--seed', '1']).item, '100 - Alpha');
});

test('picker: the task comes from the ten newest done rows by Updated', () => {
  const root = makeRoot();
  const seen = new Set(Array.from({ length: 80 }, (_, i) => pickFn(root, i + 100).task));
  for (const t of ['T1', 'T2', 'T13']) assert.ok(!seen.has(t), `${t} was picked`);
  assert.ok(seen.size >= 6, `only ${seen.size} distinct tasks`);
});

test('picker: --item and --task pin the choice', () => {
  const root = makeRoot();
  const p = pickJson(root, ['--seed', '5', '--item', alphaDir(root), '--task', 'T1']);
  assert.equal(p.item, '100 - Alpha');
  assert.equal(p.task, 'T1');
});

test('picker: a --task that is not a done row and a bad --seed exit 2', () => {
  const root = makeRoot();
  const r = cli(['pick', '--items-root', root, '--item', alphaDir(root), '--task', 'T13']);
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /T13/);
  assert.equal(cli(['pick', '--items-root', root, '--seed', '1.5']).code, 2);
  assert.equal(cli(['pick', '--items-root', root, '--seed', 'abc']).code, 2);
});

test('picker: no candidate at all exits 2', () => {
  const root = makeRoot();
  fs.rmSync(alphaDir(root), { recursive: true });
  const r = cli(['pick', '--items-root', root, '--seed', '3']);
  assert.equal(r.code, 2);
  assert.match(r.err, /no closed task/);
});

test('picker: a printed surprise-audit board row keeps its own SA id', () => {
  const [a, b] = parseBoard('| Task | State | V | D | Updated |\n| --- | --- | --- | --- | --- |\n| T1 Real | done | v | d | 2026-12-14 |\n| 🆕 SA-2026-12-15-plan-gate Surprise audit failed: plan-gate on T1 | done | v | d | 2026-12-15 |\n');
  assert.equal(a.id, 'T1');
  assert.equal(b.id, 'SA-2026-12-15-plan-gate');
});

test('picker: a missing rule heading is refused by name', () => {
  assert.throws(() => readRule(kaizen, { file: 'CORE.md', heading: 'No such heading here' }), /No such heading here/);
  assert.throws(() => readRule(kaizen, { file: 'missing-file.md', heading: 'X' }), /missing-file\.md/);
});

// --- run ---
test('run: the brief quotes the rule and the task row, forbids changes and asks for a VERDICT', () => {
  const root = makeRoot();
  const log = path.join(tmp, `calls-${n}.jsonl`);
  const r = cli(runArgs(root), { FAKE_LOG: log });
  assert.equal(r.code, 0, r.err);
  const brief = fs.readdirSync(surpriseDir(root)).find((f) => f.endsWith('.brief.md'));
  const text = fs.readFileSync(path.join(surpriseDir(root), brief), 'utf8');
  const pick = pickJson(root, ['--seed', '7']);
  const entry = CATALOG.find((c) => c.id === pick.process);
  assert.ok(text.includes(readRule(kaizen, entry.sources[0]).trim().split('\n')[0]), 'rule text missing');
  assert.ok(text.includes(`| ${pick.task} `), 'task row missing');
  assert.match(text, /VERDICT: PASS\|FAIL/);
  assert.match(text, /change nothing/i);
  assert.match(text, /seed 7/i);
  const argv = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
  assert.deepEqual(argv.slice(argv.indexOf('-s'), argv.indexOf('-s') + 2), ['-s', 'read-only']);
});

test('run: PASS writes the report and an INDEX row, no ledger row and no board row', () => {
  const root = makeRoot();
  const r = cli(runArgs(root));
  assert.equal(r.code, 0, r.err);
  const [rep] = reports(root);
  assert.match(rep, /^2026-02-03-[a-z-]+\.md$/);
  const text = fs.readFileSync(path.join(surpriseDir(root), rep), 'utf8');
  for (const f of ['Seed', 'Process', 'Rule', 'Task', 'Vendor', 'Invocation', 'Brief', 'Duration', 'Verdict']) assert.match(text, new RegExp(`^\\| ${f} \\|`, 'm'), f);
  assert.match(text, /^\| Verdict \| PASS \|/m);
  assert.match(text, /CHECK 2: PASS/);
  assert.match(fs.readFileSync(path.join(surpriseDir(root), 'INDEX.md'), 'utf8'), new RegExp(`\\| PASS \\| \\[${rep}\\]`));
  assert.equal(ledger(root), '');
  assert.doesNotMatch(r.out, /🆕/);
  const c = cli(['check', surpriseDir(root)]);
  assert.equal(c.code, 0, c.err);
  assert.match(c.out, /SURPRISE REPORTS OK 1/);
});

test('run: FAIL writes the report, an escaped ledger row and a board row, and leaves the board untouched', () => {
  const root = makeRoot();
  const board = fs.readFileSync(path.join(alphaDir(root), 'STATUS.md'));
  const r = cli(runArgs(root), { FAKE_OUT: FAIL_OUT });
  assert.equal(r.code, 4, r.err);
  const [rep] = reports(root);
  assert.match(fs.readFileSync(path.join(surpriseDir(root), rep), 'utf8'), /^\| Verdict \| FAIL \|/m);
  const row = JSON.parse(ledger(root).trim());
  assert.equal(row.kind, 'escaped');
  assert.equal(row.task, pickJson(root, ['--seed', '7']).task);
  assert.ok(row.note.includes(rep), row.note);
  assert.match(r.out, /^\| 🆕 SA-2026-02-03-[a-z-]+ Surprise audit failed: [a-z-]+ on T\d+ \| pending \|/m);
  assert.ok(r.out.includes(`SA-${rep.replace(/\.md$/, '')} `), 'board id names the report');
  assert.deepEqual(fs.readFileSync(path.join(alphaDir(root), 'STATUS.md')), board);
});

test('run: a Codex fallback prints the brief for the validator agent, exits 3 and writes no report', () => {
  const root = makeRoot();
  const r = cli(runArgs(root), { FAKE_MODE: 'quota' });
  assert.equal(r.code, 3, r.err);
  const m = /surprise-audit: FALLBACK validator (.+\.brief\.md)/.exec(r.out);
  assert.ok(m, r.out);
  assert.ok(fs.existsSync(m[1]));
  assert.deepEqual(reports(root), []);
});

test('run: any other Codex failure exits 1 with no report', () => {
  const root = makeRoot();
  const r = cli(runArgs(root), { FAKE_MODE: 'crash' });
  assert.equal(r.code, 1);
  assert.deepEqual(reports(root), []);
  assert.equal(ledger(root), '');
});

test('run: auditor output without a VERDICT line is an ERROR report, exit 1, no ledger row', () => {
  const root = makeRoot();
  const r = cli(runArgs(root), { FAKE_OUT: 'I looked around and it seems fine.\n' });
  assert.equal(r.code, 1);
  const [rep] = reports(root);
  assert.match(fs.readFileSync(path.join(surpriseDir(root), rep), 'utf8'), /^\| Verdict \| ERROR \|/m);
  assert.equal(ledger(root), '');
});

test('run: a Codex call past --timeout-min exits 1 with no report', () => {
  const root = makeRoot();
  const t0 = Date.now();
  const pidFile = path.join(tmp, `pid-${n}.txt`);
  const r = cli([...runArgs(root), '--timeout-min', '0.03'], { FAKE_MODE: 'sleep', FAKE_PIDFILE: pidFile });
  assert.equal(r.code, 1);
  assert.match(r.err, /timeout/i);
  assert.ok(Date.now() - t0 < 15000);
  // The fake Codex is a grandchild (tool -> wrapper -> codex): the whole tree must be gone.
  assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0), /ESRCH/);
  assert.deepEqual(reports(root), []);
});

test('run: report --vendor validator finishes a fallback and a second same-day report gets -2', () => {
  const root = makeRoot();
  const brief = /FALLBACK validator (.+\.brief\.md)/.exec(cli(runArgs(root), { FAKE_MODE: 'quota' }).out)[1];
  const verdict = path.join(tmp, `verdict-${n}.md`);
  fs.writeFileSync(verdict, answerFor(fs.readFileSync(brief, 'utf8')));
  const r = cli(['report', '--brief', brief, '--verdict', verdict, '--vendor', 'validator']);
  assert.equal(r.code, 0, r.err);
  const [rep] = reports(root);
  assert.match(fs.readFileSync(path.join(surpriseDir(root), rep), 'utf8'), /^\| Vendor \| validator/m);
  assert.equal(cli(runArgs(root)).code, 0);
  assert.deepEqual(reports(root).sort(), [rep, rep.replace(/\.md$/, '-2.md')].sort());
  assert.match(cli(['check', surpriseDir(root)]).out, /SURPRISE REPORTS OK 2/);
});

test('run: report refuses a brief that already has its report, so nothing is duplicated or replaced', () => {
  const root = makeRoot();
  const brief = /FALLBACK validator (.+\.brief\.md)/.exec(cli(runArgs(root), { FAKE_MODE: 'quota' }).out)[1];
  const v = path.join(tmp, `verdict-u1-${n}.md`);
  fs.writeFileSync(v, answerFor(fs.readFileSync(brief, 'utf8'), true));
  assert.equal(cli(['report', '--brief', brief, '--verdict', v, '--vendor', 'validator']).code, 4);
  fs.writeFileSync(v, answerFor(fs.readFileSync(brief, 'utf8')));
  const again = cli(['report', '--brief', brief, '--verdict', v, '--vendor', 'validator']);
  assert.equal(again.code, 2, again.err);
  assert.equal(ledger(root).trim().split('\n').length, 1);
  assert.match(fs.readFileSync(path.join(surpriseDir(root), reports(root)[0]), 'utf8'), /^\| Verdict \| FAIL \|/m);
  assert.equal(fs.readFileSync(path.join(surpriseDir(root), 'INDEX.md'), 'utf8').split('\n').filter((l) => l.includes('](')).length, 1);
});

test('run: an invented, incomplete or evidence-less answer is an ERROR, never a PASS', () => {
  for (const out of ['CHECK 99: PASS - invented\nVERDICT: PASS\n', 'CHECK 1: PASS - a:1\nVERDICT: PASS\n', 'CHECK 1: PASS -\nCHECK 2: PASS -\nCHECK 3: PASS -\nVERDICT: PASS\n']) {
    const root = makeRoot();
    const r = cli(runArgs(root), { FAKE_OUT: out });
    assert.equal(r.code, 1, out);
    assert.match(fs.readFileSync(path.join(surpriseDir(root), reports(root)[0]), 'utf8'), /^\| Verdict \| ERROR \|/m, out);
  }
});

test('run: report refuses a brief whose header points outside its folder', () => {
  const root = makeRoot();
  const brief = /FALLBACK validator (.+\.brief\.md)/.exec(cli(runArgs(root), { FAKE_MODE: 'quota' }).out)[1];
  const text = fs.readFileSync(brief, 'utf8');
  const meta = JSON.parse(/^<!-- surprise-audit (\{.*\}) -->/.exec(text)[1]);
  const bad = path.join(surpriseDir(root), '2026-02-03-x.brief.md');
  fs.writeFileSync(bad, text.replace(/^<!-- surprise-audit .* -->/, `<!-- surprise-audit ${JSON.stringify({ ...meta, base: '../../../escaped' })} -->`));
  const v = path.join(tmp, `verdict-u3-${n}.md`);
  fs.writeFileSync(v, answerFor(text));
  assert.equal(cli(['report', '--brief', bad, '--verdict', v, '--vendor', 'validator']).code, 2);
  assert.ok(!fs.existsSync(path.join(root, 'escaped.md')));
  assert.deepEqual(reports(root), []);
});

test('run: check rejects a tampered report and accepts a genuine lowercase answer', () => {
  const root = makeRoot();
  assert.equal(cli(runArgs(root), { FAKE_OUT: FAIL_OUT }).code, 4);
  const [rep] = reports(root);
  const file = path.join(surpriseDir(root), rep);
  const index = path.join(surpriseDir(root), 'INDEX.md');
  const orig = fs.readFileSync(file, 'utf8');
  const origIndex = fs.readFileSync(index, 'utf8');
  const tampered = [
    [orig.replace('| Verdict | FAIL |', '| Verdict | PASS |').replace(/^(- CHECK \d+): FAIL/m, '$1: PASS'), origIndex.replace('| FAIL |', '| PASS |')],
    [orig.replace(/^\| Invocation \| .* \|$/m, '| Invocation | x |'), origIndex],
    [orig, origIndex.replace(/\| \d+ \| ([a-z-]+) \| (T\d+) \|/, '| 999 | $1 | ZZ9 |')],
  ];
  for (const [t, i] of tampered) {
    fs.writeFileSync(file, t);
    fs.writeFileSync(index, i);
    assert.equal(cli(['check', surpriseDir(root)]).code, 1, t.slice(0, 400));
  }
  // A Kaizen clone under a folder with spaces gets a quoted wrapper path: still a genuine report.
  fs.writeFileSync(file, orig.replace(/^(\| Invocation \| node )(\S+codex-audit\.mjs)/m, (m, p, w) => `${p}"${w.replace(/[\\/]tools[\\/]/, ' copy/tools/')}"`));
  fs.writeFileSync(index, origIndex);
  assert.equal(cli(['check', surpriseDir(root)]).code, 0, 'quoted wrapper path');
  const root2 = makeRoot();
  assert.equal(cli(runArgs(root2), { FAKE_OUT: 'Check 1: pass - a:1\nCheck 2: pass - b:2\ncheck 3: fail - c:3\nverdict: fail\n' }).code, 4);
  const c = cli(['check', surpriseDir(root2)]);
  assert.equal(c.code, 0, c.out);
  const root3 = makeRoot();
  assert.equal(cli(runArgs(root3), { FAKE_OUT: 'no verdict here\n' }).code, 1);
  assert.equal(cli(['check', surpriseDir(root3)]).code, 1);
});

// --- trigger ---
test('trigger: next-time stays between one and twenty-four hours ahead with the local offset', () => {
  const now = new Date('2026-03-01T10:00:00Z');
  for (let s = 1; s <= 300; s++) {
    const t = nextTime(mulberry32(s), now).getTime() - now.getTime();
    assert.ok(t >= 3600e3 && t <= 24 * 3600e3, `seed ${s}: ${t}`);
  }
  // A clock with milliseconds: the printed whole-second time must still be at least one hour ahead.
  const odd = new Date('2026-03-01T10:00:00.001Z');
  for (let s = 1; s <= 300; s++) {
    const t = Math.floor(nextTime(mulberry32(s), odd).getTime() / 1000) * 1000 - odd.getTime();
    assert.ok(t >= 3600e3 && t <= 24 * 3600e3, `seed ${s}: ${t}`);
  }
  const r = cli(['next-time', '--seed', '9', '--now', now.toISOString()]);
  assert.equal(r.code, 0, r.err);
  const iso = r.out.trim();
  assert.match(iso, /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[+-][0-9]{2}:[0-9]{2}$/);
  const off = -new Date(iso).getTimezoneOffset();
  assert.ok(iso.endsWith(`${off >= 0 ? '+' : '-'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`));
});

test('trigger: the same seed gives the same time', () => {
  const a = cli(['next-time', '--seed', '11', '--now', '2026-03-01T10:00:00Z']).out;
  assert.equal(cli(['next-time', '--seed', '11', '--now', '2026-03-01T10:00:00Z']).out, a);
  assert.notEqual(cli(['next-time', '--seed', '12', '--now', '2026-03-01T10:00:00Z']).out, a);
});

test('trigger: a bad --now exits 2', () => {
  assert.equal(cli(['next-time', '--now', 'yesterday-ish']).code, 2);
});

// --- sample ---
test('sample: a miss writes nothing and exits 0', () => {
  const root = makeRoot();
  const before = listTree(root);
  const r = cli([...runArgs(root), '--sample', '0.000001']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /surprise-audit: skipped \(sample 0\.000001, draw 0\.\d+\)/);
  assert.deepEqual(listTree(root), before);
});

test('sample: p = 1 always audits', () => {
  const root = makeRoot();
  assert.equal(cli([...runArgs(root), '--sample', '1']).code, 0);
  assert.equal(reports(root).length, 1);
});

test('sample: p outside (0, 1] exits 2', () => {
  const root = makeRoot();
  for (const p of ['0', '-0.5', '1.5', 'half']) assert.equal(cli([...runArgs(root), '--sample', p]).code, 2, p);
  assert.deepEqual(reports(root), []);
});

// --- docs ---
test('docs: the README documents every subcommand of the usage text', () => {
  const usage = cli([]);
  assert.equal(usage.code, 2);
  const cmds = [...usage.err.matchAll(/surprise-audit\.mjs (\S+)/g)].map((m) => m[1]);
  assert.ok(cmds.length >= 5, usage.err);
  const readme = fs.readFileSync(path.join(path.dirname(script), 'README.md'), 'utf8');
  for (const c of cmds) assert.ok(readme.includes(`surprise-audit.mjs ${c}`), c);
  assert.match(readme, /update_scheduled_task/);
});

test('docs: the tools catalog has a surprise-audit row', () => {
  const cat = fs.readFileSync(path.join(kaizen, 'catalog', 'tools.md'), 'utf8');
  assert.match(cat, /^\| `surprise-audit` \|/m);
});
