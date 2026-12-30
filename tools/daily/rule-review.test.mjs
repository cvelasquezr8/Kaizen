// The monthly review of rules. Each test has a scratch checkout with a git history of its own and a scratch home; only the
// two tests at the end run the shipped table, runner and start hook of this checkout, on a scratch home too.
import assert from 'node:assert/strict';
import cp, { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadTable, readResult, stateDir, writeResult } from '../../checks/schedule.mjs';
import { main } from './rule-review.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-rule-review-')));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10 }));

// The git of the tests and of the module under test reads no setting of this machine.
for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key];
fs.writeFileSync(path.join(ROOT, 'gitconfig'), '[user]\n\tname = fixture\n\temail = fixture@example.invalid\n[core]\n\tautocrlf = false\n');
Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(ROOT, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });

const DAY = 86400000;
const MINUTE = 60000;
const NOW = Date.UTC(2030, 4, 15, 12);
const GUARD = "import { runGuard } from '../lib/guard-core.mjs';\nrunGuard({ name: 'fixture', rules: [] });\n";
const QUOTE = 'keep that one, it still protects us';
const ONE = 'alpha-guard/one';

const table = (...cells) => ['# guard', '', '| Rule | Denies |', '| --- | --- |', ...cells.map((c) => `| ${c} | something |`), ''].join('\r\n');
const guard = (name, readme) => ({ [`hooks/${name}/${name}.mjs`]: GUARD, ...(readme === undefined ? {} : { [`hooks/${name}/README.md`]: readme }) });

