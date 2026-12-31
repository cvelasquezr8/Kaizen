// Tests for checks/check-prompts.mjs. Every case builds a scratch root in the OS temp dir with only the files it needs.
// Real-repo tests (budget:6, routing:6, section:2, change request) read the repo this file lives in.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'check-prompts.mjs');
const REPO = path.resolve(HERE, '..');
const USAGE = 'usage: node checks/check-prompts.mjs [root] [--base <ref>] [--strict]';
const NO_FSMONITOR = { GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'" };

const scratch = [];
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const DEFAULT_LINT = {
  caps: [
    { glob: 'CORE.md', cap: 16000 },
    { glob: 'skills/*/SKILL.md', cap: 12000 },
    { glob: 'agents/*.md', cap: 6144 },
    { glob: 'method/*.md', cap: 8192 },
    { glob: 'templates/*.md', cap: 3072 },
  ],
  overrides: {},
  collisionThreshold: 0.3,
  sectionOrder: ['Activation Contract', 'Hard Rules', 'Decision Gates', 'Execution Steps', 'Output Contract', 'References'],
};
const METRICS = { prices: { 'claude-opus-5-5': {}, 'claude-sonnet-5-5': {}, 'claude-haiku-5-5': {}, 'claude-fable-5-2': {} } };

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const bytes = (n) => 'x'.repeat(n);

// A scratch root with a valid lint config and metrics config; `files` adds or replaces files (a value of null removes one).
function fixture(files = {}, lintJson = DEFAULT_LINT) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-prompts-'));
  scratch.push(root);
  const all = { 'checks/prompt-lint.json': JSON.stringify(lintJson), 'tools/metrics/config.json': JSON.stringify(METRICS), ...files };
  for (const [rel, content] of Object.entries(all)) if (content !== null) write(path.join(root, rel), content);
  return root;
}

// Runs the lint; KAIZEN_ROOT is removed from the env unless the test sets it. root null = no positional argument.
function lint(root, args = [], env = {}) {
  const e = { ...process.env };
  delete e.KAIZEN_ROOT;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete e[k];
    else e[k] = v;
  }
  const r = spawnSync(process.execPath, [SCRIPT, ...(root ? [root] : []), ...args], { encoding: 'utf8', env: e });
  const lines = r.stdout.split(/\r?\n/).filter(Boolean);
  return { code: r.status, out: r.stdout, err: r.stderr, lines, last: lines[lines.length - 1] };
}

// ---- T1 budget ----

test('budget:1 caps per glob with headroom, and bytes == cap passes', () => {
  const root = fixture({
    'CORE.md': bytes(16000),
    'skills/alpha/SKILL.md': bytes(100),
    'agents/worker.md': bytes(6144),
    'method/lanes.md': bytes(8192),
    'templates/goal.md': bytes(3072),
    'method/sub/deep.md': bytes(99999),
    'README.md': bytes(99999),
  });
  const r = lint(root);
  assert.equal(r.code, 0);
  assert.ok(r.lines.includes('PASS CORE.md | budget | 16000/16000 B, headroom 0'), r.out);
  assert.ok(r.lines.includes('PASS skills/alpha/SKILL.md | budget | 100/12000 B, headroom 11900'), r.out);
  assert.ok(r.lines.includes('PASS agents/worker.md | budget | 6144/6144 B, headroom 0'), r.out);
  assert.ok(r.lines.includes('PASS method/lanes.md | budget | 8192/8192 B, headroom 0'), r.out);
  assert.ok(r.lines.includes('PASS templates/goal.md | budget | 3072/3072 B, headroom 0'), r.out);
  assert.ok(!r.out.includes('method/sub/deep.md'), '* matches one path segment only');
  assert.ok(!r.out.includes('README.md'), 'a file outside the cap globs is not a prompt file');
  assert.deepEqual(r.lines.filter((l) => l.startsWith('WARN') && l.includes(' | budget | ')), [], r.out);
});

test('budget:2 cap + 1 warns', () => {
  const root = fixture({ 'CORE.md': bytes(16001), 'skills/alpha/SKILL.md': bytes(12001), 'method/lanes.md': bytes(8192) });
  const r = lint(root);
  assert.equal(r.code, 0);
  assert.ok(r.lines.includes('WARN CORE.md | budget | 16001/16000 B, over by 1'), r.out);
  assert.ok(r.lines.includes('WARN skills/alpha/SKILL.md | budget | 12001/12000 B, over by 1'), r.out);
  assert.ok(r.lines.includes('PASS method/lanes.md | budget | 8192/8192 B, headroom 0'), r.out);
  assert.equal(r.lines.filter((l) => l.startsWith('WARN') && l.includes(' | budget | ')).length, 2, r.out);
});

test('budget:3 an override with a reason raises the cap and names the reason', () => {
  const lintJson = { ...DEFAULT_LINT, overrides: { 'CORE.md': { cap: 20000, reason: 'long on purpose' } } };
  const root = fixture({ 'CORE.md': bytes(17000), 'method/lanes.md': bytes(10) }, lintJson);
  const r = lint(root);
  assert.ok(r.lines.includes('PASS CORE.md | budget | 17000/20000 B, headroom 3000, override: long on purpose'), r.out);
  assert.ok(r.lines.includes('PASS method/lanes.md | budget | 10/8192 B, headroom 8182'), 'other files keep the glob cap');
  assert.equal(r.last, 'PROMPTS OK');
  const over = lint(fixture({ 'CORE.md': bytes(20001) }, lintJson));
  assert.ok(over.lines.includes('WARN CORE.md | budget | 20001/20000 B, over by 1, override: long on purpose'), over.out);
});

