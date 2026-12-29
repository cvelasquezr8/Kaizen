import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CATALOG, buildBrief, readRule, mulberry32, nextTime, pick, parseBoard } from './surprise-audit.mjs';
import { MAX_BYTES, copyEvidence, planEvidence, taskHistory } from './evidence.mjs';
import { Unreadable } from './sample.mjs';

const script = fileURLToPath(new URL('./surprise-audit.mjs', import.meta.url));
const kaizen = path.resolve(path.dirname(script), '..', '..');

// Fake codex: writes FAKE_OUT to the -o file and behaves by FAKE_MODE (ok, quota, crash, sleep). The codex-audit
// wrapper runs a .mjs KAIZEN_CODEX_BIN with the current node, so the real wrapper sits between the tool and the fake.
const FAKE = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "const a = process.argv.slice(2);",
  // What the auditor finds in the folder it is started in, read while it runs.
  "if (process.env.FAKE_SEEN) { const dir = a[a.indexOf('-C') + 1]; fs.writeFileSync(process.env.FAKE_SEEN, JSON.stringify({ dir, files: treeOf(dir) })); }",
  "fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\\n');",
  "const mode = process.env.FAKE_MODE;",
  "if (mode === 'quota') { console.error(\"ERROR: You've hit your usage limit.\"); process.exit(1); }",
  "if (mode === 'crash') { console.error('ERROR: network down'); process.exit(7); }",
  "if (mode === 'silent') process.exit(0);",
  "if (mode === 'sleep') { fs.writeFileSync(process.env.FAKE_PIDFILE, String(process.pid)); setTimeout(() => process.exit(0), 20000); }",
  "else {",
  "  let brief = ''; try { brief = fs.readFileSync(0, 'utf8'); } catch {}",
  "  const out = /^AUTO_/.test(process.env.FAKE_OUT) ? answerFor(brief, process.env.FAKE_OUT === 'AUTO_FAIL', process.env.FAKE_OUT === 'AUTO_UNREADABLE') : process.env.FAKE_OUT;",
  "  fs.writeFileSync(a[a.indexOf('-o') + 1], out); console.error('tokens used\\n100'); process.exit(0);",
  "}",
].join('\n');