let worlds = 0;
// A checkout with one guard, `alpha-guard`, whose table was committed `age` days before `now`, and an empty home.
function world({ now = NOW, cells = ['`one`'], age = 100, files } = {}) {
  const root = path.join(ROOT, `w${++worlds}`);
  const w = { root, now, home: path.join(root, 'home'), checkout: path.join(root, 'checkout') };
  fs.mkdirSync(w.home, { recursive: true });
  fs.mkdirSync(w.checkout, { recursive: true });
  w.git = (args, env = {}) => {
    const r = spawnSync('git', ['-C', w.checkout, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  w.dated = (daysAgo) => {
    const date = new Date(now - daysAgo * DAY).toISOString();
    return { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  };
  // A file with null as its text is removed.
  w.write = (changes) => {
    for (const [name, text] of Object.entries(changes)) {
      const file = path.join(w.checkout, name);
      if (text === null) fs.rmSync(file, { force: true });
      else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
      }
    }
  };
  w.commit = (changes, daysAgo) => {
    w.write(changes);
    w.git(['add', '-A']);
    w.git(['commit', '-q', '--allow-empty', '-m', 'fixture'], w.dated(daysAgo));
  };
  // A line of the decision log, `daysAgo` before now.
  w.line = (daysAgo, rule = 'one', name = 'alpha-guard', extra = {}) => ({ time: new Date(now - daysAgo * DAY).toISOString(), guard: name, rule, verdict: 'would-deny', ...extra });
  w.logFile = (profile = '.claude') => path.join(w.home, profile, 'kaizen', 'logs', 'guards.jsonl');
  w.log = (lines, profile = '.claude') => {
    fs.mkdirSync(path.dirname(w.logFile(profile)), { recursive: true });
    fs.appendFileSync(w.logFile(profile), lines.map((l) => `${typeof l === 'string' ? l : JSON.stringify(l)}\n`).join(''));
  };
  // A first line of no rule of the fixture: it says only how long the log has run.
  w.history = (days = 100, profile = '.claude') => w.log([w.line(days, 'other', 'other-guard')], profile);
  w.run = (argv, { at = now, checkout = w.checkout } = {}) => {
    const out = [];
    const err = [];
    const code = main([...argv, '--home', w.home], { now: at, checkout, say: (l) => out.push(l), warn: (l) => err.push(l) });
    return { code, out, err };
  };
  // The lines of `list` before its RESULT line, and that result.
  w.list = (options) => {
    const r = w.run(['list'], options);
    assert.equal(r.code, 0, r.err.join('\n'));
    const last = r.out.at(-1);
    assert.match(last, /^RESULT \{/);
    return { lines: r.out.slice(0, -1), ...JSON.parse(last.slice('RESULT '.length)) };
  };
  w.answer = (rule, word = 'keep', quote = QUOTE, options) => w.run(['answer', rule, word, '--quote', quote], options);
  w.answersFile = path.join(stateDir(w.home), 'rule-review.jsonl');
  w.answers = () => (fs.existsSync(w.answersFile) ? fs.readFileSync(w.answersFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  w.result = () => readResult(w.home, 'F06');
  w.nothingWritten = () => {
    assert.equal(fs.existsSync(w.answersFile), false, 'no answers file');
    assert.equal(w.result(), null, 'no result');
  };
  w.git(['init', '-q', '-b', 'main']);
  w.commit(files ?? guard('alpha-guard', table(...cells)), age);
  return w;
}

// Replaces object[method] for one test: the calls `when` picks throw.
function breaking(t, object, method, when, error = { code: 'EPERM' }) {
  const real = object[method];
  object[method] = (...args) => {
    if (when(...args)) throw Object.assign(new TypeError('words of the system'), error);
    return real(...args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    object[method] = real;
    syncBuiltinESMExports();
  });
}
const ends = (tail) => (file) => String(file).replace(/\\/g, '/').endsWith(tail);
const ASKED = {
  'rev-parse': 'the shallow check',
  log: 'the history of the README of the guard alpha-guard',
  'cat-file': 'the versions of the README of the guard alpha-guard',
};
const gitFailed = (command, how) => `git cannot answer: ${ASKED[command]} (${how})`;
const failedWith = (w, summary, options) => {
  const r = w.list(options);
  assert.deepEqual([r.status, r.summary, r.named, r.artifact], ['failed', summary, [], null]);
  assert.deepEqual(r.lines, [`failed: ${summary}`]);
};
const asked = (w, options) => w.list(options).named;

// ---- history of the log ----

test('a log of 59 days asks nothing and says so, one of 60 days asks the rule', () => {
  const short = world();
  short.history(59);
  const r = short.list();
  assert.deepEqual(r.lines, ['not enough history: 59 of 60 days', 'not asked: alpha-guard/one']);
  assert.deepEqual([r.status, r.named, r.artifact], ['ok', [], null]);
  assert.equal(r.summary, 'not enough history: 59 of 60 days, 1 rules, 0 guards with no rule table, 0 damaged log lines');
  const long = world();
  long.history(60);
  const l = long.list();
  assert.deepEqual(l.lines, ['ask: alpha-guard/one']);
  assert.deepEqual([l.status, l.named], ['found', [ONE]]);
  assert.equal(l.summary, '1 to ask, 1 rules, 0 guards with no rule table, 0 damaged log lines');
});

test('the shorter history of the two profiles decides', () => {
  for (const [first, second] of [['.claude', '.claude-worker'], ['.claude-worker', '.claude']]) {
    const w = world();
    w.history(100, first);
    w.history(59, second);
    assert.match(w.list().summary, /^not enough history: 59 of 60 days,/, `${second} is the shorter one`);
  }
  const w = world();
  w.history(100);
  w.history(60, '.claude-worker');
  assert.deepEqual(asked(w), [ONE]);
});

test('a profile with no kaizen folder is not one, one with no log or an empty one has no history', () => {
  const none = world();
  fs.mkdirSync(path.join(none.home, '.claude-worker'), { recursive: true });
  assert.equal(none.list().lines[0], 'not enough history: 0 of 60 days');
  none.history(100);
  assert.deepEqual(asked(none), [ONE]);
  const noLog = world();
  noLog.history(100);
  fs.mkdirSync(path.join(noLog.home, '.claude-worker', 'kaizen'), { recursive: true });
  assert.equal(noLog.list().lines[0], 'not enough history: 0 of 60 days');
  const empty = world();
  empty.history(100);
  empty.log([], '.claude-worker');
  assert.equal(empty.list().lines[0], 'not enough history: 0 of 60 days');
});

test('a line of either profile and of any verdict means the rule fired', () => {
  for (const profile of ['.claude', '.claude-worker']) {
    for (const verdict of ['allow', 'ask', 'deny', 'info', 'would-ask']) {
      const w = world();
      w.history(100);
      w.history(100, '.claude-worker');
      w.log([w.line(1, 'one', 'alpha-guard', { verdict })], profile);
      assert.deepEqual(w.list().lines, ['fired: alpha-guard/one'], `${profile} ${verdict}`);
    }
  }
});

test('a rule of the same name of another guard did not fire', () => {
  const w = world();
  w.history();
  w.log([w.line(1, 'one', 'beta-guard')]);
  assert.deepEqual(asked(w), [ONE]);
});

test('the last line of a rule holds it back at 59 days and no more at 60', () => {
  for (const [days, lines] of [[59, ['fired: alpha-guard/one']], [60, ['ask: alpha-guard/one']]]) {
    const w = world();
    w.history();
    // The older line comes after: the latest one of the rule counts, wherever it is.
    w.log([w.line(days), w.line(90)]);
    assert.deepEqual(w.list().lines, lines, `${days} days`);
  }
});

test('a damaged line, or one more than 5 minutes ahead, is counted and changes nothing else', () => {
  const w = world();
  const damaged = ['{ half', '[1]', 'null', '{"guard":"alpha-guard","rule":"one"}', JSON.stringify({ time: 'yesterday', guard: 'alpha-guard', rule: 'one' }),
    JSON.stringify({ time: new Date(NOW).toISOString(), guard: 'alpha-guard' }), JSON.stringify({ time: new Date(NOW).toISOString(), rule: 'one' }),
    JSON.stringify(w.line(-6 / (24 * 60)))];
  // Damaged lines before the first good one do not start the history.
  w.log([...damaged, '', '   ']);
  w.history(100);
  const r = w.list();
  assert.deepEqual(r.named, [ONE]);
  assert.match(r.summary, /, 8 damaged log lines$/);
  w.log([w.line(-4 / (24 * 60))]);
  assert.deepEqual(w.list().lines, ['fired: alpha-guard/one'], 'a line a few minutes ahead counts');
});

test('a log longer than one read is read to its end', () => {
  const w = world();
  w.history(100);
  w.log([...Array.from({ length: 2000 }, () => w.line(80, 'other', 'other-guard', { reason: 'é'.repeat(40) })), w.line(1)]);
  assert.deepEqual(w.list().lines, ['fired: alpha-guard/one']);
  assert.match(w.list().summary, /, 0 damaged log lines$/);
});

// ---- the guards and their rule tables ----

test('the guards are the folders whose own script calls runGuard, and their rules the first column of the Rule table', () => {
  const readme = ['# beta', '', '| Line | Meaning |', '| --- | --- |', '| `Surface:` | no rule |', '', '| Rule | Verdict |', '| --- | --- |',
    '| `push`, `force-push` | `not-a-rule` |', '| `a\\|b` in one cell | x |', '| plain words | `no` |', '', 'text `nor-this`', '',
    '| Rule | Hatch |', '| --- | --- |', '| `second-table` | x |', ''].join('\n');
  const w = world({
    files: {
      ...guard('beta-guard', readme),
      'hooks/lib/guard-core.mjs': GUARD,
      'hooks/plain-hook/plain-hook.mjs': 'export {};\n',
      'hooks/plain-hook/README.md': table('`never`'),
      'hooks/README.md': table('`never`'),
    },
  });
  w.history();
  const r = w.list();
  assert.deepEqual(r.named, ['beta-guard/push', 'beta-guard/force-push', 'beta-guard/a\\|b']);
  assert.deepEqual(r.lines, ['ask: beta-guard/push', 'ask: beta-guard/force-push', 'ask: beta-guard/a\\|b']);
});

test('a guard with no rule table, or no README, is named, counted and asks nothing', () => {
  const w = world({ files: { ...guard('bare-guard', '# bare\n\n| Denied | Allowed |\n| --- | --- |\n| `x` | `y` |\n'), ...guard('mute-guard') } });
  w.history();
  const r = w.list();
  assert.deepEqual(r.lines, ['no rule table: bare-guard', 'no rule table: mute-guard']);
  assert.deepEqual([r.status, r.named], ['ok', []]);
  assert.equal(r.summary, '0 to ask, 0 rules, 2 guards with no rule table, 0 damaged log lines');
});

// ---- the age of a rule ----

test('a rule is not asked at 59 days in its table and is asked at 60', () => {
  for (const [age, line] of [[59, 'not enough history: alpha-guard/one'], [60, 'ask: alpha-guard/one']]) {
    const w = world({ age });
    w.history();
    assert.deepEqual(w.list().lines, [line], `${age} days`);
  }
});

test('later changes of the README do not make a rule younger', () => {
  const w = world({ age: 200 });
  w.commit({ 'hooks/alpha-guard/README.md': `changed\r\n${table('`one`', '`two`')}` }, 30);
  w.history();
  assert.deepEqual(w.list().lines, ['ask: alpha-guard/one', 'not enough history: alpha-guard/two']);
});

test('a rule removed and put back is as old as its return', () => {
  const readme = 'hooks/alpha-guard/README.md';
  for (const [gone, returned, line] of [
    [table('`two`'), 59, 'not enough history'], [table('`two`'), 60, 'ask'], [null, 59, 'not enough history'], ['no table here\n', 59, 'not enough history'],
  ]) {
    const w = world({ age: 300 });
    w.commit({ [readme]: gone }, 200);
    w.commit({ [readme]: table('`one`') }, returned);
    w.history();
    assert.deepEqual(w.list().lines, [`${line}: alpha-guard/one`], `${gone} then back ${returned} days ago`);
  }
});

test('a rule of the working file that HEAD does not hold has no age', () => {
  const w = world();
  w.write({ 'hooks/alpha-guard/README.md': table('`one`', '`fresh`'), ...guard('new-guard', table('`one`')) });
  w.history();
  assert.deepEqual(w.list().lines, ['ask: alpha-guard/one', 'not enough history: alpha-guard/fresh', 'not enough history: new-guard/one']);
});

test('the versions of a merged branch do not break the age of a rule of this line', () => {
  const readme = 'hooks/alpha-guard/README.md';
  const w = world({ age: 100 });
  w.git(['checkout', '-q', '-b', 'side']);
  w.commit({ [readme]: `# a title of the side branch\r\n${table('`one`')}` }, 70);
  w.git(['checkout', '-q', 'main']);
  w.commit({ [readme]: table('`one`', '`two`') }, 80);
  w.git(['merge', '-q', '--no-ff', '-m', 'merge', 'side'], w.dated(10));
  w.history();
  assert.deepEqual(w.list().lines, ['ask: alpha-guard/one', 'ask: alpha-guard/two']);
});

test('git settings that change what log prints do not change an age', () => {
  const w = world({ age: 100 });
  w.git(['config', 'log.showroot', 'false']);
  w.git(['config', 'log.follow', 'true']);
  w.git(['config', 'log.diffMerges', 'off']);
  w.git(['config', 'log.showSignature', 'true']);
  w.history();
  assert.deepEqual(asked(w), [ONE]);
});

test('a git variable of another repository in the environment is not used', (t) => {
  const w = world();
  w.history();
  process.env.GIT_DIR = path.join(w.root, 'elsewhere');
  t.after(() => delete process.env.GIT_DIR);
  assert.deepEqual(asked(w), [ONE]);
});

// ---- answers ----

test('keep holds at 59 days and no more at 60', () => {
  const w = world({ age: 300 });
  w.history(200);
  assert.equal(w.answer(ONE, 'keep').code, 0);
  const at = (days) => w.list({ at: NOW + days * DAY });
  assert.deepEqual(at(59).lines, ['keep: alpha-guard/one']);
  assert.deepEqual([at(59).status, at(59).named], ['ok', []]);
  assert.deepEqual(at(60).lines, ['ask: alpha-guard/one']);
  assert.deepEqual(at(60).named, [ONE]);
});

test('retire holds for as long as the rule stays, also when it fires, and the list says it waits', () => {
  const w = world({ age: 300 });
  w.history(200);
  const r = w.answer(ONE, 'retire');
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.equal(r.out[0], `recorded: retire ${ONE}. Retiring the rule is its own task: nothing was removed.`);
  assert.equal(fs.readFileSync(path.join(w.checkout, 'hooks', 'alpha-guard', 'README.md'), 'utf8'), table('`one`'));
  assert.deepEqual(w.list({ at: NOW + 900 * DAY }).lines, ['retire, waits for its own task: alpha-guard/one']);
  w.log([w.line(1)]);
  assert.deepEqual(w.list().lines, ['retire, waits for its own task: alpha-guard/one']);
});

test('a retire ends when the rule leaves its table: put back, it is asked again', () => {
  const w = world({ age: 300 });
  w.history(200);
  assert.equal(w.answer(ONE, 'retire').code, 0);
  w.commit({ 'hooks/alpha-guard/README.md': table('`two`') }, -10);
  w.commit({ 'hooks/alpha-guard/README.md': table('`one`') }, -20);
  assert.deepEqual(w.list({ at: NOW + 70 * DAY }).lines, ['not enough history: alpha-guard/one']);
  assert.deepEqual(w.list({ at: NOW + 80 * DAY }).lines, ['ask: alpha-guard/one']);
});

test('the last answer of a rule counts', () => {
  const w = world({ age: 500 });
  w.history(400);
  assert.equal(w.answer(ONE, 'keep').code, 0);
  assert.equal(w.answer(ONE, 'retire', QUOTE, { at: NOW + 60 * DAY }).code, 0);
  assert.deepEqual(w.list({ at: NOW + 200 * DAY }).lines, ['retire, waits for its own task: alpha-guard/one']);
  assert.deepEqual(w.answers().map((a) => a.answer), ['keep', 'retire']);
});

test('an answer is recorded with its words and the result says what is left', () => {
  const w = world({ cells: ['`one`', '`two`'] });
  w.history();
  const first = w.answer(ONE, 'keep');
  assert.equal(first.code, 0, first.err.join('\n'));
  assert.deepEqual(w.answers(), [{ time: new Date(NOW).toISOString(), rule: ONE, answer: 'keep', quote: QUOTE }]);
  const left = w.result();
  assert.deepEqual([left.schema, left.id, left.at, left.status, left.named, left.artifact], [1, 'F06', new Date(NOW).toISOString(), 'found', ['alpha-guard/two'], null]);
  assert.equal(left.summary, '1 to ask, 2 rules, 0 guards with no rule table, 0 damaged log lines');
  assert.deepEqual(first.out, [`recorded: keep ${ONE}, for 60 days`, `F06 found: ${left.summary}`]);
  assert.equal(w.answer('alpha-guard/two', 'retire').code, 0);
  assert.deepEqual([w.result().status, w.result().named], ['ok', []]);
});

test('the words of an answer are printed nowhere and are in no result', () => {
  const w = world({ cells: ['`one`', '`two`'] });
  w.history();
  const said = w.answer(ONE, 'keep');
  assert.deepEqual([said.code, w.answers()[0]?.quote], [0, QUOTE]);
  const listed = w.run(['list']);
  for (const text of [...said.out, ...said.err, ...listed.out, ...listed.err, JSON.stringify(w.result())]) assert.ok(!text.includes(QUOTE), text);
});

test('list writes no result and no answer', () => {
  const w = world();
  w.history();
  assert.deepEqual(asked(w), [ONE]);
  w.nothingWritten();
});

test('a command line that is wrong, or words that are no words, exit 2 and write nothing', () => {
  const w = world();
  w.history();
  const lines = [
    [], ['other'], ['list', 'extra'], ['list', '--quote', QUOTE], ['list', '--other'], ['answer'], ['answer', ONE], ['answer', ONE, 'keep'],
    ['answer', ONE, 'keep', '--quote'], ['answer', ONE, 'keep', '--quote', ''], ['answer', ONE, 'keep', '--quote', '  \n '],
    ['answer', ONE, 'keep', '--quote', '<his words>'], ['answer', ONE, 'keep', '--quote', ' <the words of the owner> '],
    ['answer', ONE, 'maybe', '--quote', QUOTE], ['answer', ONE, 'Keep', '--quote', QUOTE], ['answer', ONE, 'keep', 'extra', '--quote', QUOTE],
    ['answer', 'keep', '--quote', QUOTE], ['answer', ONE, 'keep', '--quote', QUOTE, '--other'],
  ];
  for (const argv of lines) {
    const r = w.run(argv);
    assert.equal(r.code, 2, JSON.stringify(argv));
    assert.deepEqual(r.out, []);
    assert.ok(r.err.length > 0 && !r.err.join('\n').includes(QUOTE), JSON.stringify(argv));
  }
  w.nothingWritten();
});

test('a home option with no folder is a usage error', () => {
  const err = [];
  for (const argv of [['list', '--home'], ['list', '--home', '--quote']]) {
    assert.equal(main(argv, { say: () => assert.fail('nothing to say'), warn: (l) => err.push(l) }), 2);
  }
  assert.equal(err.length, 2);
});

test('an answer for a rule that is not being asked is refused with exit 1 and nothing is written', () => {
  const refused = (w, rule) => {
    const r = w.answer(rule, 'keep');
    assert.equal(r.code, 1, rule);
    assert.deepEqual(r.out, []);
    assert.deepEqual(r.err, ['refused, nothing written: that rule is not being asked now (list shows the ones that are)']);
  };
  const w = world({ cells: ['`one`', '`two`'] });
  w.history();
  w.log([w.line(1, 'two')]);
  w.commit({ 'hooks/alpha-guard/README.md': table('`one`', '`two`', '`young`') }, 5);
  for (const rule of ['alpha-guard/two', 'alpha-guard/young', 'alpha-guard/none', 'one', 'other-guard/one']) refused(w, rule);
  w.nothingWritten();
  const short = world();
  short.history(10);
  refused(short, ONE);
  short.nothingWritten();
  const kept = world();
  kept.history();
  assert.equal(kept.answer(ONE, 'keep').code, 0);
  refused(kept, ONE);
  assert.equal(kept.answers().length, 1);
});

test('a damaged line of the answers file fails the list and refuses every answer', () => {
  const good = { time: new Date(NOW - DAY).toISOString(), rule: ONE, answer: 'keep', quote: QUOTE };
  const damaged = ['{ half', 'null', '[]', ...['time', 'rule', 'answer', 'quote'].map((k) => JSON.stringify({ ...good, [k]: undefined })),
    JSON.stringify({ ...good, answer: 'maybe' }), JSON.stringify({ ...good, quote: '  ' }), JSON.stringify({ ...good, time: 'yesterday' }),
    JSON.stringify({ ...good, time: new Date(NOW + 6 * MINUTE).toISOString() })];
  for (const line of damaged) {
    const w = world();
    w.history();
    const text = `${JSON.stringify(good)}\n${line}\n`;
    fs.mkdirSync(stateDir(w.home), { recursive: true });
    fs.writeFileSync(w.answersFile, text);
    failedWith(w, 'the answers file has a damaged line');
    const r = w.answer(ONE);
    assert.equal(r.code, 1, line);
    assert.deepEqual(r.err, ['refused, nothing written: the answers file has a damaged line']);
    assert.equal(fs.readFileSync(w.answersFile, 'utf8'), text);
    assert.equal(w.result(), null);
  }
});

test('an answer goes on a line of its own after a file that does not end with one', () => {
  const w = world({ cells: ['`one`', '`two`'] });
  w.history();
  fs.mkdirSync(stateDir(w.home), { recursive: true });
  fs.writeFileSync(w.answersFile, JSON.stringify({ time: new Date(NOW).toISOString(), rule: ONE, answer: 'keep', quote: QUOTE }));
  assert.equal(w.answer('alpha-guard/two').code, 0);
  assert.equal(w.answers().length, 2);
  assert.deepEqual(w.list().lines, ['keep: alpha-guard/one', 'keep: alpha-guard/two']);
});

// ---- what fails is never ok ----

test('a decision log that cannot be read fails the list and refuses an answer', (t) => {
  const w = world();
  w.history();
  fs.mkdirSync(w.logFile('.claude-worker'), { recursive: true });
  const r = w.list();
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /^the decision log of \.claude-worker cannot be read \(E\w+\)$/);
  assert.equal(w.answer(ONE).code, 1);
  w.nothingWritten();
  fs.rmSync(w.logFile('.claude-worker'), { recursive: true });
  breaking(t, fs, 'readSync', () => true, { code: 'EIO' });
  failedWith(w, 'the decision log of .claude cannot be read (EIO)');
});

test('a log that cannot be opened and a kaizen folder that cannot be looked at are failed', (t) => {
  const w = world();
  w.history();
  breaking(t, fs, 'openSync', ends('guards.jsonl'));
  failedWith(w, 'the decision log of .claude cannot be read (EPERM)');
  breaking(t, fs, 'statSync', ends('.claude/kaizen'));
  failedWith(w, 'the decision log of .claude cannot be read (EPERM)');
});

test('an answers file, a hooks folder, a guard script or a README that cannot be read is failed', (t) => {
  const w = world();
  w.history();
  for (const [method, when, summary] of [
    ['readFileSync', ends('rule-review.jsonl'), 'the answers file cannot be read (EPERM)'],
    ['readdirSync', ends('/hooks'), 'the hooks folder cannot be listed (EPERM)'],
    ['readFileSync', ends('alpha-guard.mjs'), 'the script of the guard alpha-guard cannot be read (EPERM)'],
    ['readFileSync', ends('alpha-guard/README.md'), 'the README of the guard alpha-guard cannot be read (EPERM)'],
  ]) {
    const real = fs[method];
    fs[method] = (...args) => {
      if (when(args[0])) throw Object.assign(new Error('words of the system'), { code: 'EPERM' });
      return real(...args);
    };
    t.after(() => { fs[method] = real; });
    failedWith(w, summary);
    fs[method] = real;
  }
  assert.deepEqual(asked(w), [ONE]);
});

test('an error with no code is named by its type, never by its message', (t) => {
  const w = world();
  w.history();
  breaking(t, fs, 'readdirSync', ends('/hooks'), {});
  failedWith(w, 'the hooks folder cannot be listed (TypeError)');
});

test('an error nothing expected is a failed result', () => {
  const w = world();
  w.history();
  const r = w.list({ checkout: 7 });
  assert.deepEqual([r.status, r.summary], ['failed', 'the review ended with an error (ERR_INVALID_ARG_TYPE)']);
});

test('a checkout where no guard is found is failed', () => {
  const w = world({ files: { 'hooks/README.md': 'none\n' } });
  w.history();
  failedWith(w, 'no guard was found');
});

test('a folder that is no repository and a repository with no commit are failed', () => {
  const w = world();
  w.history();
  const bare = path.join(w.root, 'bare');
  fs.cpSync(path.join(w.checkout, 'hooks'), path.join(bare, 'hooks'), { recursive: true });
  failedWith(w, gitFailed('rev-parse', 'exit 128'), { checkout: bare });
  assert.equal(spawnSync('git', ['-C', bare, 'init', '-q']).status, 0);
  failedWith(w, gitFailed('log', 'exit 128'), { checkout: bare });
});

test('a git that cannot start, ends by a signal or fails in its log is failed', (t) => {
  const w = world();
  w.history();
  const real = cp.spawnSync;
  const answerWith = (command, fake) => {
    cp.spawnSync = (bin, args, options) => (bin === 'git' && args.includes(command) ? fake : real(bin, args, options));
    syncBuiltinESMExports();
  };
  t.after(() => {
    cp.spawnSync = real;
    syncBuiltinESMExports();
  });
  for (const command of ['rev-parse', 'log', 'cat-file']) {
    answerWith(command, { error: { code: 'ENOENT' }, status: null, stdout: null });
    failedWith(w, gitFailed(command, 'ENOENT'));
    answerWith(command, { status: null, signal: 'SIGTERM', stdout: Buffer.alloc(0) });
    failedWith(w, gitFailed(command, 'signal SIGTERM'));
    answerWith(command, { status: 1, stdout: Buffer.from('words of git') });
    failedWith(w, gitFailed(command, 'exit 1'));
  }
  answerWith('cat-file', { status: 0, stdout: Buffer.from('cut') });
  failedWith(w, gitFailed('cat-file', 'a version is missing'));
});

test('a version that git no longer holds is failed, never a young rule', () => {
  const w = world({ age: 300 });
  const old = w.git(['rev-parse', 'HEAD:hooks/alpha-guard/README.md']);
  w.commit({ 'hooks/alpha-guard/README.md': table('`one`', '`two`') }, 100);
  w.history();
  fs.rmSync(path.join(w.checkout, '.git', 'objects', old.slice(0, 2), old.slice(2)), { force: true });
  failedWith(w, gitFailed('cat-file', 'a version is missing'));
});

test('a shallow clone is failed', () => {
  const w = world({ age: 300 });
  w.commit({}, 100);
  w.history();
  const clone = path.join(w.root, 'shallow');
  assert.equal(spawnSync('git', ['clone', '-q', '--depth', '1', pathToFileURL(w.checkout).href, clone]).status, 0);
  failedWith(w, 'the checkout is a shallow clone', { checkout: clone });
});

test('an answer that cannot be appended is not recorded and leaves no result', (t) => {
  const w = world();
  w.history();
  for (const method of ['mkdirSync', 'appendFileSync']) {
    const real = fs[method];
    fs[method] = () => { throw Object.assign(new Error('words of the system'), { code: 'ENOSPC' }); };
    t.after(() => { fs[method] = real; });
    const r = w.answer(ONE);
    fs[method] = real;
    assert.equal(r.code, 1, method);
    assert.deepEqual([r.out, r.err], [[], ['the answer was not recorded (ENOSPC)']]);
    w.nothingWritten();
  }
});

test('a result that cannot be written is said, and the answer stays', (t) => {
  const w = world();
  w.history();
  breaking(t, fs, 'renameSync', () => true, { code: 'EIO' });
  const r = w.answer(ONE);
  assert.equal(r.code, 1);
  assert.deepEqual(r.err, ['the answer is recorded, but the result of F06 was not written (EIO)']);
  assert.equal(w.answers().length, 1);
  assert.equal(w.result(), null);
});

test('a review that fails after the answer was recorded writes a failed result', (t) => {
  const w = world();
  w.history();
  let listed = 0;
  breaking(t, fs, 'readdirSync', (file) => ends('/hooks')(file) && ++listed > 1);
  const r = w.answer(ONE);
  assert.equal(r.code, 1);
  assert.equal(w.answers().length, 1);
  assert.deepEqual([w.result().status, w.result().summary], ['failed', 'the hooks folder cannot be listed (EPERM)']);
});

// ---- answers at once, quotes, tables, times, links and guards ----

test('an answer given while another is being written ends in the result of both', (t) => {
  const w = world({ cells: ['`one`', '`two`'] });
  w.history();
  const real = fs.mkdirSync;
  let made = 0;
  let second;
  fs.mkdirSync = (dir, ...rest) => {
    // The state folder is made for the appended line and then for the result: the second answer is given whole right before
    // the result of the first one is written, and after that one worked it out.
    if (ends('state/schedule')(dir) && ++made === 2) second = w.answer('alpha-guard/two');
    return real(dir, ...rest);
  };
  t.after(() => { fs.mkdirSync = real; });
  const first = w.answer(ONE);
  assert.deepEqual([first.code, second.code, w.answers().length], [0, 0, 2]);
  assert.deepEqual([w.result().status, w.result().named], ['ok', []]);
  assert.equal(first.out.at(-1), `F06 ok: ${w.result().summary}`);
});

test('a size of the answers file that cannot be read is said, and the answer stays', (t) => {
  for (const nth of [1, 2]) {
    const w = world();
    w.history();
    const real = fs.statSync;
    let seen = 0;
    fs.statSync = (file, ...rest) => {
      if (ends('rule-review.jsonl')(file) && ++seen === nth) throw Object.assign(new Error('words of the system'), { code: 'EIO' });
      return real(file, ...rest);
    };
    t.after(() => { fs.statSync = real; });
    const r = w.answer(ONE);
    fs.statSync = real;
    assert.equal(r.code, 1, `read ${nth}`);
    assert.deepEqual(r.err, ['the answer is recorded, but the result of F06 could not be checked: the size of the answers file cannot be read (EIO)']);
    assert.equal(w.answers().length, 1);
  }
});

test('a quote that says nothing is refused, however it is wrapped', () => {
  const w = world();
  w.history();
  for (const quote of ['...', '-', '""', "''", '\u200b', '\u{1F600}', '"<his words>"', "'<words of the owner>'", ' \u201c <his words> \u201d ', '\u00ab<his words>\u00bb']) {
    const r = w.answer(ONE, 'keep', quote);
    assert.equal(r.code, 2, JSON.stringify(quote));
    assert.deepEqual([r.out, r.err], [[], ['--quote holds no words of the owner: give what he said, not a placeholder']]);
  }
  w.nothingWritten();
});

test('a short quote is one, and is stored as it was given', () => {
  for (const quote of ['si', 'ret\u00edrala', '2', '  "si, d\u00e9jala"  ', 'keep the <push> one']) {
    const w = world();
    w.history();
    assert.equal(w.answer(ONE, 'keep', quote).code, 0, quote);
    assert.equal(w.answers()[0].quote, quote);
    assert.deepEqual(w.list().lines, ['keep: alpha-guard/one']);
  }
});

test('a line of the answers file with a quote that says nothing, or no rule, is damaged', () => {
  const good = { time: new Date(NOW - DAY).toISOString(), rule: ONE, answer: 'retire', quote: QUOTE };
  for (const change of [{ quote: '<his words>' }, { quote: '...' }, { quote: '"<his words>"' }, { rule: '' }, { rule: 'one' }, { rule: '/one' }, { rule: 'alpha-guard/' }]) {
    const w = world();
    w.history();
    fs.mkdirSync(stateDir(w.home), { recursive: true });
    fs.writeFileSync(w.answersFile, `${JSON.stringify({ ...good, ...change })}\n`);
    failedWith(w, 'the answers file has a damaged line');
  }
});

test('a fenced example is not the rule table of a guard', () => {
  const fence = (mark, close = mark) => [mark, '| Rule | Denies |', '| --- | --- |', '| `example` | x |', close];
  for (const example of [fence('```'), fence('~~~'), fence('```md', '```'), ['````', '```', ...fence('```'), '````'], ['  ```', '  | Rule |', '  ```']]) {
    const w = world({ files: guard('alpha-guard', ['# guard', '', ...example, '', table('`one`')].join('\r\n')) });
    w.history();
    assert.deepEqual(w.list().lines, ['ask: alpha-guard/one'], example.join(' / '));
  }
  // Three backticks around words on one line open no fence.
  const inline = world({ files: guard('alpha-guard', ['``` `x` ```', '', table('`one`')].join('\n')) });
  inline.history();
  assert.deepEqual(inline.list().lines, ['ask: alpha-guard/one']);
  const only = world({ files: guard('alpha-guard', ['```', table('`one`')].join('\n')) });
  only.history();
  assert.deepEqual(only.list().lines, ['no rule table: alpha-guard']);
});

test('a time that is not the ISO form of its moment is damaged, in the log and in the answers', () => {
  const times = ['2030-02-30T12:00:00.000Z', '2030-04-31T12:00:00.000Z', '2030-02-01', '2030-02-01T12:00:00Z', 1893456000000];
  const w = world();
  w.log(times.map((time) => ({ ...w.line(100, 'other', 'other-guard'), time })));
  const r = w.list();
  assert.equal(r.lines[0], 'not enough history: 0 of 60 days');
  assert.match(r.summary, /, 5 damaged log lines$/);
  for (const time of times) {
    const answered = world();
    answered.history();
    fs.mkdirSync(stateDir(answered.home), { recursive: true });
    fs.writeFileSync(answered.answersFile, `${JSON.stringify({ time, rule: ONE, answer: 'keep', quote: QUOTE })}\n`);
    failedWith(answered, 'the answers file has a damaged line');
  }
});

// A link whose target is not there. A junction needs no right of its own on Windows; elsewhere it is a plain link.
const dangling = (file) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'nowhere', 'target'), file, 'junction');
};

test('a log or an answers file that is a link to nothing is failed, never absent', () => {
  const log = world();
  log.history();
  dangling(log.logFile('.claude-worker'));
  failedWith(log, 'the decision log of .claude-worker cannot be read (ENOENT)');
  assert.equal(log.answer(ONE).code, 1);
  log.nothingWritten();
  const answers = world();
  answers.history();
  dangling(answers.answersFile);
  failedWith(answers, 'the answers file cannot be read (ENOENT)');
  const r = answers.answer(ONE);
  assert.deepEqual([r.code, r.err], [1, ['refused, nothing written: the answers file cannot be read (ENOENT)']]);
  assert.equal(fs.existsSync(path.join(ROOT, 'nowhere')), false);
});

test('a missing file that cannot be looked at is failed', (t) => {
  const w = world();
  w.history();
  breaking(t, fs, 'lstatSync', ends('rule-review.jsonl'));
  failedWith(w, 'the answers file cannot be read (EPERM)');
});

test('a guard is a script with a line that calls runGuard, and a comment or a text is no call', () => {
  const w = world({
    files: {
      'hooks/spaced-guard/spaced-guard.mjs': 'await runGuard ({ name: 1 });\n',
      'hooks/spaced-guard/README.md': table('`a`'),
      'hooks/indented-guard/indented-guard.mjs': 'if (main) {\r\n  await  runGuard({ name: 2 });\r\n}\r\n',
      'hooks/indented-guard/README.md': table('`b`'),
      'hooks/talk-hook/talk-hook.mjs': "// runGuard(\n/**\n * runGuard(x)\n */\nconst s = 'runGuard(';\n",
      'hooks/talk-hook/README.md': table('`ghost`'),
    },
  });
  w.history();
  assert.deepEqual(asked(w), ['indented-guard/b', 'spaced-guard/a']);
});

test('a rule that only a merge brought in is as old as the merge', () => {
  for (const [merged, line] of [[59, 'not enough history'], [60, 'ask']]) {
    const w = world({ age: 200 });
    w.git(['checkout', '-q', '-b', 'side']);
    w.commit({ 'hooks/alpha-guard/README.md': table('`one`', '`two`') }, 150);
    w.git(['checkout', '-q', 'main']);
    w.git(['merge', '-q', '--no-ff', '-m', 'merge', 'side'], w.dated(merged));
    w.history();
    assert.deepEqual(w.list().lines, ['ask: alpha-guard/one', `${line}: alpha-guard/two`], `merged ${merged} days ago`);
  }
});

// ---- the real command, runner and start hook ----

const scratchEnv = (w, extra = {}) => {
  const temp = path.join(w.root, 'tmp');
  fs.mkdirSync(temp, { recursive: true });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(ENGRAM_|KAIZEN_|CODEX_|CLAUDE_)/i.test(key)) delete env[key];
  return {
    ...env, HOME: w.home, USERPROFILE: w.home, TEMP: temp, TMP: temp, TMPDIR: temp,
    KAIZEN_GUARD_HOME: path.join(w.home, '.claude', 'kaizen'), ENGRAM_DATA_DIR: path.join(w.root, 'engram'),
    KAIZEN_ENGRAM_BACKUP_DIR: path.join(w.root, 'backups'), KAIZEN_ENGRAM_BIN: path.join(w.root, 'no-engram'), ...extra,
  };
};

test('the script of a checkout prints the lines and ends with the RESULT line of a job', () => {
  const w = world({ now: Date.now() });
  w.history();
  w.write(Object.fromEntries(['tools/daily/rule-review.mjs', 'checks/schedule.mjs'].map((f) => [f, fs.readFileSync(path.join(REPO, f), 'utf8')])));
  const node = (args) => spawnSync(process.execPath, [path.join(w.checkout, 'tools', 'daily', 'rule-review.mjs'), ...args], { cwd: w.root, env: scratchEnv(w), encoding: 'utf8' });
  const r = node(['list', '--home', w.home]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `ask: ${ONE}\nRESULT {"status":"found","summary":"1 to ask, 1 rules, 0 guards with no rule table, 0 damaged log lines","named":["${ONE}"],"artifact":null}\n`);
  assert.equal(node(['list', '--home']).status, 2);
  assert.equal(node(['answer', ONE, 'keep', '--home', w.home]).status, 2);
  assert.equal(node(['answer', 'alpha-guard/none', 'keep', '--quote', QUOTE, '--home', w.home]).status, 1);
  assert.equal(node(['answer', ONE, 'keep', '--quote', QUOTE, '--home', w.home]).status, 0);
  assert.equal(w.result().status, 'ok');
});

test('the shipped table runs the review as a job of the daily runner', () => {
  const w = world();
  const r = spawnSync(process.execPath, [path.join(REPO, 'tools', 'daily', 'daily.mjs'), 'run', '--job', 'F06', '--home', w.home], { cwd: w.root, env: scratchEnv(w), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), 'ok F06');
  const result = w.result();
  assert.equal(result.status, 'ok');
  assert.match(result.summary, /^not enough history: 0 of 60 days, \d+ rules, \d+ guards with no rule table, 0 damaged log lines$/);
});

test('the start hook asks the owner and names a rule that is left', () => {
  const w = world({ now: Date.now(), cells: ['`one`', '`two`'] });
  w.history();
  assert.equal(w.answer(ONE).code, 0);
  for (const [id, entry] of Object.entries(loadTable())) {
    if (id !== 'F06' && entry.state === 'built') writeResult(w.home, { schema: 1, id, at: new Date().toISOString(), status: 'ok', summary: 'done', named: [], artifact: null });
  }
  const r = spawnSync(process.execPath, [path.join(REPO, 'hooks', 'daily-start', 'daily-start.mjs')], {
    cwd: w.root, env: scratchEnv(w, { KAIZEN_ROOT: REPO }), encoding: 'utf8', input: JSON.stringify({ session_id: 's-1', source: 'startup' }),
  });
  assert.equal(r.status, 0, r.stderr);
  const [line] = r.stdout.split('\n').filter((l) => l.startsWith('Kaizen, found: '));
  assert.ok(line, r.stdout);
  assert.match(line, /ask the owner/);
  assert.match(line, /: alpha-guard\/two$/);
});

test('answers given at once by several processes end in the result of all of them', async () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const w = world({ now: Date.now(), cells: names.map((n) => `\`${n}\``) });
  w.history();
  w.write(Object.fromEntries(['tools/daily/rule-review.mjs', 'checks/schedule.mjs'].map((f) => [f, fs.readFileSync(path.join(REPO, f), 'utf8')])));
  const script = path.join(w.checkout, 'tools', 'daily', 'rule-review.mjs');
  const env = scratchEnv(w);
  const codes = await Promise.all(names.map((name) => new Promise((resolve) => {
    const child = spawn(process.execPath, [script, 'answer', `alpha-guard/${name}`, 'keep', '--quote', QUOTE, '--home', w.home], { cwd: w.root, env, stdio: 'ignore' });
    child.on('exit', resolve);
  })));
  assert.deepEqual(codes, names.map(() => 0));
  assert.equal(w.answers().length, names.length);
  assert.deepEqual([w.result().status, w.result().named], ['ok', []]);
});

test('every rule of every rule table of the shipped hooks is a string of the code that names it', () => {
  const w = world();
  const hooks = path.join(REPO, 'hooks');
  const code = (folder) => fs.readdirSync(path.join(hooks, folder)).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'))
    .map((f) => fs.readFileSync(path.join(hooks, folder, f), 'utf8')).join('\n');
  const rules = w.list({ checkout: REPO }).lines.map((l) => /: ([^\s/]+)\/(\S+)$/.exec(l)).filter(Boolean);
  assert.ok(rules.length > 40, 'the tables were read');
  const lib = code('lib');
  const unnamed = rules.filter(([, name, rule]) => {
    const text = `${code(name)}\n${lib}`;
    return ![`'${rule}'`, `"${rule}"`, `\`${rule}\``].some((quoted) => text.includes(quoted));
  });
  assert.deepEqual(unnamed.map(([, name, rule]) => `${name}/${rule}`), []);
});