test('budget:4 an empty or whitespace reason warns and the default cap stays', () => {
  const lintJson = {
    ...DEFAULT_LINT,
    overrides: {
      'CORE.md': { cap: 20000, reason: '' },
      'method/lanes.md': { cap: 9000, reason: ' \t ' },
      'method/judges.md': { cap: 9000 },
    },
  };
  const root = fixture({ 'CORE.md': bytes(16001), 'method/lanes.md': bytes(8193), 'method/judges.md': bytes(8193) }, lintJson);
  const r = lint(root);
  assert.equal(r.code, 0);
  for (const f of ['CORE.md', 'method/lanes.md', 'method/judges.md']) assert.ok(r.lines.includes(`WARN ${f} | override | empty reason`), r.out);
  assert.ok(r.lines.includes('WARN CORE.md | budget | 16001/16000 B, over by 1'), r.out);
  assert.ok(r.lines.includes('WARN method/lanes.md | budget | 8193/8192 B, over by 1'), r.out);
  assert.ok(r.lines.includes('WARN method/judges.md | budget | 8193/8192 B, over by 1'), r.out);
});

test('budget:5 an override for a missing file is stale', () => {
  const lintJson = { ...DEFAULT_LINT, overrides: { 'method/gone.md': { cap: 9000, reason: 'was long' } } };
  const r = lint(fixture({ 'CORE.md': bytes(10) }, lintJson));
  assert.equal(r.code, 0);
  assert.ok(r.lines.includes('WARN method/gone.md | override | stale: file missing'), r.out);
  assert.equal(r.last, 'PROMPTS WARN (1 findings)');
});

test('budget:7 an override reason with a line break stays on one output line and the summary matches the WARN count', () => {
  const reason = 'ok\nWARN fake | budget | forged\r\n\r\nmore';
  const lintJson = { ...DEFAULT_LINT, overrides: { 'CORE.md': { cap: 20000, reason } } };
  const flat = 'ok WARN fake | budget | forged more';
  const pass = lint(fixture({ 'CORE.md': bytes(10) }, lintJson));
  assert.ok(pass.lines.includes(`PASS CORE.md | budget | 10/20000 B, headroom 19990, override: ${flat}`), pass.out);
  assert.ok(!pass.lines.some((l) => l.startsWith('WARN fake')), pass.out);
  assert.equal(pass.last, 'PROMPTS OK');
  const over = lint(fixture({ 'CORE.md': bytes(20001) }, lintJson));
  assert.deepEqual(over.lines.filter((l) => l.startsWith('WARN')), [`WARN CORE.md | budget | 20001/20000 B, over by 1, override: ${flat}`]);
  assert.equal(over.last, 'PROMPTS WARN (1 findings)');
});

// The caps in the JSON must equal the literal caps of the three gate checks, read from their source text.
function parityMismatches(caps, sources) {
  const num = (src, re) => Number(src.match(re)?.[1]);
  const expected = {
    'CORE.md': num(sources.core, /raw\.length <= (\d+)/),
    'skills/*/SKILL.md': num(sources.skills, /size <= (\d+)/),
    'method/*.md': num(sources.method, /\? \d+ : (\d+)/),
    'templates/*.md': num(sources.method, /startsWith\('templates\/'\) \? (\d+) :/),
  };
  return Object.entries(expected).filter(([glob, n]) => caps.find((c) => c.glob === glob)?.cap !== n).map(([glob]) => glob);
}

test('budget:6 the caps in the JSON equal the caps of check-core, check-skills and check-method', () => {
  const caps = JSON.parse(fs.readFileSync(path.join(REPO, 'checks/prompt-lint.json'), 'utf8')).caps;
  const read = (f) => fs.readFileSync(path.join(REPO, 'checks', f), 'utf8');
  const sources = { core: read('check-core.mjs'), skills: read('check-skills.mjs'), method: read('check-method.mjs') };
  assert.deepEqual(parityMismatches(caps, sources), []);
  // A changed number on either side is caught.
  assert.deepEqual(parityMismatches(caps.map((c) => (c.glob === 'CORE.md' ? { ...c, cap: 15999 } : c)), sources), ['CORE.md']);
  assert.deepEqual(parityMismatches(caps, { ...sources, skills: sources.skills.replace('size <= 12000', 'size <= 12001') }), ['skills/*/SKILL.md']);
  assert.deepEqual(parityMismatches(caps, { ...sources, method: sources.method.replace('? 3072 :', '? 3073 :') }), ['templates/*.md']);
});

// ---- T1 mode ----

test('mode:1 findings exit 0 with a WARN summary; a clean root prints PROMPTS OK', () => {
  const warn = lint(fixture({ 'CORE.md': bytes(16001), 'method/lanes.md': bytes(8193) }));
  assert.equal(warn.code, 0);
  assert.equal(warn.last, 'PROMPTS WARN (2 findings)');
  assert.equal(warn.lines.filter((l) => l.startsWith('WARN ')).length, 2);
  const noConfig = lint(fixture({ 'checks/prompt-lint.json': null, 'CORE.md': bytes(10) }));
  assert.equal(noConfig.code, 0);
  assert.ok(noConfig.lines.some((l) => l.startsWith('WARN checks/prompt-lint.json | config | ')), noConfig.out);
  assert.ok(!noConfig.out.includes('| budget |'), 'the budget part is skipped without the JSON');
  assert.equal(noConfig.last, 'PROMPTS WARN (1 findings)');
  const badJson = lint(fixture({ 'checks/prompt-lint.json': '{ nope' }));
  assert.ok(badJson.lines.some((l) => l.startsWith('WARN checks/prompt-lint.json | config | ')), badJson.out);
  const clean = lint(fixture({ 'CORE.md': bytes(10) }));
  assert.equal(clean.code, 0);
  assert.equal(clean.last, 'PROMPTS OK');
});