// A complete answer for the brief's own checks: one CHECK line per numbered check, the last one FAIL when asked. With
// unreadable, the first check could not be opened and every other one fails.
function answerFor(brief, fail = false, unreadable = false) {
  const n = ((/## Checks\n([\s\S]*?)\n## /.exec(brief.replace(/\r/g, '')) ?? ['', ''])[1].match(/^\d+\. /gm) ?? []).length;
  const lines = Array.from({ length: n }, (_, i) => `CHECK ${i + 1}: ${fail && i === n - 1 ? 'FAIL' : 'PASS'} - STATUS.md:${i + 3} evidence`);
  if (unreadable) return `${['CHECK 1: UNREADABLE - TODO.md: access denied', ...lines.slice(1).map((l) => l.replace(': PASS', ': FAIL'))].join('\n')}\nVERDICT: FAIL\n`;
  return `${lines.join('\n')}\nVERDICT: ${fail ? 'FAIL' : 'PASS'}\n`;
}
function treeOf(dir, under = '', out = {}) {
  for (const e of fs.readdirSync(path.join(dir, under), { withFileTypes: true })) {
    const rel = under ? `${under}/${e.name}` : e.name;
    if (e.isDirectory()) treeOf(dir, rel, out);
    else out[rel] = fs.statSync(path.join(dir, rel)).size > 100000 ? 'big' : fs.readFileSync(path.join(dir, rel), 'utf8');
  }
  return out;
}
const FAKE_WITH_ANSWER = `${FAKE}\n${answerFor.toString()}\n${treeOf.toString()}\n`;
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
  // A scratch home: a sample writes its schedule result there.
  const user = path.join(tmp, 'user');
  const e = { ...process.env, HOME: user, USERPROFILE: user, KAIZEN_CODEX_BIN: fake, CODEX_HOME: path.join(tmp, 'home'), FAKE_LOG: path.join(tmp, 'calls.jsonl'), FAKE_MODE: 'ok', FAKE_OUT: PASS_OUT, ...env };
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
  for (const part of [/hard gates pass/, /every confirmed cutting finding is fixed/, /blind recheck finds the fixes in place/, /score is advice/, /accepted exception/, /Log records `plan judge skipped: <reason>`/, /already CONFIRMED/, /risk tier is low/]) assert.match(gate.checks[1], part);
  // Approval no longer rests on a score.
  assert.doesNotMatch(gate.checks[1], /90 or more/);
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
test('trigger: office window: next-time lands Monday to Friday from 08:00 up to 17:00 local, at least one hour ahead', () => {
  // Local wall-clock dates (2026-03-01 is a Sunday), so the test holds in any time zone.
  const cases = {
    'Friday 16:59': new Date(2026, 2, 6, 16, 59),
    'Friday 10:00': new Date(2026, 2, 6, 10, 0),
    'Saturday noon': new Date(2026, 2, 7, 12, 0),
    'Sunday 23:00': new Date(2026, 2, 1, 23, 0),
    'Monday 07:00': new Date(2026, 2, 2, 7, 0),
    'Wednesday 10:00': new Date(2026, 2, 4, 10, 0),
    // A clock with milliseconds: the printed whole-second time must still be at least one hour ahead.
    'Wednesday 10:00 and 1 ms': new Date(2026, 2, 4, 10, 0, 0, 1),
  };
  for (const [name, now] of Object.entries(cases)) {
    const days = new Set();
    for (let s = 1; s <= 400; s++) {
      const t = nextTime(mulberry32(s), now);
      const where = `${name}, seed ${s}: ${t}`;
      assert.ok(t.getDay() >= 1 && t.getDay() <= 5, where);
      assert.ok(t.getHours() >= 8 && t.getHours() < 17, where);
      const ahead = Math.floor(t.getTime() / 1000) * 1000 - now.getTime();
      assert.ok(ahead >= 3600e3 && ahead <= 4 * 24 * 3600e3, where);
      days.add(t.getDay());
    }
    // From Friday afternoon, Saturday and Sunday the only window left is Monday's.
    if (/Friday 16|Saturday|Sunday/.test(name)) assert.deepEqual([...days], [1], name);
  }
  // Inside a working week the draw stays within about a day, so the audit keeps a daily rhythm.
  for (let s = 1; s <= 400; s++) assert.ok(nextTime(mulberry32(s), cases['Wednesday 10:00']).getTime() - cases['Wednesday 10:00'].getTime() <= 24 * 3600e3);
  const now = new Date('2026-03-01T10:00:00Z');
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
  assert.match(/^\| `surprise-audit` \|.*$/m.exec(cat)[0], /surprise-audit\.mjs sample/);
});

// --- spot check: the model-free sampler ---
const PROMISE_IDS = ['commit', 'estimate', 'real-time', 'tokens', 'validator-cost', 'findings', 'lesson', 'validator-output', 'tier-audits', 'auditors'];
const headSha = () => spawnSync('git', ['-C', kaizen, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
const day = (i) => `2026-01-${String(((i - 1) % 28) + 1).padStart(2, '0')}`;
// A done row that keeps every promise (odd numbers) or none (even numbers).
function spotRow(i, sha) {
  return i % 2 ? `| G${i} Task ${i} | done | \`node t.mjs\` -> 5 pass 0 fail | commit ${sha} | ${day(i)} |` : `| G${i} Task ${i} | done | | detail | ${day(i)} |`;
}
// A baseline that covers every task of an item: no id was done before it. The rows of G1 carry its ledger row, so every
// fixture that writes the rows of its tasks records it.
const COVERING = { since: '2025-12-01T00:00:00Z', done: {}, open: {}, reopened: {} };
function spotLedger(i) {
  if (i % 2 === 0) return [];
  const time = `${day(i)}T10:00:00.000Z`;
  const task = `G${i}`;
  return [
    ...(i === 1 ? [{ kind: 'baseline', time: COVERING.since, ...COVERING }] : []),
    { kind: 'task', time, task, type: 'tool', estimate: { activeMs: null, wallMs: 600000, tokens: null, costUsd: null } },
    { kind: 'audit', time, task, round: 1, auditor: 'validator', reported: 1, unique: 1, confirmed: 0, refuted: 1, unproven: 0 },
    { kind: 'lesson', time, task, note: 'none' },
    { kind: 'measure', time, task, wallMs: 600000, activeMs: 300000, tokens: 1000, costUsd: 0.5, validatorTokens: 200, validatorCostUsd: 0.1, codexTokens: null, reasons: { codexTokens: 'Codex did not audit' } },
    { kind: 'close', time, task, tier: 'low' },
  ];
}
// Item Gamma: `done` done rows G1..Gn and one pending row; a metrics report newer than every close.
function makeSpotRoot(done = 24, log = ['- 2026-01-12 G12 closed.']) {
  const root = path.join(tmp, `spot-${++n}`);
  const dir = path.join(root, '200 - Gamma');
  fs.mkdirSync(path.join(dir, 'audits'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'metrics'));
  const sha = headSha();
  const ids = Array.from({ length: done }, (_, i) => i + 1);
  const write = () => {
    fs.writeFileSync(path.join(dir, 'STATUS.md'), ['# Board', '', '| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...ids.map((i) => spotRow(i, sha)), '| G999 Later task | pending | | detail | 2026-01-30 |', ''].join('\n'));
    fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), ids.flatMap(spotLedger).map((r) => JSON.stringify(r)).join('\n') + '\n');
    for (const i of ids) if (i % 2) fs.writeFileSync(path.join(dir, 'audits', `G${i}-validator.md`), 'PASS\n');
  };
  write();
  fs.writeFileSync(path.join(dir, 'metrics', 'gate-baseline.json'), `${JSON.stringify(COVERING)}\n`);
  fs.writeFileSync(path.join(dir, 'TODO.md'), ['# TODO', '', '## Log', ...log, ''].join('\n'));
  fs.writeFileSync(path.join(dir, 'METRICS-REPORT.md'), ['# Metrics report', '', '## Per task and round', '| Task | Round |', '| --- | --- |', '', '## Estimate vs actual', '| Task | Type |', '| --- | --- |', '', '## Codex', ''].join('\n'));
  return { root, dir, add: (k) => { for (let j = 0; j < k; j++) ids.push(ids.length + 1); write(); } };
}
const spotArgs = (dir, seed = 5, date = '2026-02-03') => ['sample', '--item', dir, '--seed', String(seed), '--date', date, '--no-history'];
const spotIndex = (dir) => { try { return fs.readFileSync(path.join(dir, 'audits', 'surprise', 'sample-index.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const spotReports = (dir) => (fs.existsSync(path.join(dir, 'audits', 'surprise')) ? fs.readdirSync(path.join(dir, 'audits', 'surprise')).filter((f) => /^SPOT-.+\.md$/.test(f)) : []);
const sampled = (out) => (/ sample=\d+: (.*)$/m.exec(out) ?? ['', ''])[1].trim().split(/\s+/).filter(Boolean);
const percents = (out) => Object.fromEntries([...out.matchAll(/^surprise-audit: promise (\S+) (\d+)\/(\d+) = (\d+)%$/gm)].map((m) => [m[1], { ok: Number(m[2]), of: Number(m[3]), pct: Number(m[4]) }]));

test('spot: sample draw: 3 of every 10 closed tasks, repeatable by its seed, and a dry run writes nothing', () => {
  const { root, dir } = makeSpotRoot(24);
  const before = listTree(root);
  const a = cli([...spotArgs(dir), '--dry-run']);
  assert.ok(a.code === 0 || a.code === 4, a.err);
  assert.match(a.out, /surprise-audit: sample seed=5 item=200 - Gamma population=24 \(fresh 24, returned 0\) sample=7: /);
  const picked = sampled(a.out);
  assert.equal(picked.length, 7);
  assert.equal(new Set(picked).size, 7);
  // Blocks of ten in board order: three from G1-G10, three from G11-G20, one from G21-G24.
  const num = picked.map((t) => Number(t.slice(1)));
  assert.deepEqual([num.filter((x) => x <= 10).length, num.filter((x) => x > 10 && x <= 20).length, num.filter((x) => x > 20).length], [3, 3, 1]);
  assert.deepEqual(sampled(cli([...spotArgs(dir), '--dry-run']).out), picked);
  const others = [6, 7, 8, 9].map((s) => sampled(cli([...spotArgs(dir, s), '--dry-run']).out).join(' '));
  assert.ok(others.some((o) => o !== picked.join(' ')), 'other seeds give other samples');
  assert.deepEqual(listTree(root), before);
  // With no --seed the seed is random and printed, so the run can be replayed.
  const free = cli(['sample', '--item', dir, '--date', '2026-02-03', '--no-history', '--dry-run']);
  assert.match(free.out, /sample seed=\d+ item=/);
});

test('spot: sample draw: fewer than ten closed tasks to draw from is a skip that leaves one index line', () => {
  const { dir } = makeSpotRoot(9);
  const r = cli(spotArgs(dir));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /surprise-audit: sample skipped \(9 closed tasks to draw from, fewer than 10\) item=200 - Gamma/);
  assert.deepEqual(spotReports(dir), []);
  const index = spotIndex(dir);
  assert.equal(index.length, 1);
  assert.deepEqual([index[0].kind, index[0].date, index[0].seed, index[0].drawable], ['skip', '2026-02-03', 5, 9]);
});

test('spot: sample draw: a task already in a draw is not drawn again, and only new closes make the next population', () => {
  const spot = makeSpotRoot(24);
  const first = cli(spotArgs(spot.dir));
  assert.ok(first.code === 0 || first.code === 4, first.err);
  const again = cli(spotArgs(spot.dir, 6, '2026-02-04'));
  assert.match(again.out, /sample skipped \(0 closed tasks to draw from/);
  spot.add(10);
  const next = cli(spotArgs(spot.dir, 7, '2026-02-05'));
  assert.match(next.out, /population=10 \(fresh 10, returned 0\) sample=3: /);
  for (const t of sampled(next.out)) assert.ok(Number(t.slice(1)) > 24, t);
  assert.equal(spotReports(spot.dir).length, 2);
});

test('spot: sample draw: a failed task returns to the draw once its evidence changes, a passed one never does', () => {
  const spot = makeSpotRoot(24);
  const first = cli(spotArgs(spot.dir));
  const failed = sampled(first.out).find((t) => Number(t.slice(1)) % 2 === 0);
  assert.ok(failed, 'the sample holds a task that keeps no promise');
  // Nothing changed: the failed task stays out. Nine new closes alone are under the floor of ten.
  spot.add(9);
  assert.match(cli(spotArgs(spot.dir, 6, '2026-02-04')).out, /sample skipped \(9 closed tasks/);
  // Its fix arrives (a lesson row): it returns, and with the nine new closes the draw has ten tasks.
  fs.appendFileSync(path.join(spot.dir, 'metrics', 'ledger.jsonl'), JSON.stringify({ kind: 'lesson', time: '2026-02-04T09:00:00.000Z', task: failed, note: 'dropped:nothing new' }) + '\n');
  const back = cli(spotArgs(spot.dir, 7, '2026-02-05'));
  assert.match(back.out, /population=10 \(fresh 9, returned 1\)/);
  const run = spotIndex(spot.dir).filter((r) => r.kind === 'run').at(-1);
  assert.ok(run.population.includes(failed));
});

test('spot: sample draw: --since auto reads new closes from 14 days back on the first run, then from the last index line', () => {
  // Rows G1..G24 are dated 2026-01-01..24.
  const spot = makeSpotRoot(24);
  const auto = (date, seed, extra = []) => cli(['sample', '--item', spot.dir, '--seed', String(seed), '--date', date, '--since', 'auto', '--no-history', ...extra]);
  // First run on 2026-01-25: 14 days back is 2026-01-11, so G11..G24.
  const first = auto('2026-01-25', 5);
  assert.match(first.out, /population=14 \(fresh 14, returned 0\)/);
  for (const t of sampled(first.out)) assert.ok(Number(t.slice(1)) >= 11, t);
  // A dry run or a pass leaves a Log line only when a report was written.
  assert.equal(auto('2026-01-25', 5, ['--dry-run']).out.split(/\r?\n/).filter((l) => l.startsWith('- ')).length, 0);
  // Ten more rows: G25..G28 are dated 2026-01-25..28, G29..G34 fall back to 2026-01-01..06. From the last index line
  // (2026-01-25) on, four are new.
  spot.add(10);
  const second = JSON.parse(auto('2026-01-28', 6, ['--dry-run', '--json']).out);
  assert.deepEqual([second.skipped, second.drawable], [true, 4]);
  // A task that failed and was fixed comes back whatever its date.
  const failed = sampled(first.out).find((t) => Number(t.slice(1)) % 2 === 0);
  fs.appendFileSync(path.join(spot.dir, 'metrics', 'ledger.jsonl'), JSON.stringify({ kind: 'lesson', time: '2026-01-27T09:00:00.000Z', task: failed, note: 'dropped:nothing new' }) + '\n');
  assert.equal(JSON.parse(auto('2026-01-28', 6, ['--dry-run', '--json']).out).drawable, 5);
  assert.equal(cli(['sample', '--item', spot.dir, '--since', 'lately']).code, 2);
});

test('spot: promises: one verdict per task and promise, a percent per promise, a report and an index', () => {
  const { dir } = makeSpotRoot(24);
  const board = fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8');
  const ledger = fs.readFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), 'utf8');
  const r = cli(spotArgs(dir));
  const picked = sampled(r.out);
  const kept = picked.filter((t) => Number(t.slice(1)) % 2).length;
  assert.ok(kept > 0 && kept < picked.length, `seed 5 samples both kinds: ${picked}`);
  const p = percents(r.out);
  assert.deepEqual(Object.keys(p), PROMISE_IDS);
  for (const id of PROMISE_IDS) assert.deepEqual(p[id], { ok: kept, of: picked.length, pct: Math.floor((kept / picked.length) * 100) }, id);
  // Under 90 percent: exit 4 and one ready board row per promise, printed only.
  assert.equal(r.code, 4);
  const rows = r.out.split(/\r?\n/).filter((l) => l.startsWith('| '));
  assert.equal(rows.length, PROMISE_IDS.length);
  assert.deepEqual(parseBoard(['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...rows].join('\n')).map((x) => [x.id, x.state]), PROMISE_IDS.map((_, i) => [`SPOT-2026-02-03-${i + 1}`, 'pending']));
  assert.equal(fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8'), board);
  assert.equal(fs.readFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), 'utf8'), ledger);
  // The report: seed, one row per sampled task, every cell VERIFIED for a task that keeps its promises.
  assert.deepEqual(spotReports(dir), ['SPOT-2026-02-03.md']);
  const report = fs.readFileSync(path.join(dir, 'audits', 'surprise', 'SPOT-2026-02-03.md'), 'utf8');
  assert.match(report, /^\| Seed \| 5 \|$/m);
  for (const t of picked) {
    const cells = new RegExp(`^\\| ${t} \\| \\d+ \\| (.*) \\|$`, 'm').exec(report)[1].split(' | ');
    assert.equal(cells.length, PROMISE_IDS.length, t);
    for (const c of cells) assert.match(c, Number(t.slice(1)) % 2 ? /^VERIFIED / : /^MISSING/, `${t}: ${c}`);
  }
  assert.match(report, /^## Questions for the hub$/m);
  // One ready Log line for the session that ran it: date, seed, item, sample size, the percents under 90, report, exit.
  const pct = Math.floor((kept / picked.length) * 100);
  const logLines = r.out.split(/\r?\n/).filter((l) => l.startsWith('- '));
  assert.deepEqual(logLines, [`- 2026-02-03 Spot check (surprise-audit sample): seed 5, item 200 - Gamma, sample ${picked.length} of 24, under 90%: ${PROMISE_IDS.map((id) => `${id} ${pct}%`).join(', ')}; report audits/surprise/SPOT-2026-02-03.md; exit 4.`]);
  // The index: one run row with the population, one verdict row per task and promise with a fingerprint.
  const index = spotIndex(dir);
  const run = index.filter((x) => x.kind === 'run');
  assert.equal(run.length, 1);
  assert.deepEqual([run[0].seed, run[0].report, run[0].population.length, run[0].sample], [5, 'SPOT-2026-02-03.md', 24, picked]);
  const verdicts = index.filter((x) => x.kind === 'verdict');
  assert.equal(verdicts.length, picked.length * PROMISE_IDS.length);
  for (const v of verdicts) assert.match(v.fingerprint, /^[0-9a-f]{16}$/);
  // A second report of the same day never replaces the first.
  const { dir: other } = makeSpotRoot(24);
  cli(spotArgs(other));
  fs.rmSync(path.join(other, 'audits', 'surprise', 'sample-index.jsonl'));
  cli(spotArgs(other));
  assert.deepEqual(spotReports(other).sort(), ['SPOT-2026-02-03-2.md', 'SPOT-2026-02-03.md']);
});

test('spot: promises: every promise at 90 percent or more exits 0 and prints no board row', () => {
  const { dir } = makeSpotRoot(0);
  const sha = headSha();
  const ids = Array.from({ length: 10 }, (_, i) => 2 * i + 1);
  fs.writeFileSync(path.join(dir, 'STATUS.md'), ['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...ids.map((i) => spotRow(i, sha)), ''].join('\n'));
  fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), ids.flatMap(spotLedger).map((x) => JSON.stringify(x)).join('\n') + '\n');
  for (const i of ids) fs.writeFileSync(path.join(dir, 'audits', `G${i}-validator.md`), 'PASS\n');
  const r = cli(spotArgs(dir));
  assert.equal(r.code, 0, r.out + r.err);
  for (const v of Object.values(percents(r.out))) assert.equal(v.pct, 100);
  assert.equal(r.out.split(/\r?\n/).filter((l) => l.startsWith('| ')).length, 0);
});

test('spot: promises: a value that cannot be derived is UNKNOWN, never zero, and counts against the promise', () => {
  const { dir } = makeSpotRoot(0);
  const sha = headSha();
  const ids = Array.from({ length: 10 }, (_, i) => 2 * i + 1);
  fs.writeFileSync(path.join(dir, 'STATUS.md'), ['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...ids.map((i) => spotRow(i, sha).replace(`commit ${sha}`, 'commit 0123abc')), ''].join('\n'));
  const rows = ids.flatMap(spotLedger).map((x) => (x.kind === 'measure' ? { ...x, tokens: null, validatorTokens: null, validatorCostUsd: null, reasons: { ...x.reasons, tokens: 'transcripts gone', validatorTokens: 'transcripts gone', validatorCostUsd: 'transcripts gone' } } : x));
  fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
  for (const i of ids) fs.writeFileSync(path.join(dir, 'audits', `G${i}-validator.md`), 'PASS\n');
  const r = cli(spotArgs(dir));
  const p = percents(r.out);
  assert.equal(p.tokens.pct, 0);
  assert.equal(p['validator-cost'].pct, 0);
  assert.equal(p.commit.pct, 0);
  assert.equal(p['real-time'].pct, 100);
  const report = fs.readFileSync(path.join(dir, 'audits', 'surprise', 'SPOT-2026-02-03.md'), 'utf8');
  assert.match(report, /UNKNOWN [^|]*transcripts gone/);
  assert.match(report, /UNKNOWN [^|]*0123abc[^|]*not a commit/);
  assert.doesNotMatch(report, /\| 0 tokens|tokens 0\b/);
});

test('spot: promises: old tasks without the new row kinds are read from the Log, and a lesson of none with a signal is refused', () => {
  const log = ['- 2026-01-03 G2 closed: validator PASS, Codex 2 findings. Audits 3 reported, 2 unique, 1 confirmed. Lesson: check the path first.', '- 2026-01-04 G4 closed.'];
  const { dir } = makeSpotRoot(10, log);
  // G1 keeps every row, but its audit confirmed a finding: a lesson of `none` is no lesson then.
  const file = path.join(dir, 'metrics', 'ledger.jsonl');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"task":"G1","round":1,"auditor":"validator","reported":1,"unique":1,"confirmed":0', '"task":"G1","round":1,"auditor":"validator","reported":1,"unique":1,"confirmed":1'));
  // Three of ten are drawn per seed; dry runs over a few seeds meet each of the three cases at least once.
  const seen = new Set();
  for (let seed = 1; seed <= 16 && seen.size < 3; seed++) {
    const json = JSON.parse(cli(['sample', '--item', dir, '--seed', String(seed), '--date', '2026-02-03', '--no-history', '--dry-run', '--json']).out);
    const of = (task, promise) => json.verdicts.find((v) => v.task === task && v.promise === promise);
    if (of('G1', 'lesson')) { assert.equal(of('G1', 'lesson').verdict, 'MISSING'); assert.match(of('G1', 'lesson').where, /none.*signal/); seen.add('G1'); }
    if (of('G2', 'lesson')) {
      assert.equal(of('G2', 'lesson').verdict, 'VERIFIED');
      assert.match(of('G2', 'lesson').where, /^TODO\.md:4/);
      assert.equal(of('G2', 'findings').verdict, 'VERIFIED');
      assert.equal(of('G2', 'estimate').verdict, 'MISSING');
      seen.add('G2');
    }
    if (of('G4', 'lesson')) { assert.equal(of('G4', 'lesson').verdict, 'MISSING'); seen.add('G4'); }
  }
  assert.deepEqual([...seen].sort(), ['G1', 'G2', 'G4']);
});

test('spot: repeated work: a phrase on three or more Log lines of the window is a lead with its lines, fewer is not', () => {
  const log = [
    '- 2026-01-25 hub: installed copy synced by hand.',
    '- 2026-01-26 hub: ledger rows typed by hand.',
    '- 2026-01-27 hub: board row fixed by hand; one stale copy.',
    '- 2026-01-28 hub: one more stale copy.',
    '- 2025-11-01 hub: old line, by hand, stale, outside the window.',
  ];
  const { dir } = makeSpotRoot(24, log);
  cli(spotArgs(dir));
  const report = fs.readFileSync(path.join(dir, 'audits', 'surprise', 'SPOT-2026-02-03.md'), 'utf8');
  const section = /## Repeated work[\s\S]*?(?=\n## )/.exec(report)[0];
  assert.match(section, /^\| by hand \| 3 \| TODO\.md:4, TODO\.md:5, TODO\.md:6 \|$/m);
  assert.doesNotMatch(section, /^\| stale /m);
  assert.match(section, /lead/i);
});

test('spot: repeated work: one ready row per run names where the answer to a lead goes, by project or method item', async () => {
  const { isMethodItem } = await import('./sample.mjs');
  const log = ['- 2026-01-25 hub: installed copy synced by hand.', '- 2026-01-26 hub: ledger rows typed by hand.', '- 2026-01-27 hub: board row fixed by hand.'];
  const lead = (out) => out.split(/\r?\n/).filter((l) => /^\| 🆕 SPOT-[0-9-]+-R /.test(l));
  // A project item: the answer is a project hook, local to this installation, never one published with the method.
  const project = makeSpotRoot(24, log);
  const p = cli(spotArgs(project.dir));
  assert.deepEqual(lead(p.out), ['| 🆕 SPOT-2026-02-03-R Spot check: 1 repeated-work lead in the Log (by hand) | pending | | new; audits/surprise/SPOT-2026-02-03.md; the answer to a lead is a project hook, script or skill, local to this installation of Kaizen and never published | 2026-02-03 |']);
  assert.deepEqual(parseBoard(['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...lead(p.out)].join('\n')).map((x) => [x.id, x.state]), [['SPOT-2026-02-03-R', 'pending']]);
  const report = fs.readFileSync(path.join(project.dir, 'audits', 'surprise', 'SPOT-2026-02-03.md'), 'utf8');
  assert.match(/## Repeated work[\s\S]*?(?=\n## )/.exec(report)[0], /a project hook, script or skill, local to this installation of Kaizen and never published/);
  assert.match(/## Board rows to add[\s\S]*?(?=\n## )/.exec(report)[0], /SPOT-2026-02-03-R /);
  // The method's own item: the answer goes in Kaizen. By folder name, or named with --method-item.
  const method = makeSpotRoot(24, log);
  const m = cli([...spotArgs(method.dir), '--method-item', '200 - Gamma', '--dry-run']);
  assert.match(lead(m.out)[0], /; the answer to a lead is a hook, script or skill in Kaizen \| 2026-02-03 \|$/);
  assert.doesNotMatch(lead(m.out)[0], /never published/);
  assert.equal(isMethodItem('000 - Kaizen'), true);
  assert.equal(isMethodItem('007 - kaizen tools'), true);
  assert.equal(isMethodItem('015 - Alvis'), false);
  assert.equal(isMethodItem('015 - Alvis', '015 - Alvis'), true);
  assert.equal(isMethodItem('000 - Kaizen', '015 - Alvis'), false);
  // No lead, no such row.
  const quiet = makeSpotRoot(24);
  assert.deepEqual(lead(cli([...spotArgs(quiet.dir), '--dry-run']).out), []);
});

// S2
test('spot: sample draw: closes that a skipped run could not sample stay in the next --since auto population', () => {
  const { dir } = makeSpotRoot(0);
  const board = (k) => fs.writeFileSync(path.join(dir, 'STATUS.md'), ['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...Array.from({ length: k }, (_, i) => `| Q${i + 1} Task | done | v -> pass | d | 2026-05-0${4 + Math.floor(i / 4)} |`), ''].join('\n'));
  let last;
  for (let d = 0; d < 5; d++) { board(4 * (d + 1)); last = cli(['sample', '--item', dir, '--seed', '3', '--date', `2026-05-0${4 + d}`, '--since', 'auto', '--no-history']); }
  assert.ok(spotIndex(dir).some((r) => r.kind === 'run'), `20 closes in five days and no task audited: ${last.out}`);
});

test('spot: sample draw: before any real run the --since auto start counts from the first skip, so it never slides', () => {
  const { dir } = makeSpotRoot(0);
  // One close every two days from 2026-05-01: Q1 on the 1st, Q2 on the 3rd, ... A run on each close date.
  const dateOf = (i) => `2026-05-${String(1 + 2 * i).padStart(2, '0')}`;
  const board = (k) => fs.writeFileSync(path.join(dir, 'STATUS.md'), ['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...Array.from({ length: k }, (_, i) => `| Q${i + 1} Task | done | v -> pass | d | ${dateOf(i)} |`), ''].join('\n'));
  const outs = [];
  for (let i = 0; i < 10; i++) { board(i + 1); outs.push(cli(['sample', '--item', dir, '--seed', '3', '--date', dateOf(i), '--since', 'auto', '--no-history']).out); }
  // Nine skips whose count grows by one, then the tenth close makes a real run of ten.
  for (let i = 0; i < 9; i++) assert.match(outs[i], new RegExp(`sample skipped \\(${i + 1} closed tasks`), outs[i]);
  assert.match(outs[9], /population=10 \(fresh 10, returned 0\) sample=3: /);
});

// S3
test('spot: sample draw: a failed task whose evidence did not change stays out when the first run read metrics history', () => {
  const { dir } = makeSpotRoot(40);
  const old = new Date('2025-12-01T00:00:00Z');
  fs.utimesSync(path.join(dir, 'METRICS-REPORT.md'), old, old);
  fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), Array.from({ length: 40 }, (_, i) => JSON.stringify({ kind: 'close', time: '2026-01-28T10:00:00.000Z', task: `G${i + 1}`, tier: 'low' })).join('\n') + '\n');
  const run = (seed, date) => cli(['sample', '--item', dir, '--seed', String(seed), '--date', date]).out;
  assert.match(run(5, '2026-02-03'), /population=40 \(fresh 40, returned 0\)/);
  assert.match(run(6, '2026-02-04'), /sample skipped \(0 closed tasks to draw from/);
  // The same holds when the metrics report is fresh again on the next run, and stale again on the one after.
  const now = new Date();
  fs.utimesSync(path.join(dir, 'METRICS-REPORT.md'), now, now);
  assert.match(run(7, '2026-02-05'), /sample skipped \(0 closed tasks to draw from/);
  fs.utimesSync(path.join(dir, 'METRICS-REPORT.md'), old, old);
  assert.match(run(8, '2026-02-06'), /sample skipped \(0 closed tasks to draw from/);
});

// S4
test('spot: promises: a lesson for another task, a quoted commit subject and a backfilled estimate keep no promise', () => {
  const { dir } = makeSpotRoot(10, ['- 2026-01-02 G2 closed. Lesson for G99: archive first.', '- 2026-01-04 G4 closed. Pending: "lessons: first retirement review".']);
  fs.appendFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), JSON.stringify({ kind: 'task', time: '2026-01-02T10:00:00.000Z', task: 'G2', backfilled: true, estimate: { wallMs: 600000 } }) + '\n' + JSON.stringify({ kind: 'task', time: '2026-01-04T10:00:00.000Z', task: 'G4', backfilled: 'yes', estimate: { wallMs: 600000 } }) + '\n');
  const bad = new Set();
  const seen = new Set();
  for (let seed = 1; seed <= 16; seed++) for (const v of JSON.parse(cli(['sample', '--item', dir, '--seed', String(seed), '--date', '2026-02-03', '--no-history', '--dry-run', '--json']).out).verdicts) if (['G2', 'G4'].includes(v.task) && ['lesson', 'estimate'].includes(v.promise)) { seen.add(v.task); if (v.verdict === 'VERIFIED') bad.add(`${v.task} ${v.promise}`); }
  assert.deepEqual([...seen].sort(), ['G2', 'G4']);
  assert.deepEqual([...bad], []);
});

test('spot: promises: the validator output needs a result in the cell, not a bare ok or an owner quote', () => {
  const { dir } = makeSpotRoot(0);
  const cells = { V1: 'ok', V2: 'owner approved ("ok sigamos")', V3: 'pre-commit hook', V4: '`node t.mjs` -> 5 pass 0 fail', V5: 'checks OK', V6: '`node t.mjs` exit 0', V7: 'suite PASS', V8: 'looked at it', V9: 'n/a', V10: '' };
  fs.writeFileSync(path.join(dir, 'STATUS.md'), ['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...Object.entries(cells).map(([id, c]) => `| ${id} Task | done | ${c} | d | 2026-01-05 |`), ''].join('\n'));
  const got = {};
  for (let seed = 1; seed <= 60 && Object.keys(got).length < 10; seed++) for (const v of JSON.parse(cli(['sample', '--item', dir, '--seed', String(seed), '--date', '2026-02-03', '--no-history', '--dry-run', '--json']).out).verdicts) if (v.promise === 'validator-output') got[v.task] = v.verdict;
  assert.deepEqual(got, { V1: 'MISSING', V2: 'MISSING', V3: 'MISSING', V4: 'VERIFIED', V5: 'VERIFIED', V6: 'VERIFIED', V7: 'VERIFIED', V8: 'MISSING', V9: 'MISSING', V10: 'MISSING' });
});

test('spot: window: exit 0 inside Monday to Friday 08:00 to 17:00 local, 5 outside, 2 on a bad date', () => {
  const at = (d) => cli(['window', '--now', d.toISOString()]);
  assert.equal(at(new Date(2026, 2, 4, 8, 0)).code, 0);
  assert.equal(at(new Date(2026, 2, 6, 16, 59)).code, 0);
  assert.equal(at(new Date(2026, 2, 6, 17, 0)).code, 5);
  assert.equal(at(new Date(2026, 2, 4, 7, 59)).code, 5);
  assert.equal(at(new Date(2026, 2, 7, 12, 0)).code, 5);
  assert.equal(at(new Date(2026, 2, 1, 12, 0)).code, 5);
  assert.match(at(new Date(2026, 2, 7, 12, 0)).out, /outside the office window/);
  assert.equal(cli(['window', '--now', 'sometime']).code, 2);
});

test('spot: sample with an items root draws one item among those with ten or more tasks to draw from', () => {
  const a = makeSpotRoot(24);
  fs.mkdirSync(path.join(a.root, '201 - Delta'));
  fs.writeFileSync(path.join(a.root, '201 - Delta', 'STATUS.md'), ['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', '| D1 One | done | v | d | 2026-01-02 |', ''].join('\n'));
  for (const seed of [1, 2, 3, 4]) assert.match(cli(['sample', '--items-root', a.root, '--seed', String(seed), '--date', '2026-02-03', '--no-history', '--dry-run']).out, /item=200 - Gamma population=24/);
  assert.equal(cli(['sample', '--date', '2026-02-03']).code, 2);
});

test('spot: promises: the validator output counts whole words only, so bypass, TOKEN or passing are no result', () => {
  const { dir } = makeSpotRoot(0);
  const cells = { W1: 'bypass noted', W2: 'TOKEN stored', W3: 'passing soon', W4: 'OKAY', W5: '3 pass', W6: 'PASS', W7: 'all OK.', W8: 'x -> y', W9: 'ended with exit 0', W10: 'compass' };
  fs.writeFileSync(path.join(dir, 'STATUS.md'), ['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...Object.entries(cells).map(([id, c]) => `| ${id} Task | done | ${c} | d | 2026-01-05 |`), ''].join('\n'));
  const got = {};
  for (let seed = 1; seed <= 60 && Object.keys(got).length < 10; seed++) for (const v of JSON.parse(cli(['sample', '--item', dir, '--seed', String(seed), '--date', '2026-02-03', '--no-history', '--dry-run', '--json']).out).verdicts) if (v.promise === 'validator-output') got[v.task] = v.verdict;
  assert.deepEqual(got, { W1: 'MISSING', W2: 'MISSING', W3: 'MISSING', W4: 'MISSING', W5: 'VERIFIED', W6: 'VERIFIED', W7: 'VERIFIED', W8: 'VERIFIED', W9: 'VERIFIED', W10: 'MISSING' });
});

// --- spot check: second correction ---
// Dry runs over seeds until every wanted task was drawn at least once; returns the verdicts seen, by task then promise.
function verdictsOf(dir, tasks, extra = []) {
  const got = {};
  for (let seed = 1; seed <= 80 && tasks.some((t) => !got[t]); seed++) {
    for (const v of JSON.parse(cli(['sample', '--item', dir, '--seed', String(seed), '--date', '2026-02-03', '--no-history', '--dry-run', '--json', ...extra]).out).verdicts) if (tasks.includes(v.task)) (got[v.task] ??= {})[v.promise] = v;
  }
  return got;
}
// Puts rows into the board table of a spot fixture, before its pending row.
const addBoardRows = (dir, rows) => { const file = path.join(dir, 'STATUS.md'); fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('| G999 Later task', `${rows.join('\n')}\n| G999 Later task`)); };

test('spot: sample draw: the sample comes from the seed and the population alone, however the item was chosen', () => {
  const { root, dir } = makeSpotRoot(24);
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const pinned = sampled(cli([...spotArgs(dir, seed), '--dry-run']).out);
    const drawn = sampled(cli(['sample', '--items-root', root, '--seed', String(seed), '--date', '2026-02-03', '--no-history', '--dry-run']).out);
    assert.equal(pinned.length, 7);
    assert.deepEqual(drawn, pinned, `seed ${seed}`);
  }
});

test('spot: sample draw: the replay command of the report gives the sample of that run again, after the files moved on', () => {
  const spot = makeSpotRoot(24);
  const first = cli(['sample', '--item', spot.dir, '--seed', '9', '--date', '2026-01-25', '--since', 'auto', '--no-history']);
  const picked = sampled(first.out);
  assert.match(first.out, /population=14 /);
  const report = fs.readFileSync(path.join(spot.dir, 'audits', 'surprise', 'SPOT-2026-01-25.md'), 'utf8');
  assert.match(report, /^\| Replay \| `node tools\/surprise-audit\/surprise-audit\.mjs sample --item <item> --replay SPOT-2026-01-25\.md` \|$/m);
  // The board grows and the audited tasks leave the population: a plain rerun could not draw them again.
  spot.add(10);
  const before = listTree(spot.root);
  const again = cli(['sample', '--item', spot.dir, '--replay', 'SPOT-2026-01-25.md']);
  assert.equal(again.code, 0, again.out + again.err);
  assert.match(again.out, /surprise-audit: replay of SPOT-2026-01-25\.md seed=9 population=14 sample=4: /);
  assert.deepEqual(sampled(again.out), picked);
  assert.match(again.out, /the same sample as the run/);
  assert.deepEqual(listTree(spot.root), before);
  assert.equal(cli(['sample', '--item', spot.dir, '--replay', 'SPOT-1999-01-01.md']).code, 2);
});

test('spot: sample draw: a metrics report that turns stale brings no audited task back, because history is read on every run', () => {
  const { dir } = makeSpotRoot(24);
  // History knows the wall time of every task; the fresh report names none of them.
  const history = path.join(dir, '..', 'history.json');
  fs.writeFileSync(history, JSON.stringify({ rows: Array.from({ length: 24 }, (_, i) => ({ item: '200 - Gamma', task: `G${i + 1}`, wallMs: 600000, tokens: 0 })) }));
  const run = (seed, date) => cli(['sample', '--item', dir, '--seed', String(seed), '--date', date, '--history-file', history]);
  const first = run(5, '2026-02-03');
  assert.equal(percents(first.out)['real-time'].pct, 100, first.out + first.err);
  const old = new Date('2025-12-01T00:00:00Z');
  fs.utimesSync(path.join(dir, 'METRICS-REPORT.md'), old, old);
  assert.match(run(6, '2026-02-04').out, /sample skipped \(0 closed tasks to draw from/);
});

test('spot: sample draw: a task id on two board rows is one task, read from its last row and counted in the report', () => {
  const { dir } = makeSpotRoot(10);
  addBoardRows(dir, ['| G1 Task 1 again | done | | reopened and closed | 2026-01-20 |']);
  const out = cli([...spotArgs(dir), '--dry-run']).out;
  assert.match(out, /population=10 \(fresh 10, returned 0\) sample=3: /);
  for (let seed = 1; seed <= 12; seed++) { const ids = sampled(cli([...spotArgs(dir, seed), '--dry-run']).out); assert.equal(new Set(ids).size, ids.length, `seed ${seed}: ${ids}`); }
  // The last row of G1 names no commit; its first row did.
  assert.equal(verdictsOf(dir, ['G1']).G1.commit.verdict, 'MISSING');
  cli(spotArgs(dir));
  assert.match(fs.readFileSync(path.join(dir, 'audits', 'surprise', 'SPOT-2026-02-03.md'), 'utf8'), /^- 1 done row repeats a task id of an earlier row; the last row of each id was read\.$/m);
});

test('spot: sample draw: a new file named after a task or a shifted ledger line is no change of evidence', () => {
  const { dir } = makeSpotRoot(24);
  const file = path.join(dir, 'metrics', 'ledger.jsonl');
  // Odd tasks get a measure row whose tokens are null with a reason: an UNKNOWN that must stay the same verdict.
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { const r = JSON.parse(l); return JSON.stringify(r.kind === 'measure' ? { ...r, tokens: null, reasons: { ...r.reasons, tokens: 'transcripts gone' } } : r); }).join('\n') + '\n');
  const first = cli(spotArgs(dir));
  const picked = sampled(first.out);
  assert.ok(picked.some((t) => Number(t.slice(1)) % 2) && picked.some((t) => Number(t.slice(1)) % 2 === 0), `both kinds sampled: ${picked}`);
  for (const t of picked) fs.writeFileSync(path.join(dir, 'audits', `${t}-notes.txt`), 'a note, no evidence\n');
  fs.writeFileSync(file, JSON.stringify({ kind: 'session', time: '2026-01-01T00:00:00.000Z', id: 'aaaa' }) + '\n' + fs.readFileSync(file, 'utf8'));
  const next = JSON.parse(cli([...spotArgs(dir, 6, '2026-02-04'), '--dry-run', '--json']).out);
  assert.deepEqual([next.skipped, next.drawable], [true, 0]);
});

test('spot: promises: the audit files of a longer task id are not credited to the shorter id, and a parent row inherits nothing', () => {
  // Nine rows and the child: ten in one block, so every row can be drawn.
  const { dir } = makeSpotRoot(9);
  addBoardRows(dir, ['| G2-1 Child of G2 | done | | d | 2026-01-21 |']);
  for (const name of ['G2-1-validator.md', 'G2-1-codex.md']) fs.writeFileSync(path.join(dir, 'audits', name), 'PASS\n');
  const got = verdictsOf(dir, ['G2', 'G2-1']);
  for (const promise of ['validator-output', 'tier-audits', 'auditors']) assert.deepEqual([got.G2[promise].verdict, got.G2[promise].where], ['EXEMPT', 'parent of G2-1'], `G2 ${promise}`);
  for (const promise of ['validator-output', 'tier-audits', 'auditors']) assert.equal(got['G2-1'][promise].verdict, 'VERIFIED', `G2-1 ${promise}: ${got['G2-1'][promise].where}`);
});

test('spot: promises: a Log lesson of none follows the signal rule, and a lesson row with an empty note is no lesson', () => {
  const { dir } = makeSpotRoot(10, ['- 2026-01-05 G1 closed. Lesson: None.', '- 2026-01-06 G2 closed. Lesson: none']);
  const file = path.join(dir, 'metrics', 'ledger.jsonl');
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    // G1: a confirmed finding and no lesson row, only the Log line. G3: a lesson row whose note is empty.
    .filter((r) => !(r.task === 'G1' && r.kind === 'lesson'))
    .map((r) => (r.task === 'G1' && r.kind === 'audit' ? { ...r, confirmed: 1 } : r.task === 'G3' && r.kind === 'lesson' ? { ...r, note: '' } : r));
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const got = verdictsOf(dir, ['G1', 'G2', 'G3']);
  assert.equal(got.G1.lesson.verdict, 'MISSING', got.G1.lesson.where);
  assert.match(got.G1.lesson.where, /none.*signal/);
  assert.equal(got.G2.lesson.verdict, 'VERIFIED', got.G2.lesson.where);
  assert.equal(got.G3.lesson.verdict, 'MISSING', got.G3.lesson.where);
});

test('spot: promises: a commit id made only of digits counts when git knows it, and a date does not', () => {
  // A real commit of this repository whose seven-character id holds no letter.
  const all = spawnSync('git', ['-C', kaizen, 'rev-list', '--max-count=5000', 'HEAD'], { encoding: 'utf8' }).stdout.split(/\r?\n/);
  const short = all.filter((h) => /^\d{7}/.test(h)).map((h) => h.slice(0, 7)).find((h) => spawnSync('git', ['-C', kaizen, 'cat-file', '-e', `${h}^{commit}`]).status === 0);
  assert.ok(short, 'the repository history holds a commit id that starts with seven digits');
  const { dir } = makeSpotRoot(0);
  const cells = { D1: `landed as ${short}`, D2: 'dated 20261214', D3: 'none' };
  fs.writeFileSync(path.join(dir, 'STATUS.md'), ['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...Array.from({ length: 10 }, (_, i) => `| D${i + 1} Task | done | v | ${cells[`D${i + 1}`] ?? 'd'} | 2026-01-05 |`), ''].join('\n'));
  const got = verdictsOf(dir, ['D1', 'D2', 'D3']);
  assert.equal(got.D1.commit.verdict, 'VERIFIED', got.D1.commit.where);
  assert.equal(got.D2.commit.verdict, 'MISSING', got.D2.commit.where);
  assert.equal(got.D3.commit.verdict, 'MISSING', got.D3.commit.where);
});

test('spot: promises: percents are floored, so 26 of 29 is 89 percent and gets its board row', async () => {
  const { PROMISES, percentsOf, boardRows } = await import('./sample.mjs');
  const verdicts = PROMISES.flatMap((p) => Array.from({ length: 29 }, (_, i) => ({ task: `T${i}`, promise: p.id, verdict: p.id === 'estimate' && i < 3 ? 'MISSING' : 'VERIFIED' })));
  const p = percentsOf(verdicts, 29);
  assert.deepEqual(p.filter((x) => x.pct < 100).map((x) => [x.id, x.ok, x.pct]), [['estimate', 26, 89]]);
  const rows = boardRows(p, '2026-02-03', 'SPOT-2026-02-03.md');
  assert.equal(rows.length, 1);
  assert.match(rows[0], /Spot check: estimate recorded at 89% \(26 of 29 sampled tasks\)/);
});

// --- spot check: what it cannot read is an error, never an empty answer ---
// A path that exists and cannot be read as a file on any platform: a folder in its place.
const makeUnreadable = (file) => { fs.rmSync(file, { force: true, recursive: true }); fs.mkdirSync(file); };
// One stderr line that names the file, a non-zero exit, no skip line, and not one file more in the items root.
function assertStopped(r, root, before, names) {
  assert.equal(r.code, 1, r.out + r.err);
  const lines = r.err.split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1, r.err);
  assert.match(lines[0], /^surprise-audit: /);
  assert.match(lines[0], names);
  assert.doesNotMatch(r.out, /sample skipped|population=/);
  assert.deepEqual(listTree(root), before);
}

test('spot: unreadable: a board that cannot be read, has no header or is cut by a blank line stops the run and writes nothing', () => {
  const header = ['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|'];
  const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `| B${from + i} Task | done | v -> pass | d | 2026-01-05 |`);
  const cases = {
    'a folder in its place': (file) => makeUnreadable(file),
    'no Task | State header': (file) => fs.writeFileSync(file, ['| Tasks | State | Validator | Detail | Updated |', header[1], ...rows(1, 30), ''].join('\n')),
    'cut by a blank line': (file) => fs.writeFileSync(file, [...header, ...rows(1, 12), '', ...rows(13, 40), ''].join('\n')),
  };
  for (const [name, breakIt] of Object.entries(cases)) {
    const { root, dir } = makeSpotRoot(24);
    breakIt(path.join(dir, 'STATUS.md'));
    const before = listTree(root);
    assertStopped(cli(spotArgs(dir)), root, before, /STATUS\.md/);
    if (name === 'cut by a blank line') assert.match(cli(spotArgs(dir)).err, /STATUS\.md:16: /, name);
  }
  // A second, whole table under the board is no cut: the board is read as before.
  const ok = makeSpotRoot(24);
  fs.appendFileSync(path.join(ok.dir, 'STATUS.md'), ['', '## Notes', '', '| Key | Value |', '|---|---|', '| a | b |', '', '```', '| not a table row, a fenced example |', '```', ''].join('\n'));
  assert.match(cli([...spotArgs(ok.dir), '--dry-run']).out, /population=24 /);
});

test('spot: unreadable: with an items root a broken board stops the run by name, and a folder with no board is not an item', () => {
  // A broken item beside a healthy one: the run stops and names it, whatever the seed would have drawn.
  const a = makeSpotRoot(24);
  fs.mkdirSync(path.join(a.root, '201 - Broken'));
  fs.writeFileSync(path.join(a.root, '201 - Broken', 'STATUS.md'), ['| Tasks | State |', '|---|---|', '| X1 One | done |', ''].join('\n'));
  const before = listTree(a.root);
  for (const seed of [1, 2, 3]) assertStopped(cli(['sample', '--items-root', a.root, '--seed', String(seed), '--date', '2026-02-03', '--no-history']), a.root, before, /201 - Broken.STATUS\.md/);
  // A folder with no STATUS.md beside a healthy item is passed over and gets no file.
  const b = makeSpotRoot(24);
  fs.mkdirSync(path.join(b.root, '202 - Empty'));
  const r = cli(['sample', '--items-root', b.root, '--seed', '1', '--date', '2026-02-03', '--no-history']);
  assert.match(r.out, /item=200 - Gamma population=24/);
  assert.deepEqual(fs.readdirSync(path.join(b.root, '202 - Empty')), []);
  // A root whose only folder has no board: nothing to audit, exit 2, and nothing is written there.
  const c = path.join(tmp, `foreign-${++n}`);
  fs.mkdirSync(path.join(c, '123 - Foreign'), { recursive: true });
  const none = cli(['sample', '--items-root', c, '--seed', '1', '--date', '2026-02-03', '--no-history']);
  assert.equal(none.code, 2, none.out + none.err);
  assert.deepEqual(listTree(c), [path.join(c, '123 - Foreign')]);
  // With --item, a folder with no board is the same one-line error.
  const d = makeSpotRoot(24);
  fs.rmSync(path.join(d.dir, 'STATUS.md'));
  assertStopped(cli(spotArgs(d.dir)), d.root, listTree(d.root), /STATUS\.md/);
});

test('spot: unreadable: a Log or a ledger that cannot be read is an error, and one that does not exist reads as absent', () => {
  for (const rel of ['TODO.md', path.join('metrics', 'ledger.jsonl')]) {
    const { root, dir } = makeSpotRoot(24);
    makeUnreadable(path.join(dir, rel));
    assertStopped(cli(spotArgs(dir)), root, listTree(root), new RegExp(path.basename(rel).replace('.', '\\.')));
  }
  // No Log and no ledger at all: an item that never had them is still sampled.
  const { dir } = makeSpotRoot(24);
  fs.rmSync(path.join(dir, 'TODO.md'));
  fs.rmSync(path.join(dir, 'metrics', 'ledger.jsonl'));
  const r = cli(spotArgs(dir));
  assert.equal(r.code, 4, r.out + r.err);
  assert.match(r.out, /population=24 /);
  assert.equal(r.err, '');
});

test('spot: unreadable: an index that cannot be read or holds a torn line stops the run, so no audited task turns fresh', () => {
  for (const kind of ['a folder in its place', 'a torn last line', 'a torn line in the middle']) {
    const { root, dir } = makeSpotRoot(24);
    cli(spotArgs(dir));
    const index = path.join(dir, 'audits', 'surprise', 'sample-index.jsonl');
    const lines = fs.readFileSync(index, 'utf8').split('\n').filter(Boolean);
    if (kind === 'a folder in its place') makeUnreadable(index);
    if (kind === 'a torn last line') fs.writeFileSync(index, lines.join('\n') + '\n{"kind":"run","date":"2026-02-0');
    if (kind === 'a torn line in the middle') fs.writeFileSync(index, [lines[0].slice(0, 40), ...lines.slice(1)].join('\n') + '\n');
    const before = listTree(root);
    const state = kind === 'a folder in its place' ? null : fs.readFileSync(index, 'utf8');
    const r = cli(spotArgs(dir, 6, '2026-02-04'));
    assertStopped(r, root, before, /sample-index\.jsonl/);
    if (kind === 'a torn last line') assert.match(r.err, new RegExp(`sample-index\\.jsonl:${lines.length + 1}: `), r.err);
    if (kind === 'a torn line in the middle') assert.match(r.err, /sample-index\.jsonl:1: /, r.err);
    if (state !== null) assert.equal(fs.readFileSync(index, 'utf8'), state);
    assert.deepEqual(spotReports(dir), ['SPOT-2026-02-03.md']);
  }
});

test('spot: promises: a commit id made only of letters counts when git knows it, and a word of such letters does not', () => {
  // A scratch repository with one commit object whose id starts with seven hex letters, found by trying messages.
  // The object is written directly, so no commit command, identity or hook is involved.
  const repo = path.join(tmp, `letters-${++n}`);
  fs.mkdirSync(repo);
  const git = (args, input) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', input });
  assert.equal(git(['init', '-q']).status, 0);
  const tree = git(['mktree'], '').stdout.trim();
  assert.match(tree, /^[0-9a-f]{40}$/);
  let body;
  let id;
  for (let k = 0; ; k++) {
    body = `tree ${tree}\nauthor T <t@example.invalid> 1700000000 +0000\ncommitter T <t@example.invalid> 1700000000 +0000\n\ntry ${k}\n`;
    id = crypto.createHash('sha1').update(`commit ${Buffer.byteLength(body)}\0${body}`).digest('hex');
    if (/^[a-f]{7}/.test(id)) break;
  }
  assert.equal(git(['hash-object', '-t', 'commit', '-w', '--stdin'], body).stdout.trim(), id);
  const { dir } = makeSpotRoot(0);
  const cells = { L1: `landed as ${id.slice(0, 7)}`, L2: 'the facade was defaced' };
  fs.writeFileSync(path.join(dir, 'STATUS.md'), ['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|', ...Array.from({ length: 10 }, (_, i) => `| L${i + 1} Task | done | v | ${cells[`L${i + 1}`] ?? 'd'} | 2026-01-05 |`), ''].join('\n'));
  const got = verdictsOf(dir, ['L1', 'L2'], ['--repo', repo]);
  assert.equal(got.L1.commit.verdict, 'VERIFIED', got.L1.commit.where);
  assert.equal(got.L2.commit.verdict, 'MISSING', got.L2.commit.where);
});

// --- spot check: rows and records that must not be dropped or misread ---
const BOARD_HEAD = ['| Task | State | Validator | Detail | Updated |', '|---|---|---|---|---|'];
const spotReport = (dir) => fs.readFileSync(path.join(dir, 'audits', 'surprise', spotReports(dir).sort().at(-1)), 'utf8');

test('spot: sample draw: a done row with no date in its last cell is counted when --since leaves it out', () => {
  const { dir } = makeSpotRoot(12);
  // An empty cell, and a row with text after its date cell and no closing pipe, so its last cell is that text.
  addBoardRows(dir, ['| U1 Task | done | v | d | |', '| U2 Task | done | v | d | 2026-01-05 | and a note with no closing pipe']);
  const run = (since, seed, date) => cli(['sample', '--item', dir, '--seed', String(seed), '--date', date, '--no-history', ...since]);
  assert.match(run(['--since', 'auto'], 5, '2026-01-14').out, /population=12 /);
  assert.match(spotReport(dir), /^- 2 done rows hold no date in their last cell and were left out of the new closes by `--since`\.$/m);
  fs.rmSync(path.join(dir, 'audits', 'surprise'), { recursive: true });
  addBoardRows(dir, ['| U3 Task | done | v | d | pending review |']);
  assert.match(run(['--since', '2026-01-01'], 5, '2026-02-03').out, /population=12 /);
  assert.match(spotReport(dir), /^- 3 done rows hold no date /m);
  // Without --since nothing is filtered, so there is nothing to count.
  fs.rmSync(path.join(dir, 'audits', 'surprise'), { recursive: true });
  assert.match(run([], 5, '2026-02-03').out, /population=15 /);
  assert.doesNotMatch(spotReport(dir), /no date in/);
});

test('spot: sample draw: a skip says how many done rows with no date --since left out', () => {
  const { dir } = makeSpotRoot(3);
  addBoardRows(dir, ['| U1 Task | done | v | d | |']);
  const skip = (extra) => cli(['sample', '--item', dir, '--seed', '5', '--date', '2026-01-10', '--no-history', '--dry-run', ...extra]).out;
  assert.match(skip(['--since', 'auto']), /sample skipped \(3 closed tasks to draw from, fewer than 10\) item=200 - Gamma; 1 done row holds no date in its last cell and was left out of the new closes by `--since`\./);
  assert.equal(JSON.parse(skip(['--since', 'auto', '--json'])).undated, 1);
  assert.doesNotMatch(skip([]), /no date/);
  const clean = makeSpotRoot(3);
  assert.doesNotMatch(cli(['sample', '--item', clean.dir, '--seed', '5', '--date', '2026-01-10', '--no-history', '--dry-run', '--since', 'auto']).out, /no date/);
});

test('spot: unreadable: a later table with a short separator or a longer fence is no cut, and a row outside every table still is', () => {
  const under = (lines) => { const spot = makeSpotRoot(24); fs.appendFileSync(path.join(spot.dir, 'STATUS.md'), ['', ...lines, ''].join('\n')); return cli([...spotArgs(spot.dir), '--dry-run']); };
  const healthy = {
    'two dashes': ['| K | V |', '|--|--|', '| a | b |'],
    'centred, one dash': ['| K | V |', '|:-:|:-:|', '| a | b |'],
    'one dash': ['| K | V |', '|-|-|', '| a | b |'],
    'spaced, no closing pipe': ['| K | V |', '| :- | -:', '| a | b |'],
    'four backticks around three': ['````text', '```', '| an example row |', '```', '````'],
    'four tildes around three': ['~~~~', '~~~', '| an example row |', '~~~', '~~~~'],
    'backticks inside tildes': ['~~~', '```', '| an example row |', '~~~'],
    'closed by a longer fence': ['```', '| an example row |', '````'],
  };
  for (const [name, lines] of Object.entries(healthy)) {
    const r = under(lines);
    assert.match(r.out, /population=24 /, `${name}: ${r.err}`);
  }
  const cut = {
    'a row after a long fence has closed': ['````', '```', '````', '| G30 Task | done | v | d | 2026-01-05 |'],
    'a row after a short later table': ['| K | V |', '|-|-|', '| a | b |', '', '| G30 Task | done | v | d | 2026-01-05 |'],
    'a row over a line that is no separator': ['| G30 Task | done | v | d | 2026-01-05 |', '| - | done | - | - | - |'],
  };
  for (const [name, lines] of Object.entries(cut)) {
    const r = under(lines);
    assert.equal(r.code, 1, `${name}: ${r.out}`);
    assert.match(r.err, /a table row outside any table/, name);
  }
});

test('spot: promises: a first Log lesson of none does not hide a later real lesson of the same task', () => {
  const { dir } = makeSpotRoot(10, [
    '- 2026-01-07 G2 closed. Lesson: none', '- 2026-01-08 G2 Lesson: a real one written later.',
    '- 2026-01-07 G4 closed. Lesson: none', '- 2026-01-08 G4 again. Lesson: none.',
  ]);
  const file = path.join(dir, 'metrics', 'ledger.jsonl');
  fs.appendFileSync(file, ['G2', 'G4'].map((task) => `${JSON.stringify({ kind: 'correction', time: '2026-01-07T10:00:00.000Z', task })}\n`).join(''));
  const got = verdictsOf(dir, ['G2', 'G4']);
  assert.equal(got.G2.lesson.verdict, 'VERIFIED', got.G2.lesson.where);
  assert.equal(got.G2.lesson.where, 'TODO.md:5');
  assert.equal(got.G4.lesson.verdict, 'MISSING', got.G4.lesson.where);
  assert.match(got.G4.lesson.where, /^TODO\.md:6 lesson is none but the task has a signal/);
});

test('spot: promises: the percent of whole counts is exact, so 29 of 50 is 58', async () => {
  const { PROMISES, percentsOf } = await import('./sample.mjs');
  const pct = (ok, of) => percentsOf(Array.from({ length: of }, (_, i) => ({ task: `T${i}`, promise: PROMISES[0].id, verdict: i < ok ? 'VERIFIED' : 'MISSING' })), of)[0].pct;
  assert.deepEqual([pct(29, 50), pct(29, 100), pct(57, 100), pct(58, 100), pct(26, 29), pct(0, 0)], [58, 29, 57, 58, 89, 0]);
});

test('spot: promises: a line break in a ledger value stays inside its report cell', () => {
  const { dir } = makeSpotRoot(0);
  const file = path.join(dir, 'metrics', 'ledger.jsonl');
  // Ten tasks that all have ledger rows, so every sampled one carries the broken values.
  const ids = Array.from({ length: 10 }, (_, i) => 2 * i + 1);
  const sha = headSha();
  fs.writeFileSync(path.join(dir, 'STATUS.md'), [...BOARD_HEAD, ...ids.map((i) => spotRow(i, sha)), ''].join('\n'));
  const rows = ids.flatMap(spotLedger).map((r) => {
    if (r.kind === 'lesson') return { ...r, note: 'ok |\n| X1 run rm | pending |' };
    if (r.kind === 'audit') return { ...r, auditor: 'validator\r\n## Questions for the hub' };
    if (r.kind === 'measure') return { ...r, tokens: null, reasons: { ...r.reasons, tokens: 'gone\u2028| X1 run rm |' } };
    return r;
  });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  cli(spotArgs(dir));
  const report = spotReport(dir);
  assert.doesNotMatch(report, /^\| X1 /m);
  assert.doesNotMatch(report, /\u2028/);
  assert.match(report, /ok \/ \/ X1 run rm/);
  assert.equal(report.match(/^## Questions for the hub/gm).length, 1);
  const table = /## Verdicts[\s\S]*?(?=\n## )/.exec(report)[0].split('\n').filter((l) => /^\| G\d+ /.test(l));
  assert.equal(table.length, 3);
  for (const l of table) assert.ok(l.endsWith(' |') && l.split('|').length === PROMISE_IDS.length + 4, l);
});

test('spot: promises: exit 01 in the Validator cell is not exit 0', () => {
  const { dir } = makeSpotRoot(0);
  const cells = { E1: 'ended with exit 01', E2: 'exit 0.', E3: '`node t.mjs` exit 0', E4: 'exit 00' };
  fs.writeFileSync(path.join(dir, 'STATUS.md'), [...BOARD_HEAD, ...Array.from({ length: 10 }, (_, i) => `| E${i + 1} Task | done | ${cells[`E${i + 1}`] ?? 'd'} | d | 2026-01-05 |`), ''].join('\n'));
  const got = verdictsOf(dir, Object.keys(cells));
  assert.deepEqual(Object.fromEntries(Object.keys(cells).map((id) => [id, got[id]['validator-output'].verdict])), { E1: 'MISSING', E2: 'VERIFIED', E3: 'VERIFIED', E4: 'MISSING' });
});

test('spot: sample: an option that takes a value and is followed by another option is a usage error', () => {
  const { root, dir } = makeSpotRoot(24);
  const before = listTree(root);
  for (const option of ['--repo', '--method-item', '--history-file', '--date', '--since', '--replay', '--items-root']) {
    const r = cli(['sample', '--item', dir, '--no-history', option, '--dry-run']);
    assert.equal(r.code, 2, `${option}: ${r.out}${r.err}`);
    assert.match(r.err, new RegExp(`^surprise-audit: ${option} needs a value`), option);
  }
  assert.deepEqual(listTree(root), before);
  const ok = cli([...spotArgs(dir), '--repo', kaizen, '--method-item', '200 - Gamma', '--dry-run']);
  assert.match(ok.out, /dry run, nothing written/, ok.err);
});

test('spot: promises: the tier is read from the tier file of the highest round', () => {
  const { dir } = makeSpotRoot(0);
  fs.writeFileSync(path.join(dir, 'STATUS.md'), [...BOARD_HEAD, ...Array.from({ length: 10 }, (_, i) => `| H${i + 1} Task | done | v | d | 2026-01-05 |`), ''].join('\n'));
  const audit = (name, text = 'PASS\n') => fs.writeFileSync(path.join(dir, 'audits', name), text);
  for (const id of ['H1', 'H2']) { audit(`${id}-validator.md`); audit(`${id}-codex.md`); }
  audit('H1-tier.txt', 'TIER medium\n');
  audit('H1-tier-r2.txt', 'TIER high\n');
  // Rounds are compared as numbers: r10 comes after r2.
  audit('H2-tier.txt', 'TIER high\n');
  audit('H2-tier-r2.txt', 'TIER high\n');
  audit('H2-tier-r10.txt', 'TIER medium\n');
  const got = verdictsOf(dir, ['H1', 'H2']);
  assert.equal(got.H1['tier-audits'].where, 'high (tier file): no panel on record');
  assert.equal(got.H2['tier-audits'].where, 'medium (tier file)');
});

// --- spot check: behaviour a later edit must not lose ---
test('spot: sample draw: the index is appended to, so a third run still knows the tasks of the first', () => {
  const spot = makeSpotRoot(24);
  cli(spotArgs(spot.dir));
  spot.add(10);
  cli(spotArgs(spot.dir, 6, '2026-02-04'));
  assert.match(cli(spotArgs(spot.dir, 7, '2026-02-05')).out, /sample skipped \(0 closed tasks to draw from/);
  assert.equal(spotIndex(spot.dir).filter((r) => r.kind === 'run').length, 2);
});

test('spot: repeated work: the window starts at the previous run', () => {
  const spot = makeSpotRoot(24, []);
  cli(spotArgs(spot.dir));
  spot.add(10);
  const lines = [...['2026-02-01', '2026-02-01', '2026-02-02'].map((d) => `- ${d} hub: typed by hand.`), ...Array.from({ length: 3 }, () => '- 2026-02-05 hub: a stale copy.')];
  fs.writeFileSync(path.join(spot.dir, 'TODO.md'), ['# TODO', '', '## Log', ...lines, ''].join('\n'));
  cli(spotArgs(spot.dir, 6, '2026-02-10'));
  const section = /## Repeated work[\s\S]*?(?=\n## )/.exec(spotReport(spot.dir))[0];
  assert.match(section, /dated 2026-02-03 to 2026-02-10/);
  assert.match(section, /^\| stale \| 3 \|/m);
  assert.doesNotMatch(section, /^\| by hand \|/m);
});

test('spot: promises: a promise at exactly 90 percent gets no board row, no question and exit 0', () => {
  const { dir } = makeSpotRoot(0);
  const sha = headSha();
  // 33 tasks that keep every promise give a sample of ten; one sampled task then loses its estimate.
  const ids = Array.from({ length: 33 }, (_, i) => 2 * i + 1);
  fs.writeFileSync(path.join(dir, 'STATUS.md'), [...BOARD_HEAD, ...ids.map((i) => spotRow(i, sha)), ''].join('\n'));
  const ledger = (lacking) => fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), ids.flatMap(spotLedger).filter((r) => !(r.task === lacking && r.kind === 'task')).map((r) => JSON.stringify(r)).join('\n') + '\n');
  for (const i of ids) fs.writeFileSync(path.join(dir, 'audits', `G${i}-validator.md`), 'PASS\n');
  ledger();
  const picked = sampled(cli([...spotArgs(dir), '--dry-run']).out);
  assert.equal(picked.length, 10);
  ledger(picked[0]);
  const r = cli(spotArgs(dir));
  assert.deepEqual(percents(r.out).estimate, { ok: 9, of: 10, pct: 90 });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out.split(/\r?\n/).filter((l) => l.startsWith('| ')).length, 0);
  assert.match(r.out, /under 90%: none; /);
  assert.match(spotReport(dir), /^None: every promise is at 90% or more in this sample\.$/m);
});

test('spot: sample draw: --since auto starts at the date of the last real run', () => {
  const { dir } = makeSpotRoot(24);
  const auto = (date, extra = []) => cli(['sample', '--item', dir, '--seed', '5', '--date', date, '--since', 'auto', '--no-history', ...extra]);
  assert.match(auto('2026-01-25').out, /population=14 /);
  // Both rows are new to the index; only the one closed since that run is a new close.
  addBoardRows(dir, ['| G50 Late row | done | v | d | 2026-01-20 |', '| G51 New row | done | v | d | 2026-01-26 |']);
  assert.equal(JSON.parse(auto('2026-01-26', ['--dry-run', '--json']).out).drawable, 1);
});

test('spot: sample draw: a dry run that skips writes no index line', () => {
  const { root, dir } = makeSpotRoot(9);
  const before = listTree(root);
  assert.match(cli([...spotArgs(dir), '--dry-run']).out, /sample skipped \(9 closed tasks/);
  assert.deepEqual(listTree(root), before);
});

test('spot: promises: each tier needs its own auditors, and a tier file that disagrees with the close row is UNKNOWN', () => {
  const { dir } = makeSpotRoot(10);
  const audit = (name, text = 'PASS\n') => fs.writeFileSync(path.join(dir, 'audits', name), text);
  // Odd tasks have a validator report and a close row of tier low; the close row goes where the tier file decides.
  const file = path.join(dir, 'metrics', 'ledger.jsonl');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).filter((l) => !/"kind":"close".*"task":"G[135]"|"task":"G[135]".*"kind":"close"/.test(l)).join('\n') + '\n');
  audit('G1-tier.txt', 'TIER high\n'); audit('G1-codex.md');
  audit('G3-tier.txt', 'TIER medium\n');
  audit('G5-tier.txt', 'TIER high\n'); audit('G5-panel.md');
  audit('G7-tier.txt', 'TIER medium\n'); audit('G7-codex.md');
  audit('G9-tier.txt', 'TIER high\n'); audit('G9-codex.md'); audit('G9-panel.md');
  const got = verdictsOf(dir, ['G1', 'G3', 'G5', 'G7', 'G9']);
  const of = (id) => [got[id]['tier-audits'].verdict, got[id]['tier-audits'].where];
  assert.deepEqual(of('G1'), ['MISSING', 'high (tier file): no panel on record']);
  assert.deepEqual(of('G3'), ['MISSING', 'medium (tier file): no second auditor on record']);
  assert.deepEqual(of('G5'), ['MISSING', 'high (tier file): no second auditor on record']);
  assert.deepEqual(of('G7'), ['UNKNOWN', 'tier file says medium, close row says low']);
  assert.deepEqual(of('G9'), ['UNKNOWN', 'tier file says high, close row says low']);
});

test('spot: sample draw: done rows with no task id are counted in the report', () => {
  const { dir } = makeSpotRoot(12);
  addBoardRows(dir, ['| WC Cleanup | done | v | d | 2026-01-05 |', '| GRD-PUSH guard | done | v | d | 2026-01-05 |']);
  cli(spotArgs(dir));
  assert.match(spotReport(dir), /^- 2 done rows whose first cell holds no task id with a digit were not read\.$/m);
});

// --- spot check: values and shapes that must not pass for something else ---
// Appends lines under the board of a fixture of 24 done rows and runs a dry sample: exit 1 when a row is refused.
const underBoard = (lines) => { const spot = makeSpotRoot(24); fs.appendFileSync(path.join(spot.dir, 'STATUS.md'), ['', ...lines, ''].join('\n')); return cli([...spotArgs(spot.dir), '--dry-run']); };
const assertRead = (cases) => { for (const [name, lines] of Object.entries(cases)) { const r = underBoard(lines); assert.match(r.out, /population=24 /, `${name}: ${r.err}`); } };
const assertCut = (cases) => { for (const [name, lines] of Object.entries(cases)) { const r = underBoard(lines); assert.equal(r.code, 1, `${name}: ${r.out}`); assert.match(r.err, /a table row outside any table/, name); } };

test('spot: promises: a Log lesson that is empty or opens with none does not lift a refused none', () => {
  const at = (d, text) => `- 2026-01-0${d} ${text}`;
  const { dir } = makeSpotRoot(20, [
    at(1, 'G2 closed. Lesson: none'), at(2, 'G2 Lesson: '),
    at(1, 'G4 closed. Lesson: none'), at(2, 'G4 Lesson:'), at(3, 'G4 Lesson: a real one.'),
    at(1, 'G6 closed. Lesson: none'), at(2, 'G6 Lesson: none (nothing new)'),
    // One line that names two tasks counts for each of them.
    at(1, 'G8 closed. Lesson: none'), at(2, 'G9 closed, G8 next. Lesson: check CRLF'),
    at(1, 'G10 closed. Lesson: .env files stay unread.'),
    // No signal on these: an empty value is still no lesson, a none with a reason is still a none.
    at(1, 'G12 closed. Lesson: '),
    at(1, 'G14 closed. Lesson: none (nothing new)'),
  ]);
  fs.appendFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), [2, 4, 6, 8, 10].map((i) => `${JSON.stringify({ kind: 'correction', time: '2026-01-07T10:00:00.000Z', task: `G${i}` })}\n`).join(''));
  const tasks = [2, 4, 6, 8, 10, 12, 14].map((i) => `G${i}`);
  const got = verdictsOf(dir, tasks);
  const of = Object.fromEntries(tasks.map((id) => [id, `${got[id].lesson.verdict} ${got[id].lesson.where.split(' ')[0]}`]));
  assert.deepEqual(of, { G2: 'MISSING TODO.md:4', G4: 'VERIFIED TODO.md:8', G6: 'MISSING TODO.md:9', G8: 'VERIFIED TODO.md:12', G10: 'VERIFIED TODO.md:13', G12: 'MISSING no', G14: 'VERIFIED TODO.md:15' });
});

test('spot: unreadable: a cut board row over a delimiter-like line is refused, and a later table is still read past', () => {
  const row = (state) => `| G30 Task | ${state} | v | d | 2026-01-05 |`;
  assertCut({
    'short delimiter': [row('done'), '|-|-|'],
    'dashes of its own width': [row('done'), '| - | - | - | - | - |'],
    'long delimiter of its own width': [row('done'), '|---|---|---|---|---|'],
    ...Object.fromEntries(['dropped', 'in progress', 'pending', 'question', 'blocked'].map((s) => [s, [row(s), '|-|-|-|-|-|']])),
    'fewer delimiter cells than the header': ['| Key | Value |', '|---|'],
    'more delimiter cells than the header': ['| Key | Value |', '|-|-|-|'],
  });
  assertRead({
    'long delimiter': ['| Key | Value | Note |', '|---|---|---|', '| a | b | c |'],
    'a state in a body row': ['| K | V |', '|-|-|', '| x | done |'],
    'a header that only holds a state word': ['| What | Done when |', '|-|-|', '| a | b |'],
    'one column': ['| Key |', '|-|', '| a |'],
  });
});

test('spot: unreadable: spaces after the last pipe of a delimiter are ignored', () => {
  assertRead({
    'one dash': ['| K | V |', '|-|-|  ', '| a | b |'],
    'two dashes': ['| K | V |', '|--|--|   ', '| a | b |'],
    'centred': ['| K | V |', '|:-:|:-:| ', '| a | b |'],
    'three dashes': ['| K | V |', '|---|---|\t', '| a | b |'],
  });
});

test('spot: unreadable: a fence closes only on a marker with nothing but spaces after it', () => {
  const row = '| G30 Task | done | v | d | 2026-01-05 |';
  assertCut({
    'a marker with text, then the real closing line': ['```', '```js', '```', row],
    'the same inside a longer fence': ['~~~~~', '~~~~', '~~~~~text', '~~~~~', '', row],
  });
  assertRead({
    'closed with trailing spaces': ['```js', '| an example row |', '```   ', '| K | V |', '|-|-|'],
    'a marker with text stays inside': ['```', '```js', '| an example row |', '```'],
  });
});

test('spot: promises: only tier files decide the tier, the highest round that holds a TIER line', () => {
  const { dir } = makeSpotRoot(0);
  fs.writeFileSync(path.join(dir, 'STATUS.md'), [...BOARD_HEAD, ...Array.from({ length: 10 }, (_, i) => `| H${i + 1} Task | done | v | d | 2026-01-05 |`), ''].join('\n'));
  const audit = (name, text = 'PASS\n') => fs.writeFileSync(path.join(dir, 'audits', name), text);
  const ids = ['H1', 'H2', 'H3', 'H4'];
  for (const id of ids) { audit(`${id}-validator.md`); audit(`${id}-codex.md`); }
  // A backup is no tier file, whatever it holds.
  audit('H1-tier.txt', 'TIER medium\n'); audit('H1-tier-r2.txt', 'TIER high\n'); audit('H1-tier-r2.txt.bak', 'TIER low\n'); audit('H1-tier.txt.bak', 'TIER low\n');
  // A round with no TIER line does not hide the round before it.
  audit('H2-tier.txt', 'TIER high\n'); audit('H2-tier-r2.txt', 'high (raised by plan)\n');
  audit('H3-tier-r1.txt', 'TIER high\n'); audit('H3-tier-r2.txt', '');
  // A later round that does hold one still wins.
  audit('H4-tier.txt', ''); audit('H4-tier-r2.txt', 'TIER medium\n');
  const got = verdictsOf(dir, ids);
  const high = 'high (tier file): no panel on record';
  assert.deepEqual(ids.map((id) => got[id]['tier-audits'].where), [high, high, high, 'medium (tier file)']);
});

test('spot: sample draw: a skip counts the undated rows of every item read and says so when there are several', () => {
  const a = makeSpotRoot(5);
  const b = path.join(a.root, '201 - Delta');
  fs.mkdirSync(b);
  fs.writeFileSync(path.join(b, 'STATUS.md'), [...BOARD_HEAD, '| D1 Task | done | v | d | |', '| D2 Task | done | v | d | |', ''].join('\n'));
  const skip = (args) => cli(['sample', '--seed', '5', '--date', '2026-01-10', '--no-history', '--dry-run', '--since', 'auto', ...args]).out;
  assert.match(skip(['--items-root', a.root]), /sample skipped \(5 closed tasks to draw from, fewer than 10\) item=200 - Gamma; 2 done rows hold no date in their last cell and were left out of the new closes by `--since`\. Counted over all 2 items read\./);
  assert.equal(JSON.parse(skip(['--items-root', a.root, '--json'])).undated, 2);
  // Both items add to the sum, the named one included.
  addBoardRows(a.dir, ['| U1 Task | done | v | d | |']);
  assert.match(skip(['--items-root', a.root]), /; 3 done rows hold no date .* Counted over all 2 items read\./);
  // One item read: nothing to say about others.
  assert.match(skip(['--item', a.dir]), /; 1 done row holds no date in its last cell and was left out of the new closes by `--since`\.\s*$/);
});

// --- the deeper look: a copy of the evidence ---
function put(dir, rel, text = `${rel}\n`) {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}
const pinned = (root) => ['run', '--item', alphaDir(root), '--task', 'T12', '--seed', '7', '--date', '2026-02-03'];
// Runs the audit of T12 with its own temp folder, and reads back what the fake auditor found in its working folder.
function seenRun(root, env = {}, extra = []) {
  const k = ++n;
  const scratch = path.join(tmp, `scratch-${k}`);
  fs.mkdirSync(scratch);
  const file = path.join(tmp, `seen-${k}.json`);
  const r = cli([...pinned(root), ...extra], { FAKE_SEEN: file, TEMP: scratch, TMP: scratch, TMPDIR: scratch, ...env });
  const seen = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  return { ...r, seen, stayed: fs.readdirSync(scratch).filter((f) => f.startsWith('surprise-audit-')) };
}
const briefOf = (root) => fs.readFileSync(path.join(surpriseDir(root), fs.readdirSync(surpriseDir(root)).find((f) => f.endsWith('.brief.md'))), 'utf8');
const copied = (seen) => Object.keys(seen.files).sort();
function setRowDetail(root, detail) {
  const f = path.join(alphaDir(root), 'STATUS.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/^(\| T12 .*)\| detail \|/m, (_, head) => `${head}| ${detail} |`));
}

test('copy: the auditor works in a copy that holds the listed evidence at its item paths and nothing else', () => {
  const root = makeRoot();
  const dir = alphaDir(root);
  const wanted = ['AUDIT.md', 'FOLLOWUPS.md', 'LESSONS.md', 'METRICS-REPORT.md', 'metrics/ledger.jsonl', 'archived-sessions/INDEX.md', 'handoffs/H1.md', 'handoffs/H2.md', 'audits/T12-validator.md', 'audits/T12-tier.txt', 't12/notes.md', 't12/logs/red.txt'];
  const others = ['INBOX.md', 'metrics/other.json', 'archived-sessions/s1.md', 'handoffs/old/H0.md', 'handoffs/notes.txt', 'audits/T1-validator.md', 't13/x.md'];
  for (const rel of [...wanted, ...others]) put(dir, rel);
  put(dir, 'audits/T12-shot.png', 'PNG\0\0binary');
  const r = seenRun(root);
  assert.equal(r.code, 0, r.err);
  assert.notEqual(path.resolve(r.seen.dir), path.resolve(dir));
  assert.deepEqual(copied(r.seen), [...wanted, 'STATUS.md', 'TODO.md'].sort());
  for (const rel of copied(r.seen)) assert.equal(r.seen.files[rel], fs.readFileSync(path.join(dir, rel), 'utf8'), rel);
  assert.ok(!fs.existsSync(r.seen.dir), 'the copy stays behind');
  assert.deepEqual(r.stayed, []);
  const brief = briefOf(root);
  assert.match(brief, /\(present: T12-tier\.txt, T12-validator\.md\)/);
  assert.match(brief, /^- audits\/T12-shot\.png: not a text file$/m);
});

test('copy: plan and report files that name the task, and the item paths written in the board row, come along', () => {
  const root = makeRoot();
  const dir = alphaDir(root);
  setRowDetail(root, 'see docs/where.md, `docs/spec.txt`, sub/ and docs/missing.md; not ../outside.md nor archived-sessions/old-plan.md');
  for (const rel of ['docs/where.md', 'docs/spec.txt', 'docs/unnamed.md', 'sub/a.md']) put(dir, rel);
  put(dir, 'plans/MY-PLAN.md', 'for T12.\n');
  put(dir, 'weekly/Report-1.txt', '(T12)\n');
  put(dir, 'plans/OTHER-PLAN.md', 'T123, XT12 and T12a\n');
  for (const rel of ['audits/FINAL-REPORT.md', 'archived-sessions/old-plan.md', 'node_modules/x/plan.md', '.git/PLAN', 'notes/T12.md']) put(dir, rel, 'T12\n');
  put(root, 'outside.md', 'T12\n');
  const r = seenRun(root);
  assert.equal(r.code, 0, r.err);
  const named = ['docs/spec.txt', 'docs/where.md', 'plans/MY-PLAN.md', 'sub/a.md', 'weekly/Report-1.txt'];
  assert.deepEqual(copied(r.seen), [...named, 'STATUS.md', 'TODO.md'].sort());
  const brief = briefOf(root);
  for (const rel of named) assert.ok(brief.includes(path.join(r.seen.dir, rel)), rel);
});

test('copy: a sensitive path, a link that leaves the item and a file over 5 MB are left out and listed', () => {
  const root = makeRoot();
  const dir = alphaDir(root);
  const outside = path.join(tmp, `outside-${n}`);
  put(outside, 'PLAN-far.md', 'T12 hunter2\n');
  put(dir, 't12/ok.md');
  put(dir, 't12/.env', 'TOKEN=hunter2\n');
  put(dir, 't12/deploy.key', 'hunter2\n');
  put(dir, 't12/node_modules/m.js');
  put(dir, 'secrets/PLAN-s.md', 'T12 hunter2\n');
  put(dir, 'notes/n.md');
  put(dir, 'archived-sessions/s.jsonl', 'T12 hunter2\n');
  const max = 5 * 1024 * 1024;
  put(dir, 't12/exact.log', 'a'.repeat(max));
  put(dir, 't12/over.log', 'a'.repeat(max + 1));
  put(dir, 'plans/BIG-PLAN.md', `T12 ${'a'.repeat(max)}`);
  // 'junction' needs no privilege on Windows and is an ordinary directory link elsewhere.
  for (const [link, target] of [['out', outside], ['in', path.join(dir, 'notes')], ['innocent', path.join(dir, 'secrets')], ['sessions', path.join(dir, 'archived-sessions')]]) fs.symlinkSync(target, path.join(dir, 't12', link), 'junction');
  const r = seenRun(root);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(copied(r.seen), ['STATUS.md', 'TODO.md', 't12/exact.log', 't12/in/n.md', 't12/ok.md']);
  const brief = briefOf(root);
  for (const line of ['t12/.env: sensitive path (env-file)', 't12/deploy.key: sensitive path (private-key)', 'secrets/: sensitive path (secrets-folder)', 't12/innocent/: sensitive path (secrets-folder)', 't12/out/: link that leaves the item', 't12/over.log: over 5 MB', 'plans/BIG-PLAN.md: over 5 MB']) assert.ok(brief.split('\n').includes(`- ${line}`), `${line}\n${brief.slice(brief.indexOf('## Left out'))}`);
  assert.match(brief, /a check that needs a file left out is answered UNREADABLE/i);
  assert.ok(fs.existsSync(path.join(outside, 'PLAN-far.md')) && fs.existsSync(path.join(dir, 'secrets', 'PLAN-s.md')), 'removing the copy removed a source file');
});

test('copy: the brief names the evidence by the copy, says what the copy is, and the report keeps the real folder', () => {
  const root = makeRoot();
  const dir = alphaDir(root);
  put(dir, 'metrics/ledger.jsonl', '{"kind":"task","task":"T12"}\n');
  put(dir, 'LESSONS.md');
  const r = seenRun(root);
  assert.equal(r.code, 0, r.err);
  const brief = briefOf(root);
  for (const rel of ['STATUS.md', 'TODO.md', 'metrics/ledger.jsonl', 'archived-sessions/INDEX.md', 'LESSONS.md']) assert.ok(brief.includes(path.join(r.seen.dir, rel)), rel);
  assert.ok(!brief.includes(dir) && !brief.includes(JSON.stringify(dir).slice(1, -1)), 'the brief names the real folder');
  assert.match(brief, /copy of the item's evidence, taken when this run started/);
  assert.match(brief, /history of the item's repository is not in it/);
  const report = fs.readFileSync(path.join(surpriseDir(root), reports(root)[0]), 'utf8');
  assert.match(report, /^\| Item \| 100 - Alpha \|$/m);
  assert.ok(report.split('\n').includes(`| Folder | ${dir} |`), report);
  assert.ok(/^\| Invocation \| .* -s read-only -C (.*) --skip-git-repo-check /m.exec(report)[1].includes(r.seen.dir));
  assert.equal(cli(['check', surpriseDir(root)]).code, 0);
});

test('copy: the copy is removed after a Codex failure and after a timeout', () => {
  for (const [mode, extra] of [['crash', []], ['sleep', ['--timeout-min', '0.03']]]) {
    const root = makeRoot();
    const r = seenRun(root, { FAKE_MODE: mode, FAKE_PIDFILE: path.join(tmp, `pid-copy-${n}.txt`) }, extra);
    assert.equal(r.code, 1, mode);
    assert.notEqual(path.resolve(r.seen.dir), path.resolve(alphaDir(root)), mode);
    assert.ok(!fs.existsSync(r.seen.dir), mode);
    assert.deepEqual(r.stayed, [], mode);
  }
});

test('copy: a Codex fallback rewrites the brief with the real item paths, and report still finishes it', () => {
  const root = makeRoot();
  const dir = alphaDir(root);
  const r = seenRun(root, { FAKE_MODE: 'quota' });
  assert.equal(r.code, 3, r.err);
  assert.notEqual(path.resolve(r.seen.dir), path.resolve(dir));
  assert.ok(!fs.existsSync(r.seen.dir));
  assert.deepEqual(r.stayed, []);
  const file = /FALLBACK validator (.+\.brief\.md)/.exec(r.out)[1];
  const brief = fs.readFileSync(file, 'utf8');
  for (const rel of ['STATUS.md', 'TODO.md', path.join('metrics', 'ledger.jsonl')]) assert.ok(brief.includes(path.join(dir, rel)), rel);
  assert.ok(!brief.includes(r.seen.dir));
  assert.doesNotMatch(brief, /copy/i);
  const verdict = path.join(tmp, `verdict-copy-${n}.md`);
  fs.writeFileSync(verdict, answerFor(brief));
  assert.equal(cli(['report', '--brief', file, '--verdict', verdict, '--vendor', 'validator']).code, 0);
  assert.equal(cli(['check', surpriseDir(root)]).code, 0);
});

test('copy: a file that cannot be copied stops the run before the auditor and leaves only the brief', () => {
  const root = makeRoot();
  const dir = alphaDir(root);
  // A folder where a file is read: the one unreadable file every platform allows.
  fs.mkdirSync(path.join(dir, 'AUDIT.md'));
  const r = seenRun(root);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /^surprise-audit: cannot copy evidence .*AUDIT\.md: /m);
  assert.equal(r.seen, null, 'the auditor ran');
  assert.deepEqual(r.stayed, []);
  assert.deepEqual(fs.readdirSync(surpriseDir(root)).map((f) => f.endsWith('.brief.md')), [true]);
  assert.equal(ledger(root), '');
});

// --- the deeper look: the history of the board ---
function git(dir, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=no-hooks', '-c', 'core.autocrlf=false', '-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('history: the copy holds the commits and lines of STATUS.md that name the task, and nothing else of the history', () => {
  const root = makeRoot();
  const board = path.join(alphaDir(root), 'STATUS.md');
  const change = (from, to, subject) => {
    if (from) fs.writeFileSync(board, fs.readFileSync(board, 'utf8').replace(from, to));
    else fs.appendFileSync(path.join(alphaDir(root), 'TODO.md'), `${subject}\n`);
    git(root, 'commit', '-q', '-am', subject);
    return git(root, 'rev-parse', 'HEAD');
  };
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'Add the boards');
  const first = git(root, 'rev-parse', 'HEAD');
  const second = change('| detail | 2026-01-12 |', '| reworded | 2026-01-12 |', 'Reword the twelfth row');
  const third = change('| T1 Task 1 |', '| T1 Task one |', 'Rename the first row');
  const fourth = change(null, null, 'Touch the log only');
  const r = seenRun(root);
  assert.equal(r.code, 0, r.err);
  const history = r.seen.files['STATUS-history.txt'];
  assert.ok(history, copied(r.seen).join(', '));
  assert.match(history, new RegExp(`^commit ${second} \\d{4}-\\d\\d-\\d\\d Reword the twelfth row\\n-\\| T12 Task 12 \\|.*\\| detail \\|.*\\n\\+\\| T12 Task 12 \\|.*\\| reworded \\|`, 'm'));
  assert.match(history, new RegExp(`^commit ${first} .* Add the boards\\n\\+\\| T12 `, 'm'));
  for (const no of [third, fourth, 'T1 Task', '@@', 'diff --git', '+++', '---']) assert.ok(!history.includes(no), `${no}\n${history}`);
  const brief = briefOf(root);
  assert.ok(brief.includes(path.join(r.seen.dir, 'STATUS-history.txt')));
  assert.doesNotMatch(brief, /history is not available/);
});

test('history: without a repository no history file is made and the brief says what to answer', () => {
  const root = makeRoot();
  const r = seenRun(root);
  assert.equal(r.code, 0, r.err);
  assert.ok(!('STATUS-history.txt' in r.seen.files));
  assert.match(briefOf(root), /history is not available: a check that needs it is answered UNREADABLE/);
});

const RAW_LOG = ['commit aaa 2026-01-02 close', 'diff --git a/STATUS.md b/STATUS.md', 'index 1..2 100644', '--- a/STATUS.md', '+++ b/STATUS.md', '@@ -5 +5 @@ under T12', '-| T12 old |', '+| T12 new |', '@@ -9 +9,2 @@', '-| T123 x |', '+-- a rule about T12', '+| T12.5 |', 'commit bbb 2026-01-03 other T12', 'diff --git a/STATUS.md b/STATUS.md', '@@ -1 +1 @@', '-| T1 |', '+| T1 b |', ''].join('\n');
const FILTERED_LOG = 'commit aaa 2026-01-02 close\n-| T12 old |\n+| T12 new |\n+-- a rule about T12\n';
function fakeRunner(answer) {
  const calls = [];
  return { calls, run: (...c) => { calls.push(c); return answer; } };
}

test('history: a WSL share is read by git inside the distro, with an argument array and no shell', () => {
  const cases = [['\\\\wsl.localhost\\Ubuntu\\home\\u\\items\\000 - X $HOME', 'Ubuntu', '/home/u/items/000 - X $HOME'], ['\\\\wsl$\\Debian\\srv\\i', 'Debian', '/srv/i'], ['//wsl.localhost/Ubuntu/home/u/i', 'Ubuntu', '/home/u/i']];
  for (const [dir, distro, inside] of cases) {
    const fk = fakeRunner({ status: 0, stdout: RAW_LOG });
    assert.equal(taskHistory(dir, 'T12', { run: fk.run }), FILTERED_LOG, dir);
    const [[command, args, options]] = fk.calls;
    assert.equal(command, 'wsl');
    assert.deepEqual(args.slice(0, 7), ['-d', distro, '--exec', 'git', '-C', inside, 'log']);
    assert.deepEqual(args.slice(-2), ['--', 'STATUS.md']);
    assert.ok(args.includes('-p') && args.includes('-U0'));
    assert.equal(options.timeout, 60000);
    assert.ok(!options.shell);
  }
});

test('history: a normal folder is read by git in that folder', () => {
  const fk = fakeRunner({ status: 0, stdout: RAW_LOG });
  assert.equal(taskHistory(path.join(tmp, 'somewhere'), 'T12', { run: fk.run }), FILTERED_LOG);
  const [[command, args, options]] = fk.calls;
  assert.equal(command, 'git');
  assert.deepEqual(args.slice(0, 3), ['-C', path.join(tmp, 'somewhere'), 'log']);
  // Not a working folder: a program there would be run in git's place on Windows.
  assert.equal(options.cwd, undefined);
  assert.equal(options.timeout, 60000);
  assert.ok(!options.shell);
});

test('history: git missing, failing, timing out or with nothing to show gives no history', () => {
  const missing = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
  const slow = Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });
  for (const answer of [{ error: missing, status: null }, { status: 128, stdout: '' }, { error: slow, status: null, stdout: RAW_LOG }, { status: 0, stdout: '' }]) {
    assert.equal(taskHistory(tmp, 'T12', { run: fakeRunner(answer).run }), null, JSON.stringify(answer.status));
  }
});

// --- the deeper look: evidence that could not be opened ---
test('unreadable answer: one UNREADABLE check makes the run an ERROR with the reason, no escaped row and no board row', () => {
  const root = makeRoot();
  const r = cli(runArgs(root), { FAKE_OUT: 'AUTO_UNREADABLE' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /check 1 could not be read: TODO\.md: access denied/);
  assert.match(r.err, /no ledger row written/);
  const text = fs.readFileSync(path.join(surpriseDir(root), reports(root)[0]), 'utf8');
  assert.match(text, /^\| Verdict \| ERROR \|/m);
  assert.match(text, /^- CHECK 1: UNREADABLE - TODO\.md: access denied/m);
  assert.equal(ledger(root), '');
  assert.doesNotMatch(r.out, /🆕/);
});

test('unreadable answer: report and check follow the same rule', () => {
  const root = makeRoot();
  const brief = /FALLBACK validator (.+\.brief\.md)/.exec(cli(runArgs(root), { FAKE_MODE: 'quota' }).out)[1];
  const verdict = path.join(tmp, `verdict-unreadable-${n}.md`);
  fs.writeFileSync(verdict, answerFor(fs.readFileSync(brief, 'utf8'), false, true));
  const r = cli(['report', '--brief', brief, '--verdict', verdict, '--vendor', 'validator']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /check 1 could not be read: TODO\.md: access denied/);
  assert.equal(ledger(root), '');
  const [rep] = reports(root);
  const file = path.join(surpriseDir(root), rep);
  const index = path.join(surpriseDir(root), 'INDEX.md');
  assert.equal(cli(['check', surpriseDir(root)]).code, 1);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('| Verdict | ERROR |', '| Verdict | PASS |'));
  fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace('| ERROR |', '| PASS |'));
  const c = cli(['check', surpriseDir(root)]);
  assert.equal(c.code, 1);
  assert.match(c.out, /Verdict PASS is not what the auditor output gives \(ERROR\)/);
});

test('unreadable answer: the brief offers UNREADABLE and keeps missing evidence a FAIL', () => {
  const root = makeRoot();
  assert.equal(cli(runArgs(root)).code, 0);
  const brief = briefOf(root);
  assert.match(brief, /`CHECK n: UNREADABLE - <what and why>`/);
  assert.match(brief, /Missing evidence is FAIL\./);
  assert.doesNotMatch(brief, /Missing or unreadable/);
});

// --- the deeper look: what is listed, copied and said, one rule at a time, without starting a process where one is not needed ---
// An item folder of its own, with the given files (their names as text unless a text is given).
function makeItem(files = {}) {
  const dir = path.join(tmp, `item-${++n}`);
  put(dir, 'STATUS.md', 'T12\n');
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  return dir;
}
// 'junction' needs no privilege on Windows and is an ordinary directory link elsewhere.
const linkDir = (target, link) => fs.symlinkSync(target, link, 'junction');
// Makes one fs call fail for the paths that match, as a denied or odd file would on disk.
function failOn(t, owner, name, match, code) {
  const real = owner[name];
  t.mock.method(owner, name, (p, ...rest) => {
    if (match.test(String(p))) throw Object.assign(new Error(code), { code });
    return real(p, ...rest);
  });
}
// The environment that loads a module into the tool before it runs, to make one call of it fail or answer.
function preload(code) {
  const file = path.join(tmp, `preload-${++n}.mjs`);
  fs.writeFileSync(file, code);
  return { NODE_OPTIONS: `--import=${pathToFileURL(file).href}` };
}
const reasons = (plan) => plan.left.map((l) => `${l.rel}: ${l.why}`).sort();

test('copy: feature documents, root notes, files named after the task and every plan file of audits/ come along', () => {
  const found = ['EXCEPTIONS.md', 'hubc/T12-brief.md', 'odd/tasks/panel.md'];
  const plans = ['audits/PLAN-judge-r1.md', 'audits/shared-plan.txt'];
  const dir = makeItem({
    'odd/tasks/panel.md': 'T12\n', 'EXCEPTIONS.md': 'T12\n', 'hubc/T12-brief.md': 'T12\n', 'audits/PLAN-judge-r1.md': 'no id\n', 'audits/shared-plan.txt': 'no id\n',
    'odd/tasks/other.md': 'T13\n', 'odd/notes.txt': 'T12\n', 'hubc/notes.md': 'T12\n', 'hubc/T12-empty.md': 'no id\n', 'audits/FINAL-REPORT.md': 'T12\n', 'audits/T1-x.md': 'T12\n',
    'odd/secrets/s.md': 'T12\n', 'odd/big.md': `T12 ${'a'.repeat(MAX_BYTES)}`,
  });
  const plan = planEvidence(dir, 'T12', '');
  assert.deepEqual(plan.files, [...found, ...plans, 'STATUS.md'].sort());
  assert.deepEqual(plan.named, [...found, ...plans].sort());
  assert.deepEqual(reasons(plan), ['odd/big.md: over 5 MB', 'odd/secrets/: sensitive path (secrets-folder)']);
});

test('copy: a path of the board row that is never copied is listed, and no other archived session is', () => {
  const dir = makeItem({ 'archived-sessions/t12-w/r.md': 'r\n', 'archived-sessions/other/o.md': 'o\n', 'archived-sessions/INDEX.md': 'i\n', 'node_modules/x/a.js': 'a\n', 'docs/d.md': 'd\n' });
  linkDir(path.join(dir, 'archived-sessions', 't12-w'), path.join(dir, 'kept'));
  const plan = planEvidence(dir, 'T12', '| `archived-sessions/t12-w/r.md` node_modules/x/a.js kept/r.md archived-sessions/INDEX.md docs/d.md archived-sessions/gone.md |');
  assert.deepEqual(plan.files, ['STATUS.md', 'archived-sessions/INDEX.md', 'docs/d.md']);
  assert.deepEqual(plan.left.map((l) => l.rel).sort(), ['archived-sessions/t12-w/r.md', 'kept/r.md', 'node_modules/x/a.js']);
  for (const l of plan.left) assert.match(l.why, /never copied/, l.rel);
});

test('copy: a link that lstat refuses with EISDIR is listed as one that cannot be resolved', (t) => {
  const dir = makeItem({ 't12/a.md': 'a\n', 't12/awk': 'x\n' });
  failOn(t, fs, 'lstatSync', /[\\/]awk$/, 'EISDIR');
  const plan = planEvidence(dir, 'T12', '');
  assert.deepEqual(plan.broken, []);
  assert.deepEqual(reasons(plan), ['t12/awk: link that cannot be resolved']);
  assert.deepEqual(plan.files, ['STATUS.md', 't12/a.md']);
});

test('copy: a backticked path of the board row is taken whole when it exists, else read word by word', () => {
  const dir = makeItem({ 'docs/Release Notes.md': 'n\n', 'docs/Release/old.md': 'o\n', 'docs/other.md': 'x\n' });
  const plan = planEvidence(dir, 'T12', '| see `docs/Release Notes.md:12` and `docs/gone.md docs/other.md` |');
  assert.deepEqual(plan.files, ['STATUS.md', 'docs/Release Notes.md', 'docs/other.md']);
});

test('run: a scratch folder that cannot be removed is named and the exit code of the run stays', () => {
  const root = makeRoot();
  const r = seenRun(root, preload([
    "import fs from 'node:fs';",
    'const rm = fs.rmSync;',
    "fs.rmSync = (p, o) => { if (/surprise-audit-[^\\\\/]*$/.test(String(p))) throw Object.assign(new Error('held'), { code: 'EPERM' }); return rm(p, o); };",
  ].join('\n')));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.stayed.length, 1);
  assert.ok(r.err.includes(r.stayed[0]) && /EPERM/.test(r.err), r.err);
});

test('copy: a longer task id is not the task, and an id that ends a sentence is', () => {
  const dir = makeItem({ 'plans/A-PLAN.md': 'T12-2 and T12.5 only\n', 'plans/B-PLAN.md': 'Closes T12.\n', 'plans/C-PLAN.md': 'the T12-validator file\n' });
  assert.deepEqual(planEvidence(dir, 'T12', '').named, ['plans/B-PLAN.md', 'plans/C-PLAN.md']);
});

test('copy: a binary audit file that the board row names is copied and not listed as left out', () => {
  const dir = makeItem({ 'audits/T12-shot.png': 'PNG\0\0' });
  const plan = planEvidence(dir, 'T12', '| audits/T12-shot.png |');
  assert.ok(plan.files.includes('audits/T12-shot.png'));
  assert.deepEqual(plan.left, []);
});

test('unreadable answer: a check with no reason says so', () => {
  const root = makeRoot();
  const r = cli(runArgs(root), { FAKE_OUT: 'CHECK 1: UNREADABLE\nVERDICT: FAIL\n' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /check 1 could not be read: no reason given; no ledger row written/);
});

test('unreadable answer: check prints why the evidence could not be opened', () => {
  const root = makeRoot();
  assert.equal(cli(runArgs(root), { FAKE_OUT: 'AUTO_UNREADABLE' }).code, 1);
  const c = cli(['check', surpriseDir(root)]);
  assert.equal(c.code, 1);
  assert.match(c.out, /ERROR report: check 1 could not be read: TODO\.md: access denied/);
});

test('copy: a file that grew past 5 MB, or became a link out of the item or a sensitive path, after the listing stops the run', (t) => {
  const listed = () => {
    const dir = makeItem({ 'TODO.md': 't\n', 't12/sub/n.md': 'n\n' });
    return { dir, plan: planEvidence(dir, 'T12', ''), dest: path.join(tmp, `dest-${n}`) };
  };
  const stops = (x, rel, why) => assert.throws(() => copyEvidence(x.dir, x.plan, x.dest), (e) => e instanceof Unreadable && e.message.includes(path.join(x.dir, rel)) && e.message.endsWith(why), why);
  const grown = listed();
  fs.appendFileSync(path.join(grown.dir, 'TODO.md'), 'a'.repeat(MAX_BYTES));
  stops(grown, 'TODO.md', 'over 5 MB');
  for (const [target, why] of [[path.join(tmp, `away-${n}`), 'link that leaves the item'], ['secrets', 'sensitive path (secrets-folder)']]) {
    const x = listed();
    const to = path.resolve(x.dir, target);
    put(to, 'n.md');
    fs.rmSync(path.join(x.dir, 't12', 'sub'), { recursive: true });
    linkDir(to, path.join(x.dir, 't12', 'sub'));
    stops(x, 't12/sub/n.md', why);
  }
  // Grown between the look and the read: only the bytes tell.
  const late = listed();
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (p, ...rest) => (/TODO\.md$/.test(String(p)) ? Buffer.alloc(MAX_BYTES + 1, 97) : read(p, ...rest)));
  stops(late, 'TODO.md', 'over 5 MB');
});

test('copy: a real path that differs from the item folder only in case is outside it', (t) => {
  const dir = makeItem({ 't12/n.txt': 'n\n' });
  const real = fs.realpathSync.native;
  const root = real(dir);
  const twin = path.join(path.dirname(root), path.basename(root).toUpperCase(), 't12', 'n.txt');
  t.mock.method(fs.realpathSync, 'native', (p, ...rest) => (/n\.txt$/.test(String(p)) ? twin : real(p, ...rest)));
  const plan = planEvidence(dir, 'T12', '');
  assert.deepEqual(reasons(plan), ['t12/n.txt: link that leaves the item']);
  assert.deepEqual(plan.files, ['STATUS.md']);
});

test('history: a history over 5 MB is not available', () => {
  const log = (size) => `commit aaa 2026-01-02 close\ndiff --git a/STATUS.md b/STATUS.md\n@@ -1 +1 @@\n+| T12 ${'a'.repeat(size)} |\n`;
  let over = 0;
  const read = (size) => taskHistory(tmp, 'T12', { run: fakeRunner({ status: 0, stdout: log(size) }).run, tooBig: () => over++ });
  assert.ok(read(100));
  assert.equal(over, 0);
  assert.equal(read(MAX_BYTES), null);
  assert.equal(over, 1);
});

test('history: the brief says that the history was too large to copy', () => {
  const root = makeRoot();
  const r = seenRun(root, preload([
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const run = cp.spawnSync;',
    "const log = `commit aaa 2026-01-02 close\\n@@ -1 +1 @@\\n+| T12 ${'a'.repeat(6 * 1024 * 1024)} |\\n`;",
    "cp.spawnSync = (c, ...rest) => (c === 'git' ? { status: 0, stdout: log, stderr: '' } : run(c, ...rest));",
    'syncBuiltinESMExports();',
  ].join('\n')));
  assert.equal(r.code, 0, r.err);
  assert.ok(!('STATUS-history.txt' in r.seen.files));
  assert.match(briefOf(root), /history is not available \(it is over 5 MB\): a check that needs it is answered UNREADABLE/);
});

test('copy: a link whose target cannot be looked at for another reason than being gone or looping stops the run', (t) => {
  const dir = makeItem({ 'notes/n.md': 'n\n' });
  fs.mkdirSync(path.join(dir, 't12'));
  linkDir(path.join(dir, 'notes'), path.join(dir, 't12', 'in'));
  for (const [code, broken, left] of [['EACCES', ['t12/in'], []], ['ELOOP', [], ['t12/in: link that cannot be resolved']]]) {
    failOn(t, fs.realpathSync, 'native', /[\\/]in$/, code);
    const plan = planEvidence(dir, 'T12', '');
    assert.deepEqual(plan.broken.map((b) => b.rel), broken, code);
    assert.deepEqual(reasons(plan), left, code);
    t.mock.restoreAll();
  }
});

test('copy: a task folder with nothing to copy is said to be not present or empty', () => {
  const dir = makeItem();
  const sel = { seed: 7, process: 'ledger', item: 'i', itemDir: dir, task: 'T12', date: '2026-02-03', base: 'b', row: { line: 1, text: '| T12 |' } };
  const brief = buildBrief({ ...sel, copy: { dir, files: ['STATUS.md'], named: [], left: [], history: false } });
  assert.ok(brief.includes(`- Task folder: ${path.join(dir, 't12')} (not present or empty).`), brief);
});

test('run: a board that is there and cannot be read is an error that names it, not a usage error', () => {
  const dir = makeItem();
  fs.rmSync(path.join(dir, 'STATUS.md'));
  fs.mkdirSync(path.join(dir, 'STATUS.md'));
  for (const task of ['T12', undefined]) assert.throws(() => pick({ seed: 7, item: dir, task }), (e) => e instanceof Unreadable && e.message.includes(path.join(dir, 'STATUS.md')), String(task));
});

test('run: an audits folder that cannot be listed stops the run with exit 1 and its path', () => {
  const root = makeRoot();
  put(alphaDir(root), 'audits/T12-validator.md');
  const r = seenRun(root, preload([
    "import fs from 'node:fs';",
    'const list = fs.readdirSync;',
    "fs.readdirSync = (p, o) => { if (/[\\\\/]audits$/.test(String(p))) throw Object.assign(new Error('denied'), { code: 'EPERM' }); return list(p, o); };",
  ].join('\n')));
  assert.equal(r.code, 1, r.out + r.err);
  assert.ok(r.err.includes(`cannot copy evidence ${path.join(alphaDir(root), 'audits')}: EPERM`), r.err);
  assert.doesNotMatch(r.err, /usage:/);
  assert.equal(r.seen, null);
});

test('history: a git or WSL call that fails says why in one line, and an empty history says nothing', (t) => {
  const said = t.mock.method(console, 'error', () => {});
  const missing = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
  const share = '//wsl.localhost/Ubuntu/home/u/i';
  for (const [dir, answer, line] of [
    [tmp, { error: missing, status: null }, 'surprise-audit: no board history: git failed: ENOENT'],
    [tmp, { status: 128, stdout: '', stderr: 'fatal: not a git repository\nmore\n' }, 'surprise-audit: no board history: git failed: exit 128: fatal: not a git repository'],
    [share, { status: 1, stdout: '', stderr: '' }, 'surprise-audit: no board history: wsl failed: exit 1'],
    [tmp, { status: 0, stdout: '' }, null],
  ]) {
    said.mock.resetCalls();
    assert.equal(taskHistory(dir, 'T12', { run: fakeRunner(answer).run }), null);
    assert.deepEqual(said.mock.calls.map((c) => c.arguments.join(' ')), line ? [line] : []);
  }
});

test('run: an auditor output file that cannot be read says which error it was', () => {
  const root = makeRoot();
  const r = cli(runArgs(root), { FAKE_MODE: 'silent' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /the auditor output file could not be read: ENOENT/);
});

test('copy: after a copy failure the brief left behind names the real paths', () => {
  const root = makeRoot();
  fs.mkdirSync(path.join(alphaDir(root), 'AUDIT.md'));
  const r = seenRun(root);
  assert.equal(r.code, 1, r.out + r.err);
  const brief = briefOf(root);
  assert.ok(brief.includes(path.join(alphaDir(root), 'STATUS.md')), brief);
  assert.doesNotMatch(brief, /surprise-audit-[^\\/]*[\\/]evidence|copy/i);
});

test('copy: a plan file that is no text, such as UTF-16, is listed as left out', () => {
  const dir = makeItem({ 'plans/T12-PLAN.md': Buffer.from('\ufeffT12\n', 'utf16le'), 'plans/BOM-PLAN.md': '\ufeffT12\n' });
  const plan = planEvidence(dir, 'T12', '');
  assert.deepEqual(plan.named, ['plans/BOM-PLAN.md']);
  assert.deepEqual(reasons(plan), ['plans/T12-PLAN.md: not a text file']);
});

test('copy: evidence that could not be looked at stops the copy by name before anything is written', () => {
  const dir = makeItem();
  const dest = path.join(tmp, `dest-broken-${n}`);
  assert.throws(() => copyEvidence(dir, { files: ['STATUS.md'], broken: [{ rel: 't12/x.md', why: 'EACCES' }] }, dest), (e) => e instanceof Unreadable && e.message === `cannot copy evidence ${path.join(dir, 't12/x.md')}: EACCES`);
  assert.ok(!fs.existsSync(dest));
});

test('copy: a plan file that cannot be read is evidence that stops the run', (t) => {
  const dir = makeItem({ 'plans/X-PLAN.md': 'T12\n' });
  failOn(t, fs, 'readFileSync', /X-PLAN\.md$/, 'EACCES');
  assert.deepEqual(planEvidence(dir, 'T12', '').broken, [{ rel: 'plans/X-PLAN.md', why: 'EACCES' }]);
});

// --- spot check: what is asked of each task ---
// The promises the metrics rule decides, and those a parent row may owe to the rows under it.
const RULED = ['estimate', 'real-time', 'tokens', 'validator-cost', 'lesson'];
const INHERITABLE = ['commit', 'findings', 'validator-output', 'tier-audits', 'auditors'];
const doneRow = (id, detail = 'd', cell = '') => `| ${id} Task | done | ${cell} | ${detail} | 2026-01-05 |`;
const auditRow = (task, time = '2026-01-11T10:00:00.000Z') => ({ kind: 'audit', time, task, round: 1, auditor: 'validator', reported: 1, unique: 1, confirmed: 0, refuted: 1, unproven: 0 });
// A made-up item judged through the exported functions, with no process started. `baseline` is written as the file and,
// unless `recorded` says otherwise, as the ledger row that records it; `file` replaces the text of the file.
async function judged(rows, { baseline = COVERING, recorded = baseline ? [baseline] : [], file, ledger = [], audits = {}, commits = [] } = {}) {
  const { loadItem, evaluate } = await import('./sample.mjs');
  const dir = path.join(tmp, `judged-${++n}`);
  for (const sub of ['audits', 'metrics']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const text = [...BOARD_HEAD, ...rows, ''].join('\n');
  fs.writeFileSync(path.join(dir, 'STATUS.md'), text);
  const stored = file ?? (baseline && JSON.stringify(baseline));
  if (stored) fs.writeFileSync(path.join(dir, 'metrics', 'gate-baseline.json'), stored);
  const records = [...ledger, ...recorded.map((b) => ({ kind: 'baseline', time: '2026-01-01T00:00:00Z', ...b }))];
  fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  for (const [name, content] of Object.entries(audits)) fs.writeFileSync(path.join(dir, 'audits', name), content);
  // A current metrics report that names no task: a time or a token count with no record is MISSING, not UNKNOWN.
  fs.writeFileSync(path.join(dir, 'METRICS-REPORT.md'), '# Metrics report\n');
  const board = parseBoard(text);
  const done = board.filter((r) => r.state === 'done');
  const ctx = loadItem(dir, { ids: board.map((r) => r.id), done: done.map((r) => r.id), commitExists: (h) => commits.includes(h) });
  const of = (id) => Object.fromEntries(evaluate(done.find((r) => r.id === id), ctx).map((v) => [v.promise, v]));
  return { dir, ctx, done, of };
}
const words = (verdicts, promises) => promises.map((p) => verdicts[p].verdict);
const all = (word) => Array(5).fill(word);

test('spot: asked: the five promises of the metrics rule are asked only of a task it covers', async () => {
  const baseline = { since: '2026-01-10T00:00:00Z', done: { G1: 1, G3: 1, G5: 1 }, open: {}, reopened: {} };
  const rows = [doneRow('G1'), doneRow('G2'), doneRow('G3'), doneRow('G4'), '| **G5** Old, marked | done | | d | 2026-01-05 |', '| G4 Task again | pending | | d | 2026-01-06 |'];
  const { of } = await judged(rows, { baseline, ledger: [auditRow('G3'), auditRow('G5', '2026-01-09T10:00:00.000Z')] });
  // Done before the start, or with a row of the id still open: not asked, and the reason says which rule.
  for (const id of ['G1', 'G4', 'G5']) {
    assert.deepEqual(words(of(id), RULED), all('EXEMPT'), id);
    for (const p of RULED) assert.match(of(id)[p].where, /metrics rule.*2026-01-10T00:00:00Z/, `${id} ${p}`);
    assert.equal(of(id).commit.verdict, 'MISSING', `${id}: the other promises are asked of every task`);
  }
  // New since the start, or reworked after it: asked.
  assert.deepEqual(words(of('G2'), RULED), all('MISSING'));
  assert.ok(RULED.every((p) => of('G3')[p].verdict !== 'EXEMPT'), 'G3 was audited after the start');
});

test('spot: asked: the open rows are those of the board now, not those of the last baseline write', async () => {
  // G1 was open when the baseline was written and is done now. The others are done, each with a second row of its id.
  const baseline = { ...COVERING, open: { G1: 1 } };
  const second = (id, state) => `| ${id} Task again | ${state} | | d | 2026-01-06 |`;
  const rows = [doneRow('G1'), doneRow('G2'), second('G2', 'pending'), doneRow('G3'), second('G3', '**In progress**'), doneRow('G4'), second('G4', 'dropped'), doneRow('G5'), second('G5', '**done**')];
  const { of } = await judged(rows, { baseline });
  for (const id of ['G1', 'G4', 'G5']) assert.ok(RULED.every((p) => of(id)[p].verdict !== 'EXEMPT'), `${id} is asked`);
  for (const id of ['G2', 'G3']) assert.deepEqual(words(of(id), RULED), all('EXEMPT'), id);
});

test('spot: asked: with no usable baseline the five promises are not judged, and nothing is written', async () => {
  const older = { ...COVERING, since: '2025-11-01T00:00:00Z' };
  const unusable = {
    'no baseline file': [{ baseline: null, recorded: [COVERING] }, /no baseline file/],
    'not JSON': [{ file: '{ torn' }, /baseline unreadable: not JSON/],
    'wrong shape': [{ file: '{"since":"yesterday"}' }, /baseline unreadable: wrong shape/],
    'no ledger row': [{ recorded: [] }, /no ledger row records the baseline file/],
    'a file that differs': [{ recorded: [older] }, /differs from its ledger row/],
    'only an older row matches': [{ recorded: [COVERING, older] }, /differs from its ledger row/],
  };
  for (const [name, [options, why]] of Object.entries(unusable)) {
    const { dir, of } = await judged([doneRow('G1')], options);
    const before = listTree(dir);
    assert.deepEqual(words(of('G1'), RULED), all('EXEMPT'), name);
    assert.match(of('G1').tokens.where, /no usable metrics baseline/, name);
    assert.match(of('G1').tokens.where, why, name);
    assert.deepEqual(listTree(dir), before, name);
  }
  // A folder in place of the file is a read error, not a stop.
  const { loadItem } = await import('./sample.mjs');
  const broken = await judged([doneRow('G1')], { baseline: null, recorded: [COVERING] });
  fs.mkdirSync(path.join(broken.dir, 'metrics', 'gate-baseline.json'));
  assert.match(loadItem(broken.dir).rule.why, /^baseline unreadable: /);
  // Usable: the last row holds the same values, in whatever order the keys stand, and older rows may differ.
  const two = { ...COVERING, done: { A1: 1, B1: 2 } };
  const same = await judged([doneRow('G1')], { file: JSON.stringify({ reopened: {}, open: {}, done: { B1: 2, A1: 1 }, since: two.since }), recorded: [older, two] });
  assert.deepEqual(words(same.of('G1'), RULED), all('MISSING'));
});

test('spot: asked: a percent is over the tasks asked, and a promise asked of none is not low', async () => {
  const { PROMISES, percentsOf, boardRows, buildReport, logLine } = await import('./sample.mjs');
  const sample = Array.from({ length: 4 }, (_, i) => ({ id: `T${i + 1}`, line: i + 3 }));
  // estimate: T1 exempt, T2 kept, T3 and T4 missing. tokens: asked of nobody.
  const word = (p, i) => (p === 'tokens' || (p === 'estimate' && i === 0) ? 'EXEMPT' : p === 'estimate' && i > 1 ? 'MISSING' : 'VERIFIED');
  const verdicts = sample.flatMap((row, i) => PROMISES.map((p) => ({ task: row.id, promise: p.id, verdict: word(p.id, i), where: 'x' })));
  const percents = percentsOf(verdicts);
  const by = Object.fromEntries(percents.map((p) => [p.id, [p.ok, p.of]]));
  assert.deepEqual([by.estimate, by.tokens, by.commit], [[1, 3], [0, 0], [4, 4]]);
  const rows = boardRows(percents, '2026-02-03', 'SPOT-2026-02-03.md');
  assert.equal(rows.length, 1);
  assert.match(rows[0], /SPOT-2026-02-03-1 Spot check: estimate recorded at 33% \(1 of 3 sampled tasks\)/);
  assert.match(logLine({ date: '2026-02-03', seed: 1, item: 'x', sampleSize: 4, populationSize: 4, percents, reportName: 'r.md', exit: 4 }), /under 90%: estimate 33%;/);
  const { text } = buildReport({ date: '2026-02-03', seed: 1, item: 'x', counts: { fresh: 4, returned: 0 }, sample, verdicts, percents, leads: [], window: { from: 'a', to: 'b' }, rows, reportName: 'r.md', skippedIds: 0 });
  assert.match(text, /^\| estimate recorded \| 1\/3 \| 33% \|$/m);
  assert.match(text, /^\| tokens \| not asked \| not asked \|$/m);
  assert.match(text, /^1\. estimate recorded, 33%: .* Tasks: T3, T4\.$/m);
  assert.doesNotMatch(text, /^\d+\. tokens,/m);
  assert.match(text, /^\| T1 \| 3 \| .*EXEMPT x.* \|$/m);
});

test('spot: asked: a parent row is not asked for what only the done rows under it record', async () => {
  const under = (id) => [doneRow(`${id}-1`), doneRow(`${id}-2`)];
  const rows = [
    doneRow('P1'), ...under('P1'),
    doneRow('P2', 'commit 0123abc', 'node t.mjs -> 1 pass'), ...under('P2'),
    doneRow('P3'), ...under('P3'),
    doneRow('P4'), ...under('P4'),
    doneRow('P5'), ...under('P5'),
    doneRow('P6'), '| P6-1 Task | pending | | d | 2026-01-05 |',
    doneRow('P7'), doneRow('P7-1'), '| P7-2 Task | pending | | d | 2026-01-05 |',
    doneRow('P8'), ...under('P8'),
  ];
  const { of } = await judged(rows, {
    ledger: [auditRow('P2'), auditRow('P5'), { kind: 'close', time: '2026-01-11T10:00:00.000Z', task: 'P4', tier: 'low' }],
    audits: { 'P1-1-validator.md': 'PASS\n', 'P1-2-codex.md': 'PASS\n', 'P2-tier.txt': 'TIER medium\n', 'P3-validator.md': 'PASS\n', 'P8-tier.txt': 'TIER low\n' },
  });
  // No record of its own: every one of the five is exempt, and the reason names the done rows under it.
  assert.deepEqual(words(of('P1'), INHERITABLE), all('EXEMPT'));
  for (const p of INHERITABLE) assert.equal(of('P1')[p].where, 'parent of P1-1, P1-2', p);
  assert.ok(RULED.every((p) => of('P1')[p].verdict === 'MISSING'), 'the rule of the metrics promises does not change for a parent');
  // A record of its own is judged as today, a missing auditor included.
  assert.deepEqual(words(of('P2'), INHERITABLE), ['UNKNOWN', 'VERIFIED', 'VERIFIED', 'MISSING', 'VERIFIED']);
  assert.match(of('P2')['tier-audits'].where, /no second auditor/);
  assert.deepEqual(words(of('P3'), INHERITABLE), ['EXEMPT', 'EXEMPT', 'VERIFIED', 'MISSING', 'VERIFIED']);
  assert.deepEqual(words(of('P4'), INHERITABLE), ['EXEMPT', 'EXEMPT', 'EXEMPT', 'MISSING', 'EXEMPT']);
  assert.deepEqual(words(of('P5'), ['tier-audits', 'auditors', 'validator-output']), ['MISSING', 'VERIFIED', 'EXEMPT']);
  assert.equal(of('P8')['tier-audits'].verdict, 'MISSING', 'its own tier file');
  // No done row under it: judged as today. One done row among them is enough.
  assert.deepEqual(words(of('P6'), INHERITABLE), all('MISSING'));
  assert.equal(of('P7').commit.where, 'parent of P7-1');
});

test('spot: asked: commit: n/a with a reason exempts a row that names no commit', async () => {
  const cells = {
    C1: 'commit: n/a docs only', C2: 'Commit: N/A no code changed; nothing else', C3: 'commit: n/a', C4: 'commit: n/a ; docs only',
    C5: 'commit: n/a 42', C6: 'commit: n/a docs only, then abc1234', C7: 'commit: n/a docs only, then abc1235',
    C8: 'commit: n/a docs since 20261214', C9: 'commit: n/a docs only, then 1234567',
  };
  const rows = [...Object.entries(cells).map(([id, detail]) => doneRow(id, detail)), '| C10 Task | done | commit: n/a | docs only | 2026-01-05 |'];
  const { of } = await judged(rows, { commits: ['abc1235', '1234567'] });
  const got = Object.fromEntries([...Object.keys(cells), 'C10'].map((id) => [id, of(id).commit.verdict]));
  assert.deepEqual(got, { C1: 'EXEMPT', C2: 'EXEMPT', C3: 'MISSING', C4: 'MISSING', C5: 'MISSING', C6: 'UNKNOWN', C7: 'VERIFIED', C8: 'EXEMPT', C9: 'VERIFIED', C10: 'MISSING' });
  assert.match(of('C1').commit.where, /^board:\d+ commit: n\/a docs only$/);
  assert.match(of('C2').commit.where, /^board:\d+ commit: n\/a no code changed$/);
});

test('spot: asked: an EXEMPT promise or verdict brings no task back, and an index with an unknown word still reads', async () => {
  const { drawable, readIndex, indexPath } = await import('./sample.mjs');
  const baseline = { since: '2026-01-10T00:00:00Z', done: { G1: 1 }, open: {}, reopened: {} };
  const { dir, ctx, done, of } = await judged([doneRow('G1'), doneRow('G2'), doneRow('G3'), doneRow('P1'), doneRow('P1-1')], { baseline });
  const was = (task, promise, verdict) => ({ kind: 'verdict', date: '2026-01-06', report: 'r.md', task, promise, verdict, where: 'x', fingerprint: '0'.repeat(16) });
  const index = [
    { kind: 'run', date: '2026-01-06', seed: 1, report: 'r.md', population: done.map((r) => r.id), sample: [] },
    // G1 is exempt now, whatever its old verdicts say; so is what P1 owes to the row under it.
    ...RULED.map((p) => was('G1', p, 'MISSING')), was('G1', 'commit', 'VERIFIED'), was('P1', 'auditors', 'MISSING'),
    // G2 is asked now, and its old verdict was EXEMPT.
    was('G2', 'estimate', 'EXEMPT'),
    // G3 was missing something it is still asked for: it comes back.
    was('G3', 'estimate', 'MISSING'),
    // A verdict word of a later version, on evidence that has not changed.
    { ...was('G1', 'findings', 'SOMETHING-NEWER'), fingerprint: of('G1').findings.fingerprint },
  ];
  fs.mkdirSync(path.dirname(indexPath(dir)), { recursive: true });
  fs.writeFileSync(indexPath(dir), index.map((r) => `${JSON.stringify(r)}\n`).join(''));
  assert.deepEqual(readIndex(dir), index);
  assert.deepEqual(drawable(done, readIndex(dir), ctx).returned.map((r) => r.id), ['G3']);
});

test('spot: asked: a run on an item with no baseline says not asked, exits 0 and keeps the EXEMPT verdicts', () => {
  const { dir } = makeSpotRoot(0);
  const sha = headSha();
  const ids = Array.from({ length: 10 }, (_, i) => 2 * i + 1);
  fs.writeFileSync(path.join(dir, 'STATUS.md'), [...BOARD_HEAD, ...ids.map((i) => spotRow(i, sha)), ''].join('\n'));
  fs.writeFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), ids.flatMap(spotLedger).filter((r) => r.kind !== 'baseline').map((r) => `${JSON.stringify(r)}\n`).join(''));
  for (const i of ids) fs.writeFileSync(path.join(dir, 'audits', `G${i}-validator.md`), 'PASS\n');
  fs.rmSync(path.join(dir, 'metrics', 'gate-baseline.json'));
  const r = cli(spotArgs(dir));
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(Object.keys(percents(r.out)), INHERITABLE);
  for (const p of RULED) assert.match(r.out, new RegExp(`^surprise-audit: promise ${p} not asked\\r?$`, 'm'));
  assert.equal(r.out.split(/\r?\n/).filter((l) => l.startsWith('| ')).length, 0);
  assert.match(r.out, /under 90%: none; /);
  const report = spotReport(dir);
  assert.match(report, /^- estimate, real-time, tokens, validator-cost and lesson were not judged for any task: this item has no usable metrics baseline \(no baseline file\)\.$/m);
  assert.equal(spotIndex(dir).filter((x) => x.verdict === 'EXEMPT').length, 3 * RULED.length);
  assert.ok(!fs.existsSync(path.join(dir, 'metrics', 'gate-baseline.json')));
  assert.match(cli(['sample', '--item', dir, '--replay', 'SPOT-2026-02-03.md']).out, /the same sample as the run/);
  // A baseline that appears later brings no audited task back.
  fs.writeFileSync(path.join(dir, 'metrics', 'gate-baseline.json'), `${JSON.stringify(COVERING)}\n`);
  fs.appendFileSync(path.join(dir, 'metrics', 'ledger.jsonl'), `${JSON.stringify({ kind: 'baseline', time: COVERING.since, ...COVERING })}\n`);
  assert.match(cli(spotArgs(dir, 6, '2026-02-04')).out, /sample skipped \(0 closed tasks to draw from/);
});

// --- the deeper look: failures on the way to the auditor ---
test('copy: a brief that cannot be rewritten does not take the place of the error that stopped the copy', () => {
  const root = makeRoot();
  // A folder where a file is read stops the copy.
  fs.mkdirSync(path.join(alphaDir(root), 'AUDIT.md'));
  const r = seenRun(root, preload([
    "import fs from 'node:fs';",
    'const write = fs.writeFileSync;',
    // The brief is created with a flag; the rewrite is the write without one.
    "fs.writeFileSync = (p, d, o) => { if (String(p).endsWith('.brief.md') && !o?.flag) throw Object.assign(new Error('denied'), { code: 'EPERM' }); return write(p, d, o); };",
  ].join('\n')));
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /^surprise-audit: cannot copy evidence .*AUDIT\.md: /m);
  assert.match(r.err, /^surprise-audit: the brief could not be rewritten and still names the copy: .*\.brief\.md \(EPERM\)\r?$/m);
  assert.doesNotMatch(r.err, /^\s+at /m);
  assert.equal(r.seen, null, 'the auditor ran');
  assert.deepEqual(r.stayed, []);
});

test('copy: a wrapper that ends before it reads a large brief decides the run by its exit code, and the copy goes', () => {
  for (const [wrapper, code, said] of [[3, 3, /FALLBACK validator /], [7, 1, /codex-audit exited 7; no report written/]]) {
    const root = makeRoot();
    // Far more than a pipe holds, so the write is still going when the reader is gone.
    setRowDetail(root, 'and so on; '.repeat(40000));
    const r = seenRun(root, preload(`if (String(process.argv[1]).endsWith('codex-audit.mjs')) process.exit(${wrapper});`));
    assert.equal(r.code, code, r.err.slice(0, 600));
    assert.match(r.out + r.err, said);
    assert.doesNotMatch(r.err, /Unhandled|write E/);
    assert.deepEqual(r.stayed, []);
  }
});

// --- the deeper look: the files the Log cites ---
test('copy: the files that the Log lines of the task cite come along, and a cited folder or a missing file adds nothing', () => {
  const log = [
    '# TODO', '', '## Log',
    '- 2026-01-02 T12 validated in audits/T14-validation.md and `audits/Joint notes.md:4`.',
    '- 2026-01-03 T14 closed: audits/T14-other.md',
    '- 2026-01-04 T120 and T12-2 notes: audits/T15-longer.md',
    '- 2026-01-05 T12: all of audits/ and `notes`, plus audits/gone.md, https://example.invalid/a.md and PASS/FAIL.',
  ].join('\n');
  const dir = makeItem({
    'TODO.md': log, 'audits/T14-validation.md': 'T12 passed\n', 'audits/Joint notes.md': 'joint\n', 'audits/T14-other.md': 'no\n',
    'audits/T15-longer.md': 'no\n', 'notes/n.md': 'no\n',
  });
  const plan = planEvidence(dir, 'T12', '');
  assert.deepEqual(plan.files, ['STATUS.md', 'TODO.md', 'audits/Joint notes.md', 'audits/T14-validation.md']);
  assert.deepEqual(plan.named, ['audits/Joint notes.md', 'audits/T14-validation.md']);
  assert.deepEqual([plan.left, plan.broken], [[], []]);
});

test('copy: a file that the Log cites and that is never copied is listed with its reason', () => {
  const dir = makeItem({
    'TODO.md': '- 2026-01-02 T12: cfg/.env, audits/T14-big.md, archived-sessions/s1/t.md and node_modules/x/a.js\n',
    'cfg/.env': 'X=1\n', 'audits/T14-big.md': 'a'.repeat(MAX_BYTES + 1), 'archived-sessions/s1/t.md': 'T12\n', 'node_modules/x/a.js': '1\n',
  });
  const plan = planEvidence(dir, 'T12', '');
  assert.deepEqual(plan.files, ['STATUS.md', 'TODO.md']);
  assert.deepEqual(reasons(plan), [
    'archived-sessions/s1/t.md: never copied: node_modules, .git or an archived session',
    'audits/T14-big.md: over 5 MB',
    'cfg/.env: sensitive path (env-file)',
    'node_modules/x/a.js: never copied: node_modules, .git or an archived session',
  ]);
});

test('copy: the auditor gets the report that a Log line of the task cites, and the brief names it', () => {
  const root = makeRoot();
  const dir = alphaDir(root);
  put(dir, 'audits/T14-validation.md', 'T12 passed\n');
  fs.appendFileSync(path.join(dir, 'TODO.md'), '- 2026-01-13 T12 validation: audits/T14-validation.md\n');
  const r = seenRun(root);
  assert.equal(r.code, 0, r.err);
  assert.ok(copied(r.seen).includes('audits/T14-validation.md'), copied(r.seen).join(' '));
  const line = briefOf(root).split('\n').find((l) => l.includes('the paths the board row and the Log lines of the task write: '));
  assert.ok(line?.includes(path.join(r.seen.dir, 'audits', 'T14-validation.md')), line);
});

// --- spot check: shapes of rows, records and cells that must not change what is asked ---
test('spot: shapes: the rows under a parent are those the sampler reads by id', async () => {
  const rows = [
    // A row that only names a task under P1 or P2 is no row under them.
    doneRow('P1'), doneRow('SA-2026-01-10-1 Review P1-1'),
    doneRow('P2'), '| P2-1 Task | pending | | d | 2026-01-05 |', doneRow('SA-2026-01-15-memory Surprise audit failed on P2-1'),
    // A row under its parent stays one with a dotted id, or with another task named in its cell.
    doneRow('P3'), doneRow('P3-1.2'),
    doneRow('N-1'), doneRow('N-1-1 Follow-up of the work in T7'),
  ];
  const { of } = await judged(rows);
  for (const id of ['P1', 'P2']) assert.deepEqual(words(of(id), INHERITABLE), all('MISSING'), id);
  assert.equal(of('P3').commit.where, 'parent of P3-1.2');
  assert.equal(of('N-1').commit.where, 'parent of N-1-1');
});

test('spot: shapes: the command takes a done row under a parent however its state is marked, and no row that only names one', () => {
  const { dir } = makeSpotRoot(9);
  addBoardRows(dir, ['| G2-1 Child | **Done** | | d | 2026-01-21 |', '| SA-2026-01-10-1 Review G4-1 | done | | d | 2026-01-21 |']);
  const got = verdictsOf(dir, ['G2', 'G4']);
  assert.equal(got.G2.auditors.where, 'parent of G2-1');
  assert.equal(got.G4.auditors.verdict, 'MISSING', got.G4.auditors.where);
});

test('spot: shapes: a row named like a report of this tool is no parent', async () => {
  const names = ['SPOT-2026-02-03-2', 'SPOT-2026-02-03-2-1', 'SPOT-2026-02-03-2-R', 'SA-2026-01-15-memory', 'SA-2026-01-15-memory-2', 'P1', 'P1-1'];
  const { of } = await judged(names.map((id) => doneRow(id)));
  for (const id of ['SPOT-2026-02-03-2', 'SA-2026-01-15-memory']) assert.deepEqual(words(of(id), INHERITABLE), all('MISSING'), id);
  assert.deepEqual(words(of('P1'), INHERITABLE), all('EXEMPT'));
});

test('spot: shapes: an audits folder that cannot be listed is an error with its path and code, and none at all is not', async (t) => {
  const { loadItem } = await import('./sample.mjs');
  const { dir } = await judged([doneRow('P1')]);
  const audits = path.join(dir, 'audits');
  fs.rmSync(audits, { recursive: true });
  assert.deepEqual(loadItem(dir).auditFiles, []);
  fs.writeFileSync(audits, 'a file in place of the folder\n');
  assert.throws(() => loadItem(dir), (e) => e instanceof Unreadable && e.message === `cannot read ${audits}: ENOTDIR`);
  failOn(t, fs, 'readdirSync', /[\\/]audits$/, 'EPERM');
  assert.throws(() => loadItem(dir), (e) => e instanceof Unreadable && e.message === `cannot read ${audits}: EPERM`);
});

test('spot: shapes: with no good baseline row a damaged one is named by its ledger line', async () => {
  const { loadItem } = await import('./sample.mjs');
  const { dir } = await judged([doneRow('G1')], { recorded: [] });
  const ledger = path.join(dir, 'metrics', 'ledger.jsonl');
  const good = JSON.stringify({ kind: 'baseline', time: '2026-01-01T00:00:00Z', ...COVERING });
  const cut = good.slice(0, 50);
  fs.writeFileSync(ledger, `${cut}\n`);
  assert.equal(loadItem(dir).rule.why, 'the baseline row at ledger line 1 is damaged');
  // A good row is judged by, whatever was cut after it.
  fs.writeFileSync(ledger, `${good}\n${cut}\n`);
  assert.equal(loadItem(dir).rule.why, undefined);
});

test('spot: shapes: a commit id in capitals is read as one', async () => {
  const cells = { C1: 'commit: n/a docs only, ABC1234', C2: 'commit: n/a docs only, ABC1235', C3: 'landed as abc1234', C4: 'commit: n/a docs only' };
  const { of } = await judged(Object.entries(cells).map(([id, d]) => doneRow(id, d)), { commits: ['abc1234'] });
  assert.deepEqual(Object.keys(cells).map((id) => of(id).commit.verdict), ['VERIFIED', 'UNKNOWN', 'VERIFIED', 'EXEMPT']);
  assert.match(of('C1').commit.where, /^board:\d+ abc1234$/);
});

test('spot: shapes: every hash word of a row is tried, however many there are', async () => {
  const absent = Array.from({ length: 12 }, (_, i) => `abcde${10 + i}`).join(' ');
  const { of } = await judged([doneRow('C1', `${absent} fedcb99`), doneRow('C2', absent)], { commits: ['fedcb99'] });
  assert.deepEqual([of('C1').commit.verdict, of('C2').commit.verdict], ['VERIFIED', 'UNKNOWN']);
});

test('spot: shapes: commit: n/a is read through markup, and a full stop right behind it is no reason', async () => {
  const cells = {
    C1: 'commit: n/a. Validator PASS', C2: '**commit:** n/a docs only', C3: '**commit: n/a** docs only', C4: '\`commit: n/a\` docs only',
    C5: 'commit: n/a, docs only', C6: 'commit: n/a, audits: validator', C7: '**commit:** n/a. Docs only', C8: 'commit: **n/a** docs only',
  };
  const { of } = await judged(Object.entries(cells).map(([id, d]) => doneRow(id, d)));
  assert.deepEqual(Object.fromEntries(Object.keys(cells).map((id) => [id, of(id).commit.verdict])), { C1: 'MISSING', C2: 'EXEMPT', C3: 'EXEMPT', C4: 'EXEMPT', C5: 'EXEMPT', C6: 'EXEMPT', C7: 'MISSING', C8: 'EXEMPT' });
});

test('spot: shapes: a row the metrics rule reads as another task is not asked for its numbers', async () => {
  const { of } = await judged([doneRow('SA-2026-01-15-1 Review on T2'), doneRow('T2')]);
  assert.deepEqual(words(of('SA-2026-01-15-1'), RULED), all('EXEMPT'));
  for (const p of RULED) assert.equal(of('SA-2026-01-15-1')[p].where, 'the metrics rule reads this row as T2', p);
  assert.equal(of('SA-2026-01-15-1').commit.verdict, 'MISSING');
  assert.deepEqual(words(of('T2'), RULED), all('MISSING'));
});

test('spot: shapes: the report does not call a promise that was not asked a kept one', async () => {
  const { PROMISES, percentsOf, buildReport } = await import('./sample.mjs');
  const none = (skipped) => {
    const verdicts = PROMISES.map((p) => ({ task: 'T1', promise: p.id, verdict: skipped.includes(p.id) ? 'EXEMPT' : 'VERIFIED', where: 'x' }));
    const { text } = buildReport({ date: '2026-02-03', seed: 1, item: 'x', counts: { fresh: 1, returned: 0 }, sample: [{ id: 'T1', line: 3 }], verdicts, percents: percentsOf(verdicts), leads: [], window: { from: 'a', to: 'b' }, rows: [], reportName: 'r.md', skippedIds: 0 });
    return /^None: .*sample\.$/m.exec(text)?.[0];
  };
  assert.equal(none([]), 'None: every promise is at 90% or more in this sample.');
  assert.equal(none(['tokens']), 'None: every promise asked is at 90% or more in this sample.');
  assert.equal(none(PROMISES.map((p) => p.id)), 'None: no promise was asked of this sample.');
});

test('spot: shapes: the JSON output gives no percent for a promise asked of no task', () => {
  const { dir } = makeSpotRoot(10);
  fs.rmSync(path.join(dir, 'metrics', 'gate-baseline.json'));
  const got = Object.fromEntries(JSON.parse(cli([...spotArgs(dir), '--dry-run', '--json']).out).percents.map((p) => [p.id, p]));
  for (const id of RULED) assert.deepEqual(got[id], { id, ok: 0, of: 0, pct: null });
  for (const id of INHERITABLE) assert.ok(got[id].of === 3 && Number.isInteger(got[id].pct), id);
});

test('copy: an earlier audit that a Log line cites is neither copied nor listed, and the board row still brings one', () => {
  const dir = makeItem({
    'TODO.md': '- 2026-01-02 T12: audits/surprise/2026-01-01-memory.md, `Audits/Surprise/SPOT-2026-01-02.md`, audits/surprise/big.md, audits/surprise-notes.md and audits/T14-validation.md\n',
    'audits/surprise/2026-01-01-memory.md': 'FAIL\n', 'audits/surprise/SPOT-2026-01-02.md': 'x\n', 'audits/surprise/big.md': 'a'.repeat(MAX_BYTES + 1),
    'audits/surprise-notes.md': 'x\n', 'audits/T14-validation.md': 'x\n', 'audits/surprise/named.md': 'x\n',
  });
  const plan = planEvidence(dir, 'T12', '| see audits/surprise/named.md |');
  assert.deepEqual(plan.files, ['STATUS.md', 'TODO.md', 'audits/T14-validation.md', 'audits/surprise-notes.md', 'audits/surprise/named.md']);
  assert.deepEqual(plan.left, []);
});

// --- spot check: the repositories of an item, and the findings count of a board row ---
// A scratch repository with one commit. The object is written directly, so no commit command, identity or hook is
// involved.
function scratchRepo(init = []) {
  const dir = path.join(tmp, `repo-${++n}`);
  assert.equal(spawnSync('git', ['init', '-q', ...init, dir]).status, 0);
  const git = (args, input) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', input }).stdout.trim();
  const body = `tree ${git(['mktree'], '')}\nauthor T <t@example.invalid> 1700000000 +0000\ncommitter T <t@example.invalid> 1700000000 +0000\n\n${dir}\n`;
  const sha = git(['hash-object', '-t', 'commit', '-w', '--stdin'], body);
  assert.match(sha, /^[0-9a-f]{40}$/);
  return { dir, sha };
}
const slashed = (p) => p.replace(/\\/g, '/');
// Ten done rows that all hold `detail`, with the lines of `under` below the board.
function repoItem(detail = 'd', under = []) {
  const spot = makeSpotRoot(0);
  fs.writeFileSync(path.join(spot.dir, 'STATUS.md'), [...BOARD_HEAD, ...Array.from({ length: 10 }, (_, i) => `| R${i + 1} Task | done | v | ${detail} | 2026-01-05 |`), '', ...under, ''].join('\n'));
  return spot;
}
// The commit verdicts of one dry run; the ten rows are alike, so any sample answers for all of them.
function commitWords(dir, extra = []) {
  const r = cli([...spotArgs(dir), '--dry-run', '--json', ...extra]);
  assert.ok(r.code === 0 || r.code === 4, r.out + r.err);
  return [...new Set(JSON.parse(r.out).verdicts.filter((v) => v.promise === 'commit').map((v) => v.verdict))];
}
// The repositories the report of one run says it read.
function reposRead(dir, extra = []) {
  const r = cli([...spotArgs(dir), ...extra]);
  assert.ok(r.code === 0 || r.code === 4, r.out + r.err);
  return /^\| Repositories \| (.*) \|$/m.exec(spotReport(dir))?.[1].split(', ');
}

test('spot: repositories: a commit of a repository named in STATUS.md or only in 00-README.md is read', () => {
  const inBoard = scratchRepo();
  const a = repoItem(`commit ${inBoard.sha}`, [`Code: ${slashed(inBoard.dir)}`]);
  assert.deepEqual(commitWords(a.dir), ['VERIFIED']);
  const inReadme = scratchRepo();
  const b = repoItem(`commit ${inReadme.sha}`);
  assert.deepEqual(commitWords(b.dir), ['UNKNOWN'], 'no file names the repository yet');
  fs.writeFileSync(path.join(b.dir, '00-README.md'), `# Item\n\nThe code lives in ${slashed(inReadme.dir)}\n`);
  assert.deepEqual(commitWords(b.dir), ['VERIFIED']);
});

test('spot: repositories: a path written with backslashes is read', { skip: process.platform !== 'win32' }, () => {
  const repo = scratchRepo();
  const { dir } = repoItem(`commit ${repo.sha}`, [`Code: ${repo.dir.replace(/\//g, '\\')}`]);
  assert.deepEqual(commitWords(dir), ['VERIFIED']);
});

test('spot: repositories: a path inside backticks, quotes, parentheses or a cell, or before punctuation, is read', () => {
  const repos = Array.from({ length: 7 }, () => scratchRepo());
  const [a, b, c, d, e, f, g] = repos.map((r) => slashed(r.dir));
  const { dir } = repoItem('d', [`In \`${a}\`, and "${b}".`, `(${c}); then '${d}': ok`, `**${e}**!`, '', '| Repo | Path |', '|---|---|', `| one |${f}|`, '', `See ${g}.`]);
  assert.deepEqual(reposRead(dir), [kaizen, ...repos.map((r) => r.dir)]);
});

test('spot: repositories: a path to a file or folder that is gone counts for the repository above it, and a .git file marks a worktree', () => {
  const gone = scratchRepo();
  const tree = scratchRepo([`--separate-git-dir=${path.join(tmp, `gitdir-${++n}`)}`]);
  assert.ok(fs.statSync(path.join(tree.dir, '.git')).isFile());
  const { dir } = repoItem(`commit ${tree.sha}`, [`Was in ${slashed(gone.dir)}/src/old/gone.mjs:12 and ${slashed(tree.dir)}/src`]);
  assert.deepEqual(reposRead(dir), [kaizen, gone.dir, tree.dir]);
  assert.match(spotReport(dir), new RegExp(`VERIFIED board:\\d+ ${tree.sha.slice(0, 12)}`));
});

test('spot: repositories: a missing path, a UNC or share path and a URL add nothing, not even by their tail', () => {
  const repo = scratchRepo();
  const tail = `${slashed(repo.dir).startsWith('/') ? '' : '/'}${slashed(repo.dir)}`;
  const { dir } = repoItem('d', [
    `Gone: ${slashed(path.join(tmp, 'no-such-folder', 'x'))}`,
    `Share: //server${tail} and \`\\\\server\\share\\${repo.dir}\``,
    `Page: https://host.example${tail} and https://host.example/a_(b)${tail}`,
    'Relative: src/repo, ./repo and C:repo',
  ]);
  assert.deepEqual(reposRead(dir), [kaizen]);
});

test('spot: repositories: a share path is never looked up, and a folder is looked up once per item', async (t) => {
  const { itemRepos } = await import('./sample.mjs');
  const repo = scratchRepo();
  const item = fs.mkdtempSync(path.join(tmp, 'walk-'));
  const text = [`\\\\wsl.localhost\\Ubuntu\\home\\x //wsl$/Ubuntu/home/x`, `${slashed(repo.dir)}/a/b ${slashed(repo.dir)}/a/c ${slashed(repo.dir)}/a/b`].join('\n');
  const seen = [];
  const real = fs.existsSync;
  t.mock.method(fs, 'existsSync', (p) => { seen.push(String(p)); return real(p); });
  assert.deepEqual(itemRepos(item, text, kaizen), [kaizen, repo.dir]);
  assert.ok(seen.length > 0);
  assert.deepEqual(seen.filter((p) => /^[\\/]{2}|wsl/i.test(p)), []);
  assert.equal(new Set(seen).size, seen.length, seen.join('\n'));
});

test('spot: repositories: each is listed once, Kaizen first, then in the order STATUS.md and 00-README.md write them', () => {
  const [one, two] = [scratchRepo(), scratchRepo()];
  const again = process.platform === 'win32' ? slashed(one.dir).toUpperCase() : slashed(one.dir);
  const { dir } = repoItem('d', [`${slashed(two.dir)} then ${slashed(kaizen)}/tools`]);
  fs.writeFileSync(path.join(dir, '00-README.md'), `${slashed(one.dir)}\n${again}/src\n${slashed(two.dir)}\n`);
  assert.deepEqual(reposRead(dir), [kaizen, two.dir, one.dir]);
});

test('spot: repositories: --repo replaces the list, and a pipe in it stays inside the report cell', () => {
  const [named, asked] = [scratchRepo(), scratchRepo()];
  const { dir } = repoItem(`commit ${named.sha}`, [slashed(named.dir)]);
  assert.deepEqual(commitWords(dir, ['--repo', asked.dir]), ['UNKNOWN']);
  assert.deepEqual(reposRead(dir, ['--repo', asked.dir, '--repo', `${named.dir}|x`]), [asked.dir, `${named.dir}\\|x`]);
});

test('spot: repositories: the items of one root do not share their repositories', () => {
  const [mine, other] = [scratchRepo(), scratchRepo()];
  const a = repoItem(`commit ${mine.sha}`, [slashed(mine.dir)]);
  const b = path.join(a.root, '201 - Delta');
  fs.cpSync(a.dir, b, { recursive: true });
  // Delta cites the commit of Gamma's repository and names only its own.
  fs.writeFileSync(path.join(b, 'STATUS.md'), fs.readFileSync(path.join(a.dir, 'STATUS.md'), 'utf8').replace(slashed(mine.dir), slashed(other.dir)));
  const drawn = {};
  for (let seed = 1; seed <= 20 && Object.keys(drawn).length < 2; seed++) {
    const json = JSON.parse(cli(['sample', '--items-root', a.root, '--seed', String(seed), '--date', '2026-02-03', '--no-history', '--dry-run', '--json']).out);
    drawn[json.item] = [...new Set(json.verdicts.filter((v) => v.promise === 'commit').map((v) => v.verdict))];
  }
  assert.deepEqual(drawn, { '200 - Gamma': ['VERIFIED'], '201 - Delta': ['UNKNOWN'] });
});

test('spot: repositories: a 00-README.md that cannot be read stops the run, unless --repo gives the list', () => {
  const { root, dir } = repoItem('d');
  makeUnreadable(path.join(dir, '00-README.md'));
  assertStopped(cli(spotArgs(dir)), root, listTree(root), /00-README\.md/);
  assert.deepEqual(reposRead(dir, ['--repo', kaizen]), [kaizen]);
});

test('spot: board count: a findings count in the board row of the task counts, after the ledger and the Log', async () => {
  const counted = '15 reported, 6 unique, 1 confirmed';
  const { dir, of } = await judged([
    doneRow('F1', counted), doneRow('F2'), doneRow('F3', counted),
    doneRow('P1', counted), doneRow('P1-1'), doneRow('P2'), doneRow('P2-1'),
  ], { ledger: [auditRow('F3')] });
  assert.deepEqual([of('F1').findings.verdict, of('F1').findings.where], ['VERIFIED', 'board:3']);
  assert.deepEqual([of('F2').findings.verdict, of('F2').findings.where], ['MISSING', 'no audit or finding row and no count in the Log or the board row']);
  assert.match(of('F3').findings.where, /^ledger:1 /);
  assert.deepEqual([of('P1').findings.verdict, of('P1').findings.where], ['VERIFIED', 'board:6'], 'a parent with its own count');
  assert.deepEqual([of('P2').findings.verdict, of('P2').findings.where], ['EXEMPT', 'parent of P2-1']);
  fs.writeFileSync(path.join(dir, 'TODO.md'), '- 2026-01-05 F1 closed, 15 reported.\n');
  const { loadItem, evaluate } = await import('./sample.mjs');
  const logged = evaluate(parseBoard(fs.readFileSync(path.join(dir, 'STATUS.md'), 'utf8'))[0], loadItem(dir));
  assert.equal(logged.find((v) => v.promise === 'findings').where, 'TODO.md:1');
});

test('spot: board count: the fingerprint follows the count, not the line that holds it', async () => {
  const print = async (...rows) => (await judged(rows)).of('F1').findings.fingerprint;
  const first = await print(doneRow('F1', '3 reported'));
  assert.equal(await print(doneRow('F0'), doneRow('F1', 'audits: 3 reported, 2 unique')), first);
  assert.notEqual(await print(doneRow('F1', '4 reported')), first);
});

test('spot: board count: only a standalone number before the whole word is a count', async () => {
  const no = ['R12 reported issue', '2.10 reported slow', '2,10 reported', '3 reportedly', 'T5-2 reported', 'see #12 reported'];
  const yes = ['15 reported, 6 unique', '(0 reported', '**4 reported**', 'R12 reported it: 3 Reported.'];
  const { of } = await judged([...no, ...yes].map((text, i) => doneRow(`F${i + 1}`, text)));
  const words = [...no, ...yes].map((text, i) => [text, of(`F${i + 1}`).findings.verdict]);
  assert.deepEqual(words, [...no.map((t) => [t, 'MISSING']), ...yes.map((t) => [t, 'VERIFIED'])]);
});

// A scratch repository moved to a folder of the given name.
function repoNamed(name) {
  const dir = path.join(tmp, `named-${++n}`, name);
  fs.mkdirSync(path.dirname(dir));
  fs.renameSync(scratchRepo().dir, dir);
  return dir;
}

test('spot: repositories: a folder name with brackets is kept whole, and a bracket around a path is no part of it', () => {
  const dirs = ['app(v2)', 'app(v2)', 'app[1]', 'app', 'app', 'app', 'app(v2)', 'app'].map(repoNamed);
  const [a, b, c, d, e, f, g, h] = dirs.map(slashed);
  const { dir } = repoItem('d', [`In \`${a}\`, then`, `bare ${b}`, `and ${c}.`, `(${d})`, `(see ${e}).`, `[t](${f})`, `((${g})).`, `[${h}](https://host.example/x)`]);
  assert.deepEqual(reposRead(dir), [kaizen, ...dirs]);
});

test('spot: repositories: a path inside a URL or a share path is not read, and a doubled slash inside a path is no share', () => {
  const [hidden, ...shown] = Array.from({ length: 4 }, () => scratchRepo());
  const s = slashed(hidden.dir);
  const drive = process.platform === 'win32';
  const written = [
    `${slashed(path.dirname(shown[0].dir))}//${path.basename(shown[0].dir)}`,
    // A drive letter is no URL scheme, and a doubled backslash behind it is no share.
    drive ? shown[1].dir.replace(':\\', '://') : shown[1].dir,
    drive ? shown[2].dir.replace(/\\/g, '\\\\') : shown[2].dir,
  ];
  const { dir } = repoItem('d', [
    `https://host.example/view(${s}) and <s3://bucket/[${s}]> and see=ftp://host.example/a(${s})`,
    `//server/share/a(${s}) and "\\\\server\\share\\a(${hidden.dir})" and share=//server/share/(${s})`,
    ...written,
  ]);
  assert.deepEqual(reposRead(dir), [kaizen, ...shown.map((r) => r.dir)]);
});

test('spot: repositories: on Windows a / path adds nothing, though it resolves to a repository of the current drive', { skip: process.platform !== 'win32' }, () => {
  const repo = scratchRepo();
  const rooted = slashed(repo.dir).slice(2);
  assert.equal(path.resolve(rooted), repo.dir, 'the scratch folder is on the current drive');
  const { dir } = repoItem('d', [`Code: ${rooted}`]);
  assert.deepEqual(reposRead(dir), [kaizen]);
});

test('spot: repositories: a --repo named twice is listed once, as first written', () => {
  const [one, two] = [scratchRepo(), scratchRepo()];
  const again = process.platform === 'win32' ? one.dir.toUpperCase() : one.dir;
  const { dir } = repoItem('d');
  assert.deepEqual(reposRead(dir, ['--repo', one.dir, '--repo', two.dir, '--repo', `${again}${path.sep}`]), [one.dir, two.dir]);
});

test('spot: lookup: a commit missing from a partial clone is not fetched from its remote', () => {
  const repo = scratchRepo();
  const marker = path.join(tmp, `fetched-${++n}`);
  const config = (key, value) => assert.equal(spawnSync('git', ['-C', repo.dir, 'config', key, value]).status, 0);
  config('remote.origin.url', slashed(repo.dir));
  config('remote.origin.promisor', 'true');
  config('remote.origin.partialclonefilter', 'blob:none');
  // Run by git when it asks the remote for an object.
  config('remote.origin.uploadpack', `touch '${slashed(marker)}'; false`);
  const missing = '0123abc'.padEnd(40, '4');
  spawnSync('git', ['-C', repo.dir, 'cat-file', '-e', `${missing}^{commit}`], { env: { ...process.env, GIT_NO_LAZY_FETCH: '0' } });
  assert.ok(fs.existsSync(marker), 'left to itself, git asks the remote');
  fs.rmSync(marker);
  const { dir } = repoItem(`commit ${missing}`);
  const r = cli([...spotArgs(dir), '--dry-run', '--json', '--repo', repo.dir], { GIT_NO_LAZY_FETCH: '0' });
  assert.ok(r.code === 0 || r.code === 4, r.out + r.err);
  assert.equal(JSON.parse(r.out).verdicts.find((v) => v.promise === 'commit').verdict, 'UNKNOWN');
  assert.ok(!fs.existsSync(marker), 'the remote was asked');
});

test('spot: lookup: git gets 30 seconds, and a lookup that times out finds nothing', async (t) => {
  const { loadItem } = await import('./sample.mjs');
  const childProcess = (await import('node:child_process')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const item = fs.mkdtempSync(path.join(tmp, 'slow-'));
  const calls = [];
  t.mock.method(childProcess, 'spawnSync', (...args) => { calls.push(args); return { status: null, error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }) }; });
  syncBuiltinESMExports();
  try {
    assert.equal(loadItem(item, { repos: ['one', 'two'] }).commitExists('0123abc'), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(calls.length, 2, 'the next repository is still tried');
  const { timeout, env } = calls[0][2];
  assert.deepEqual([timeout, env.GIT_NO_LAZY_FETCH], [30000, '1']);
  for (const key of Object.keys(process.env)) if (key !== 'GIT_NO_LAZY_FETCH') assert.equal(env[key], process.env[key], key);
});