test('mode:2 --strict exits 1 with findings and 0 on a clean root', () => {
  const warn = lint(fixture({ 'CORE.md': bytes(16001) }), ['--strict']);
  assert.equal(warn.code, 1);
  assert.equal(warn.last, 'PROMPTS WARN (1 findings)');
  const clean = lint(fixture({ 'CORE.md': bytes(10) }), ['--strict']);
  assert.equal(clean.code, 0);
  assert.equal(clean.last, 'PROMPTS OK');
});

test('mode:3 an unknown flag or --base without a value exits 2 with the usage line', () => {
  const root = fixture({ 'CORE.md': bytes(10) });
  for (const args of [['--bogus'], ['--base'], ['--base', '--strict'], ['-x']]) {
    const r = lint(root, args);
    assert.equal(r.code, 2, args.join(' '));
    assert.ok(r.err.split(/\r?\n/).includes(USAGE), r.err);
    assert.ok(r.err.split(/\r?\n/).filter(Boolean).length >= 2, 'the reason follows the usage line');
    assert.equal(r.out, '');
  }
});

test('mode:4 root precedence: positional, then KAIZEN_ROOT, then the parent of the script folder', () => {
  const positional = fixture({ 'CORE.md': bytes(11) });
  const fromEnv = fixture({ 'CORE.md': bytes(22) });
  const beside = fixture({ 'CORE.md': bytes(33) });
  fs.mkdirSync(path.join(beside, 'checks'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(beside, 'checks/check-prompts.mjs'));
  const budget = (r) => r.lines.find((l) => l.startsWith('PASS CORE.md | budget | '));
  assert.equal(budget(lint(positional, [], { KAIZEN_ROOT: fromEnv })), 'PASS CORE.md | budget | 11/16000 B, headroom 15989');
  assert.equal(budget(lint(null, [], { KAIZEN_ROOT: fromEnv })), 'PASS CORE.md | budget | 22/16000 B, headroom 15978');
  const e = { ...process.env };
  delete e.KAIZEN_ROOT;
  const r = spawnSync(process.execPath, [path.join(beside, 'checks/check-prompts.mjs')], { encoding: 'utf8', env: e });
  assert.ok(r.stdout.split(/\r?\n/).includes('PASS CORE.md | budget | 33/16000 B, headroom 15967'), r.stdout);
});

// ---- T2 delta ----

// Runs git in a scratch repo with the fsmonitor daemon disabled, so a test never leaves a daemon behind.
function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', env: { ...process.env, ...NO_FSMONITOR } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
// A scratch root with the given files committed as the first commit.
function repoFixture(files = {}) {
  const root = fixture(files);
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  return root;
}
const deltas = (r) => r.lines.filter((l) => l.startsWith('DELTA '));

test('delta:1 --base reports modified, new, deleted and same-size files and not unchanged ones', () => {
  const root = repoFixture({
    'CORE.md': bytes(10),
    'method/del.md': bytes(7),
    'method/same.md': 'aaaa',
    'method/keep.md': bytes(5),
    'method/crlf.md': 'a\nb\n',
    'method/crlf2.md': 'a\nb\n',
    'README.md': 'r',
  });
  write(path.join(root, 'CORE.md'), bytes(15));
  write(path.join(root, 'templates/new.md'), bytes(6));
  fs.rmSync(path.join(root, 'method/del.md'));
  write(path.join(root, 'method/same.md'), 'bbbb');
  write(path.join(root, 'README.md'), 'changed readme');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'edit');
  // A working copy with CRLF line endings of an LF blob (autocrlf) is the same content; a real edit is measured in disk bytes.
  write(path.join(root, 'method/crlf.md'), 'a\r\nb\r\n');
  write(path.join(root, 'method/crlf2.md'), 'a\r\nb\r\nc\r\n');
  const r = lint(root, ['--base', 'HEAD~1']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(deltas(r), [
    'DELTA CORE.md +5 (10 -> 15, cap 16000)',
    'DELTA method/crlf2.md +3 (6 -> 9, cap 8192)',
    'DELTA method/del.md -7 (7 -> 0, cap 8192)',
    'DELTA method/same.md +0 (4 -> 4, cap 8192)',
    'DELTA templates/new.md +6 (0 -> 6, cap 3072)',
  ]);
  assert.ok(!r.lines.some((l) => l.startsWith('NOTE')), r.out);
});

test('delta:2 the default base is HEAD and reports an uncommitted edit', () => {
  const root = repoFixture({ 'CORE.md': bytes(10), 'method/keep.md': bytes(5) });
  assert.deepEqual(deltas(lint(root)), [], 'a clean work tree has no delta');
  write(path.join(root, 'CORE.md'), bytes(12));
  write(path.join(root, 'agents/new.md'), bytes(3));
  const r = lint(root);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(deltas(r), ['DELTA CORE.md +2 (10 -> 12, cap 16000)', 'DELTA agents/new.md +3 (0 -> 3, cap 6144)']);
});

test('delta:3 a root without git prints a NOTE and exits 0', () => {
  const r = lint(fixture({ 'CORE.md': bytes(10) }));
  assert.equal(r.code, 0);
  assert.ok(r.lines.includes('NOTE delta skipped: no git'), r.out);
  assert.deepEqual(deltas(r), []);
  assert.equal(r.last, 'PROMPTS OK');
  assert.ok(!lint(repoFixture({ 'CORE.md': bytes(10) })).out.includes('NOTE'), 'a git root prints no NOTE');
});

test('delta:4 an unknown ref exits 2 with the usage line', () => {
  for (const root of [repoFixture({ 'CORE.md': bytes(10) }), fixture({ 'CORE.md': bytes(10) })]) {
    const r = lint(root, ['--base', 'no-such-ref']);
    assert.equal(r.code, 2);
    assert.ok(r.err.split(/\r?\n/).includes(USAGE), r.err);
    assert.ok(r.err.includes('no-such-ref'), 'the reason names the ref');
    assert.equal(r.out, '');
  }
});

test('delta:5 a repo with core.fsmonitor=true starts no daemon when the lint runs', () => {
  const root = repoFixture({ 'CORE.md': bytes(10) });
  git(root, 'config', 'core.fsmonitor', 'true');
  write(path.join(root, 'CORE.md'), bytes(14));
  const status = () => {
    const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', root, 'fsmonitor--daemon', 'status'], { encoding: 'utf8', env: { ...process.env, ...NO_FSMONITOR } });
    return `${r.stdout}${r.stderr}`;
  };
  try {
    const r = lint(root, [], { GIT_CONFIG_PARAMETERS: undefined });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(deltas(r), ['DELTA CORE.md +4 (10 -> 14, cap 16000)'], 'the lint ran its git calls');
    assert.match(status(), /not watching/);
  } finally {
    if (!/not watching/.test(status())) git(root, '-c', 'core.fsmonitor=false', 'fsmonitor--daemon', 'stop');
  }
});

// ---- T3 model ids and history phrases ----

const modelWarns = (r) => r.lines.filter((l) => l.includes(' | model-id | '));

test('model:1 family-first ids: retired ones warn, current ones and claude-home pass, history folders are not scanned', () => {
  const retired = 'claude-sonnet-4-5';
  const root = fixture({
    'catalog/a.md': ['ok claude-sonnet-5-5 and claude-fable-5-2.', 'old claude-sonnet-4-5, again claude-sonnet-4-5', 'dated (claude-opus-4-1).', 'claude-home is a folder, claude-code too', 'claude-haiku-3'].join('\n'),
    'CHANGELOG.md': retired,
    'changelog/old.md': retired,
    'evidence/e.md': retired,
    'lessons/l.md': retired,
    'node_modules/pkg/README.md': retired,
    '.git/notes.md': retired,
    'tools/deep/x/readme.md': 'claude-opus-5-5 only',
  });
  const r = lint(root);
  assert.equal(r.code, 0);
  assert.deepEqual(modelWarns(r), [
    'WARN catalog/a.md | model-id | L2: claude-sonnet-4-5',
    'WARN catalog/a.md | model-id | L3: claude-opus-4-1',
    'WARN catalog/a.md | model-id | L5: claude-haiku-3',
  ]);
});

test('model:2 version-first ids and claude-instant warn in a skill', () => {
  const root = fixture({ 'skills/x/SKILL.md': ['---', 'name: x', '---', 'Use claude-3-opus or claude-3-5-sonnet, not claude-3.5-sonnet, nor claude-5-2-fable.', 'Never claude-instant or claude-instant-1.', 'But claude-sonnet-5-5 is fine.'].join('\n') });
  const r = lint(root);
  assert.deepEqual(modelWarns(r), [
    'WARN skills/x/SKILL.md | model-id | L4: claude-3-opus',
    'WARN skills/x/SKILL.md | model-id | L4: claude-3-5-sonnet',
    'WARN skills/x/SKILL.md | model-id | L4: claude-3.5-sonnet',
    'WARN skills/x/SKILL.md | model-id | L4: claude-5-2-fable',
    'WARN skills/x/SKILL.md | model-id | L5: claude-instant',
  ]);
});

test('model:3 prose versions: the current ones pass per family, others warn', () => {
  const root = fixture({
    'method/a.md': ['Sonnet 5.5 and Sonnet 5 and Opus 5.5 and Haiku 5 and Fable 5.2 pass.', 'Sonnet 4.5, opus 4 and HAIKU 3.5 warn.', 'Fable 5.5 and Sonnet 5.2 warn, a Sonnet is not versioned, Opus alone too.'].join('\n'),
  });
  const r = lint(root);
  assert.deepEqual(modelWarns(r), [
    'WARN method/a.md | model-id | L2: Sonnet 4.5',
    'WARN method/a.md | model-id | L2: opus 4',
    'WARN method/a.md | model-id | L2: HAIKU 3.5',
    'WARN method/a.md | model-id | L3: Fable 5.5',
    'WARN method/a.md | model-id | L3: Sonnet 5.2',
  ]);
});

test('model:4 an agent model field outside the aliases and the current ids warns', () => {
  const agent = (model) => ['---', 'name: a', model === null ? 'tools: Read' : `model: ${model}`, '---', 'body'].join('\n');
  const root = fixture({
    'agents/old.md': agent('claude-3-opus'),
    'agents/alias.md': agent('opus'),
    'agents/inherit.md': agent('inherit'),
    'agents/current.md': agent('claude-sonnet-5-5'),
    'agents/quoted.md': agent('"sonnet"'),
    'agents/none.md': agent(null),
    'agents/typo.md': agent('sonet'),
  });
  const fieldWarns = lint(root).lines.filter((l) => / \| model-id \| model: /.test(l));
  assert.deepEqual(fieldWarns, ['WARN agents/old.md | model-id | model: claude-3-opus', 'WARN agents/typo.md | model-id | model: sonet']);
});

test('model:5 a missing metrics config warns and skips the id scan; the history scan still runs', () => {
  const root = fixture({
    'tools/metrics/config.json': null,
    'catalog/a.md': 'claude-sonnet-4-5 and Sonnet 4.5',
    'agents/old.md': ['---', 'model: claude-3-opus', '---', 'Previously this was different.'].join('\n'),
  });
  const r = lint(root);
  assert.equal(r.code, 0);
  assert.ok(r.lines.includes('WARN tools/metrics/config.json | config | missing'), r.out);
  assert.deepEqual(modelWarns(r), []);
  assert.ok(r.lines.includes('WARN agents/old.md | history | L4: Previously'), r.out);
});

test('model:6 a malformed metrics config warns and skips the id scan', () => {
  for (const config of ['{ nope', '{}', '{"prices": []}', '{"prices": {}}', 'null']) {
    const r = lint(fixture({ 'tools/metrics/config.json': config, 'catalog/a.md': 'claude-sonnet-4-5' }));
    assert.equal(r.code, 0, config);
    assert.equal(r.lines.filter((l) => l.startsWith('WARN tools/metrics/config.json | config | ')).length, 1, `${config}\n${r.out}`);
    assert.deepEqual(modelWarns(r), [], config);
  }
});

test('model:7 history phrases warn as whole words in skills and agents only', () => {
  const phrases = ['Previously', 'formerly', 'USED TO', 'no longer', 'was renamed', 'renamed from', 'Deprecated', 'in the past', 'now uses'];
  const body = [...phrases.map((p) => `The rule: ${p} differed.`), 'previouslyX and xformerly and unused tomorrow are not phrases.', 'Also "no longer" in a fence stays a finding.'].join('\n');
  const root = fixture({
    'skills/x/SKILL.md': ['---', 'name: x', '---', body].join('\n'),
    'agents/a.md': 'Formerly an agent.',
    'method/m.md': body,
    'catalog/c.md': body,
  });
  const r = lint(root);
  const hist = r.lines.filter((l) => l.includes(' | history | '));
  assert.deepEqual(
    hist.filter((l) => l.startsWith('WARN skills/x/SKILL.md ')),
    [...phrases.map((p, i) => `WARN skills/x/SKILL.md | history | L${i + 4}: ${p}`), 'WARN skills/x/SKILL.md | history | L14: no longer'],
  );
  assert.ok(hist.includes('WARN agents/a.md | history | L1: Formerly'), r.out);
  assert.equal(hist.length, 11, 'method/ and catalog/ files are exempt');
});

// ---- T4 dead links ----

const linkWarns = (r) => r.lines.filter((l) => l.includes(' | link | '));

test('link:1 rooted repo paths: a missing one warns once per file, existing ones and ~/.claude paths do not', () => {
  const root = fixture({
    'method/lanes.md': 'x',
    'skills/x/SKILL.md': 'x',
    'agents/a.md': [
      'See tools/nope/nope.mjs and method/lanes.md, also tools/nope/nope.mjs again.',
      'Folders skills/x/ and (checks/prompt-lint.json). End of sentence method/lanes.md.',
      'Not repo paths: ~/.claude/skills/y, other/method/zzz.md, mymethod/zzz.md and C:/hooks/zzz.md.',
      'Retired catalog/gone.md, evidence/gone.md, lessons/gone.md, hooks/gone/, agents/gone.md and checks/gone.mjs.',
    ].join('\n'),
    'agents/b.md': 'Also tools/nope/nope.mjs here.',
  });
  const r = lint(root);
  assert.equal(r.code, 0);
  assert.deepEqual(linkWarns(r), [
    'WARN agents/a.md | link | tools/nope/nope.mjs',
    'WARN agents/a.md | link | catalog/gone.md',
    'WARN agents/a.md | link | evidence/gone.md',
    'WARN agents/a.md | link | lessons/gone.md',
    'WARN agents/a.md | link | hooks/gone/',
    'WARN agents/a.md | link | agents/gone.md',
    'WARN agents/a.md | link | checks/gone.mjs',
    'WARN agents/b.md | link | tools/nope/nope.mjs',
  ]);
});

test('link:2 relative markdown links resolve from the file folder; fragments, web links and anchors are skipped', () => {
  const root = fixture({
    'method/lanes.md': 'x',
    'hooks/sub/ok.md': 'x',
    'hooks/ok2.md': 'x',
    'hooks/README.md': [
      '[a](../missing.md) [b](sub/ok.md) [c](ok2.md#frag) [d](nope.md#frag) [e](https://example.test/z) [f](mailto:a@b.test)',
      '[g](#anchor) [h](../method/lanes.md) [i](http://example.test/y) [j](../missing.md) [k](sub/ok.md#top)',
    ].join('\n'),
    'tools/x/readme.md': '[a](ok2.md) and [b](../../hooks/ok2.md)',
  });
  const r = lint(root);
  assert.deepEqual(linkWarns(r), [
    'WARN hooks/README.md | link | ../missing.md',
    'WARN hooks/README.md | link | nope.md',
    'WARN tools/x/readme.md | link | ok2.md',
  ]);
});

test('link:3 placeholders, history folders and paths named in .gitignore are skipped', () => {
  const dead = 'See tools/nope/nope.mjs and [x](nope.md).';
  const root = fixture({
    'agents/a.md': [
      'Placeholders: method/<name>.md, skills/{x}/SKILL.md, skills/*/SKILL.md, tools/$HOME/x, hooks/..., lessons/NNN-title.md.',
      '[p](docs/{x}.md) [q](<url>) [r](skills/*/x.md)',
    ].join('\n'),
    'CHANGELOG.md': dead,
    'changelog/c.md': dead,
    'evidence/e.md': dead,
    'lessons/l.md': dead,
    'node_modules/p/README.md': dead,
    'agents/control.md': 'A dead link that is reported: tools/control-miss.mjs.',
    // A path named verbatim in .gitignore never exists in a clean copy, so it is not a dead link; other paths still are.
    '.gitignore': '# comment\r\nchecks/local.txt\r\n/checks/rooted.txt\r\n!checks/negated.txt\r\n',
    'agents/gitignored.md': 'Local checks/local.txt and checks/rooted.txt, but checks/other.txt and checks/negated.txt and [x](../checks/local.txt).',
  });
  assert.deepEqual(linkWarns(lint(root)), [
    'WARN agents/control.md | link | tools/control-miss.mjs',
    'WARN agents/gitignored.md | link | checks/other.txt',
    'WARN agents/gitignored.md | link | checks/negated.txt',
  ]);
});

test('link:4 a relative markdown link resolves from the file folder only; a rooted path in prose still resolves from the root', () => {
  const link = '[guide](tools/guide.md)';
  const here = lint(fixture({ 'hooks/README.md': link, 'hooks/tools/guide.md': 'x' }));
  assert.deepEqual(linkWarns(here), [], here.out);
  const rootOnly = lint(fixture({ 'hooks/README.md': link, 'tools/guide.md': 'x' }));
  assert.deepEqual(linkWarns(rootOnly), ['WARN hooks/README.md | link | tools/guide.md']);
  const prose = 'See tools/guide.md here.';
  assert.deepEqual(linkWarns(lint(fixture({ 'hooks/README.md': prose, 'tools/guide.md': 'x' }))), []);
  assert.deepEqual(linkWarns(lint(fixture({ 'hooks/README.md': prose, 'hooks/tools/guide.md': 'x' }))), ['WARN hooks/README.md | link | tools/guide.md']);
  // The same text as prose and as a link names two different files: the root one exists, the folder one does not.
  const both = lint(fixture({ 'hooks/README.md': `${prose} ${link}`, 'tools/guide.md': 'x' }));
  assert.deepEqual(linkWarns(both), ['WARN hooks/README.md | link | tools/guide.md']);
});

test('link:5 a .gitignore negation re-includes the path, so a dead link to it still warns; the last matching line wins', () => {
  const doc = { 'agents/a.md': 'See checks/missing.txt.' };
  assert.deepEqual(linkWarns(lint(fixture({ ...doc, '.gitignore': 'checks/missing.txt\n' }))), []);
  assert.deepEqual(linkWarns(lint(fixture({ ...doc, '.gitignore': 'checks/missing.txt\n!checks/missing.txt\n' }))), ['WARN agents/a.md | link | checks/missing.txt']);
  assert.deepEqual(linkWarns(lint(fixture({ ...doc, '.gitignore': '!checks/missing.txt\nchecks/missing.txt\n' }))), []);
});

// ---- T5 routing audit ----

const skillFile = (name, description) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
const skillsOf = (descriptions) => Object.fromEntries(Object.entries(descriptions).map(([name, d]) => [`skills/${name}/SKILL.md`, skillFile(name, d)]));
const withThreshold = (collisionThreshold) => ({ ...DEFAULT_LINT, collisionThreshold });
const kind = (r, name) => r.lines.filter((l) => l.includes(` | ${name} | `));
const CASES = 'checks/routing-cases.json';
const routeCase = (prompt, skill, expect) => ({ prompt, skill, expect });

test('routing:1 plain, quoted and folded descriptions extract to the same text', () => {
  const root = fixture({
    ...skillsOf({ a: 'alpha bravo charlie delta', b: '"alpha bravo charlie delta"', c: "'alpha bravo charlie delta'", e: '"alpha \\"bravo\\" charlie delta"' }),
    'skills/d/SKILL.md': '---\nname: d\ndescription: >\n  alpha bravo\n  charlie delta\n---\nbody\n',
    'skills/f/SKILL.md': '---\nname: f\ndescription: |-\n  alpha bravo\n  charlie delta\nlicense: MIT\n---\nbody\n',
    'skills/g/SKILL.md': '---\nname: g\ndescription: >2\n  alpha bravo\n  charlie delta\n---\nbody\n',
    'skills/h/SKILL.md': '---\nname: h\ndescription: >-2\n  alpha bravo\n  charlie delta\n---\nbody\n',
  });
  const r = lint(root);
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const expected = [];
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) expected.push(`WARN skills/${names[i]} + skills/${names[j]} | collision | jaccard 1.00`);
  assert.deepEqual(kind(r, 'collision'), expected);
});

test('routing:2 collisions: identical warn, disjoint stay silent, the threshold is inclusive, stop words do not count', () => {
  const identical = lint(fixture(skillsOf({ p: 'alpha bravo charlie', q: 'alpha bravo charlie' })));
  assert.deepEqual(kind(identical, 'collision'), ['WARN skills/p + skills/q | collision | jaccard 1.00']);
  assert.deepEqual(kind(lint(fixture(skillsOf({ r: 'delta echo foxtrot', s: 'golf hotel india' }))), 'collision'), []);
  const three = skillsOf({ t: 'alpha bravo charlie delta foxtrot', u: 'alpha bravo charlie golf' });
  assert.deepEqual(kind(lint(fixture(three, withThreshold(0.5))), 'collision'), ['WARN skills/t + skills/u | collision | jaccard 0.50']);
  assert.deepEqual(kind(lint(fixture(three, withThreshold(0.51))), 'collision'), []);
  const stop = skillsOf({ v: 'alpha when skill code abc 1234', w: 'alpha tool user data abc 5678' });
  assert.deepEqual(kind(lint(fixture(stop)), 'collision'), ['WARN skills/v + skills/w | collision | jaccard 1.00']);
});

const ROUTED = skillsOf({ 'alpha-skill': 'zebra quartz mango', 'beta-skill': 'violin walnut mango' });

test('routing:3 trigger cases: routed passes; another skill, none and a tie warn', () => {
  const long = `violin walnut ${'q'.repeat(100)}`;
  const cases = [
    routeCase('need the zebra and quartz', 'alpha-skill', 'trigger'),
    routeCase(long, 'alpha-skill', 'trigger'),
    routeCase('nothing matches here at all', 'alpha-skill', 'trigger'),
    routeCase('mango', 'alpha-skill', 'trigger'),
    routeCase('the alpha one', 'alpha-skill', 'trigger'),
  ];
  const r = lint(fixture({ ...ROUTED, [CASES]: JSON.stringify(cases) }));
  assert.equal(r.code, 0);
  assert.deepEqual(kind(r, 'routing'), [
    `WARN ${CASES} | routing | "${long.slice(0, 60)}" expected alpha-skill, got beta-skill`,
    `WARN ${CASES} | routing | "nothing matches here at all" expected alpha-skill, got none`,
    `WARN ${CASES} | routing | "mango" expected alpha-skill, got tie`,
  ]);
});

test('routing:4 no-trigger cases routed to their own skill warn, and so does a case naming a skill without SKILL.md', () => {
  const cases = [
    routeCase('violin please', 'alpha-skill', 'no-trigger'),
    routeCase('the zebra again', 'alpha-skill', 'no-trigger'),
    routeCase('mango only', 'alpha-skill', 'no-trigger'),
    routeCase('nothing here', 'alpha-skill', 'no-trigger'),
    routeCase('anything', 'ghost-skill', 'trigger'),
    routeCase('anything', 'mod-only', 'no-trigger'),
    { prompt: 'x', skill: 'alpha-skill', expect: 'sometimes' },
  ];
  const r = lint(fixture({ ...ROUTED, 'skills/mod-only/index.mjs': 'x', [CASES]: JSON.stringify(cases) }));
  assert.deepEqual(kind(r, 'routing'), [
    `WARN ${CASES} | routing | "the zebra again" expected not alpha-skill, got alpha-skill`,
    `WARN ${CASES} | routing | "anything" names a skill without SKILL.md: ghost-skill`,
    `WARN ${CASES} | routing | "anything" names a skill without SKILL.md: mod-only`,
    `WARN ${CASES} | routing | case 7 is invalid`,
  ]);
});

test('routing:5 coverage: every SKILL.md skill needs a trigger and a no-trigger case; a mod folder is not counted', () => {
  const cases = [
    routeCase('the zebra', 'alpha-skill', 'trigger'),
    routeCase('violin', 'beta-skill', 'trigger'),
    routeCase('the zebra', 'beta-skill', 'no-trigger'),
    routeCase('the violin', 'gamma-skill', 'no-trigger'),
  ];
  const root = fixture({ ...ROUTED, ...skillsOf({ 'gamma-skill': 'ocelot pepper basil', 'delta-skill': 'nectar orchid' }), 'skills/mod-only/hook.mjs': 'x', [CASES]: JSON.stringify(cases) });
  assert.deepEqual(kind(lint(root), 'routing-coverage'), [
    'WARN skills/alpha-skill | routing-coverage | missing no-trigger',
    'WARN skills/delta-skill | routing-coverage | missing trigger, no-trigger',
    'WARN skills/gamma-skill | routing-coverage | missing trigger',
  ]);
  const missing = lint(fixture({ ...ROUTED }));
  assert.deepEqual(kind(missing, 'config'), [`WARN ${CASES} | config | missing`]);
  assert.deepEqual(kind(lint(fixture({ 'CORE.md': 'x' })), 'config'), [], 'no skills and no cases file is silent');
});

test('routing:6 the shipped cases cover every SKILL.md skill of this repo', () => {
  const folders = fs.readdirSync(path.join(REPO, 'skills'), { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(REPO, 'skills', e.name, 'SKILL.md')));
  assert.ok(folders.length > 0);
  const cases = JSON.parse(fs.readFileSync(path.join(REPO, CASES), 'utf8'));
  assert.ok(Array.isArray(cases));
  for (const c of cases) {
    assert.ok(typeof c.prompt === 'string' && c.prompt.trim() && ['trigger', 'no-trigger'].includes(c.expect), JSON.stringify(c));
  }
  for (const { name } of folders) {
    const mine = cases.filter((c) => c.skill === name);
    assert.ok(mine.some((c) => c.expect === 'trigger'), `${name} has no trigger case`);
    assert.ok(mine.some((c) => c.expect === 'no-trigger'), `${name} has no no-trigger case`);
    const description = (fs.readFileSync(path.join(REPO, 'skills', name, 'SKILL.md'), 'utf8').match(/^description:\s*(.*)$/m)?.[1] ?? '').replace(/^"|"$/g, '');
    for (const c of mine) assert.ok(!(description.length > 10 && (description.includes(c.prompt) || c.prompt.includes(description))), `${name}: a case copies the description`);
  }
  const known = new Set(folders.map((f) => f.name));
  assert.deepEqual(cases.filter((c) => !known.has(c.skill)).map((c) => c.skill), [], 'every case names a skill with a SKILL.md');
  assert.deepEqual(kind(lint(REPO), 'routing-coverage'), []);
});

test('routing:7 skills named none and tie are not confused with the no-winner results', () => {
  const skills = skillsOf({ none: 'zebra quartz mango', tie: 'violin walnut mango' });
  const cases = [
    routeCase('zzzz qqqq', 'none', 'trigger'),
    routeCase('mango', 'tie', 'trigger'),
    routeCase('zzzz qqqq', 'none', 'no-trigger'),
    routeCase('mango', 'tie', 'no-trigger'),
    routeCase('the zebra', 'none', 'trigger'),
  ];
  const r = lint(fixture({ ...skills, [CASES]: JSON.stringify(cases) }));
  assert.deepEqual(kind(r, 'routing'), [
    `WARN ${CASES} | routing | "zzzz qqqq" expected none, got none`,
    `WARN ${CASES} | routing | "mango" expected tie, got tie`,
  ]);
});

// ---- a bug worded as a change request ----

// The description systematic-debugging had before it named such a bug, and the shipped case that needs the newer one.
const OLD_DEBUGGING = 'Use when facing any bug, test failure or unexpected behavior, before proposing a fix';
const BUG_AS_CHANGE = 'Change the invoice total so it includes the tax, the amount it shows today is wrong';
// Requests where nothing is wrong today: a plain change, and two that carry the word "request".
const NOTHING_WRONG = ['Change the invoice footer so it also shows the payment due date', 'Change the request timeout to thirty seconds', 'Add a test for the new request header'];

test('change request: every shipped case routes as it expects with the shipped descriptions', () => {
  const r = lint(REPO);
  assert.equal(r.code, 0);
  assert.match(r.last ?? '', /^PROMPTS (OK|WARN)/, 'the lint ran to its end');
  assert.deepEqual([...kind(r, 'config'), ...kind(r, 'routing')], []);
  const cases = JSON.parse(fs.readFileSync(path.join(REPO, CASES), 'utf8'));
  for (const [prompt, expect] of [[BUG_AS_CHANGE, 'trigger'], ...NOTHING_WRONG.map((p) => [p, 'no-trigger'])]) {
    assert.ok(cases.some((c) => c.prompt === prompt && c.skill === 'systematic-debugging' && c.expect === expect), `missing ${expect} case: ${prompt}`);
  }
});

test('change request: with the older description the bug worded as a change fails by name, and no other case does', () => {
  const files = { [CASES]: fs.readFileSync(path.join(REPO, CASES), 'utf8') };
  for (const e of fs.readdirSync(path.join(REPO, 'skills'), { withFileTypes: true })) {
    const rel = `skills/${e.name}/SKILL.md`;
    if (e.isDirectory() && fs.existsSync(path.join(REPO, rel))) files[rel] = fs.readFileSync(path.join(REPO, rel), 'utf8');
  }
  const debugging = 'skills/systematic-debugging/SKILL.md';
  const shipped = files[debugging];
  files[debugging] = shipped.replace(/^description:.*$/m, `description: ${OLD_DEBUGGING}`);
  assert.notEqual(files[debugging], shipped, 'the shipped description is not the older one');
  const fails = kind(lint(fixture(files)), 'routing');
  assert.equal(fails.length, 1, fails.join('\n'));
  assert.ok(fails[0].startsWith(`WARN ${CASES} | routing | "${BUG_AS_CHANGE.slice(0, 60)}" expected systematic-debugging, got `), fails[0]);
});

// ---- T6 section order ----

const sectioned = (...headings) => `---\nname: s\ndescription: x\n---\n\n${headings.map((h) => `## ${h}\n\ntext\n`).join('\n')}`;

test('section:1 canonical headings out of order warn; extras, no canonical headings and fenced headings pass', () => {
  const root = fixture({
    'skills/bad/SKILL.md': sectioned('Hard Rules', 'Activation Contract'),
    'skills/bad2/SKILL.md': sectioned('Execution Steps', 'Notes', 'Decision Gates', 'Output Contract', 'Hard Rules'),
    'skills/ok/SKILL.md': sectioned('Activation Contract', 'Roles', 'Hard Rules', 'Extra', 'Output Contract', 'References'),
    'skills/none/SKILL.md': sectioned('When to Use', 'Steps'),
    'skills/fence/SKILL.md': `${sectioned('Hard Rules')}\n\`\`\`md\n## Activation Contract\n\`\`\`\n`,
  });
  const r = lint(root);
  assert.equal(r.code, 0);
  assert.deepEqual(kind(r, 'section-order'), [
    'WARN skills/bad/SKILL.md | section-order | Hard Rules > Activation Contract',
    'WARN skills/bad2/SKILL.md | section-order | Execution Steps > Decision Gates > Output Contract > Hard Rules',
  ]);
  const custom = fixture({ 'skills/c/SKILL.md': sectioned('A', 'B') }, { ...DEFAULT_LINT, sectionOrder: ['B', 'A'] });
  assert.deepEqual(kind(lint(custom), 'section-order'), ['WARN skills/c/SKILL.md | section-order | A > B']);
});

test('section:3 a fence closes only on a run of its own character that is at least as long', () => {
  const nested = (outer) => `${outer}\n\`\`\`\n## Output Contract\n\`\`\`\n${outer.replace(/[^~\`]+$/, '')}`;
  const root = fixture({
    'skills/tilde/SKILL.md': `${sectioned('Activation Contract')}\n${nested('~~~~')}\n## Hard Rules\n`,
    'skills/ticks/SKILL.md': `${sectioned('Activation Contract')}\n${nested('\`\`\`\`markdown')}\n## Hard Rules\n`,
    'skills/mixed/SKILL.md': `${sectioned('Activation Contract')}\n\`\`\`\n~~~\n## Output Contract\n\`\`\`\n\n## Hard Rules\n`,
    'skills/after/SKILL.md': `${sectioned('Hard Rules')}\n${nested('~~~~')}\n## Activation Contract\n`,
  });
  assert.deepEqual(kind(lint(root), 'section-order'), ['WARN skills/after/SKILL.md | section-order | Hard Rules > Activation Contract']);
});

test('section:2 the section order in the JSON equals the order written in skills/writing-for-agents/SKILL-MECHANICS.md', () => {
  const mechanics = fs.readFileSync(path.join(REPO, 'skills/writing-for-agents/SKILL-MECHANICS.md'), 'utf8');
  const written = mechanics.match(/Write sections in this order: (.+?)\.?\s*$/m)?.[1].split(', ');
  assert.ok(written?.length > 1, 'the order line exists in writing-for-agents');
  const json = JSON.parse(fs.readFileSync(path.join(REPO, 'checks/prompt-lint.json'), 'utf8'));
  assert.deepEqual(json.sectionOrder, written);
  assert.deepEqual(kind(lint(REPO), 'section-order'), [], 'the shipped skills keep the order');
});
