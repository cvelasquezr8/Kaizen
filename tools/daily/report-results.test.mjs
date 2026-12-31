// The schedule results of the weekly report, the general report and the surprise audit. The real commands run in child
// processes with a scratch home and a scratch items root, so nothing of the real machine is read or written.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readResult, schedule, stateDir } from '../../checks/schedule.mjs';
import { renderWeek } from '../metrics/week.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const METRICS = path.join(REPO, 'tools', 'metrics', 'metrics.mjs');
const AUDIT = path.join(REPO, 'tools', 'surprise-audit', 'surprise-audit.mjs');
const FACTORY = path.join(REPO, 'tools', 'factory-report', 'factory-report.mjs');
const RESULTS = pathToFileURL(path.join(HERE, 'report-results.mjs')).href;
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-report-results-')));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10 }));

const DAY = 86400000;
const NOT_MADE = 'the weekly report failed, so this one was not made';
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const board = (rows) => ['# Board', '', '| Task | State | Validator | Detail | Updated |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');

let worlds = 0;
// Two items, one folder with no board, one that is no item, and a resolved one.
function world() {
  const dir = path.join(ROOT, `w${++worlds}`);
  const w = { dir, home: path.join(dir, 'home'), tmp: path.join(dir, 'tmp'), root: path.join(dir, 'items'), out: path.join(dir, 'out'), kaizen: path.join(dir, 'kaizen') };
  for (const folder of [w.home, w.tmp, w.root, w.kaizen]) fs.mkdirSync(folder, { recursive: true });
  for (const item of ['101 - Beta', '100 - Alpha', 'notes', path.join('items-resolved', '103 - Old')]) {
    put(path.join(w.root, item, 'STATUS.md'), board(['| T1 Build | done | `node t.mjs` | d | 2026-01-05 |']));
  }
  put(path.join(w.root, '102 - Bare', 'TODO.md'), '# TODO\n');
  return w;
}

function environment(w, extra = {}) {
  const base = { ...process.env };
  for (const key of Object.keys(base)) if (/^(ENGRAM_|KAIZEN_|CODEX_|CLAUDE_)/i.test(key)) delete base[key];
  return {
    ...base, HOME: w.home, USERPROFILE: w.home, TEMP: w.tmp, TMP: w.tmp, TMPDIR: w.tmp,
    ENGRAM_DATA_DIR: path.join(w.dir, 'engram'), KAIZEN_ENGRAM_BACKUP_DIR: path.join(w.dir, 'backups'), KAIZEN_ENGRAM_BIN: path.join(w.dir, 'no-engram'),
    KAIZEN_GUARD_HOME: path.join(w.dir, 'guard'), KAIZEN_ROOT: w.kaizen, ...extra,
  };
}
const node = (w, args, { env, nodeArgs = [] } = {}) => spawnSync(process.execPath, [...nodeArgs, ...args], { cwd: w.dir, env: environment(w, env), encoding: 'utf8', timeout: 120000 });
const week = (w, extra = [], options) => node(w, [METRICS, 'week', '--out', w.out, '--root', w.root, ...extra], options);
const audit = (w, extra = [], options) => node(w, [AUDIT, 'sample', '--items-root', w.root, '--since', 'auto', '--seed', '5', ...extra], options);
// Calls a function of the module in a child process: only for what the real command cannot be made to do.
const call = (w, code, options) => node(w, ['--input-type=module', '-e', `import { audit, weekly } from ${JSON.stringify(RESULTS)};\n${code}`], options);
// Makes one fs call fail when the module under test is the one that asks, for the paths that end with `ends`.
const breakFs = (name, ends) => ['--import', `data:text/javascript,${encodeURIComponent(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = fs.${name};
fs.${name} = (p, ...rest) => {
  const asked = new Error().stack.split('\\n').slice(2, 4).join();
  if (asked.includes('report-results.mjs') && String(p).endsWith(${JSON.stringify(ends)})) throw Object.assign(new Error('injected'), { code: 'EPERM' });
  return real(p, ...rest);
};
syncBuiltinESMExports();`)}`];

const result = (w, id) => readResult(w.home, id);
const said = (w, id) => {
  const r = result(w, id);
  return r && [r.status, r.summary, r.named, r.artifact];
};
const failed = (summary) => ['failed', summary, [], null];
const nothingLeft = (w) => assert.ok(!fs.existsSync(stateDir(w.home)), 'nothing is written in the state folder');
const statusOf = (w, id, now) => schedule({ home: w.home, now }).items.find((i) => i.id === id).status;
const outFiles = (w, start) => (fs.existsSync(w.out) ? fs.readdirSync(w.out).filter((f) => f.startsWith(start) && f.endsWith('.md')) : []);
const weeklyData = (w) => JSON.parse(fs.readFileSync(path.join(w.out, outFiles(w, 'WEEKLY-REPORT-')[0].replace(/md$/, 'json')), 'utf8'));
const header = (file) => /^as-of: (\S+) \| split: (\S+) \| items: (.+?)\r?$/m.exec(fs.readFileSync(file, 'utf8')).slice(1);
const dated = (date) => ({ weekly: `WEEKLY-REPORT-${date}.md`, general: `GENERAL-REPORT-${date}.md` });

// ---- the weekly report and the general report ----

test('the weekly run leaves both results, and the general report is beside the weekly one with the same date', () => {
  const w = world();
  const r = node(w, [METRICS, 'week', '--out', 'out', '--root', 'items']);
  assert.equal(r.status, 0, r.stderr);
  const [weekly] = outFiles(w, 'WEEKLY-REPORT-');
  const date = weekly.slice('WEEKLY-REPORT-'.length, -'.md'.length);
  const names = dated(date);
  assert.deepEqual(said(w, 'F13'), ['ok', `wrote ${names.weekly}`, [], path.join(w.out, names.weekly)]);
  assert.deepEqual(said(w, 'F14'), ['ok', `wrote ${names.general}`, [], path.join(w.out, names.general)]);
  for (const id of ['F13', 'F14']) assert.equal(statusOf(w, id), 'OK', id);
  const { from, to } = weeklyData(w);
  assert.deepEqual(header(path.join(w.out, names.general)), [to, from, '["100 - Alpha","101 - Beta"]']);
  const check = node(w, [FACTORY, '--verify', path.join(w.out, names.general), '--root', w.root]);
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /^VERIFY OK /);
});

test('the general report gets the items root of the environment and the config of the weekly run', () => {
  const w = world();
  const config = JSON.parse(fs.readFileSync(path.join(REPO, 'tools', 'metrics', 'config.json'), 'utf8'));
  config.score.start = 77;
  config.weekly = { ...config.weekly, utcOffset: '+09:00', weekStartDay: 3, weekStartHour: 2 };
  const file = put(path.join(w.dir, 'config.json'), JSON.stringify(config));
  const r = node(w, [METRICS, 'week', '--out', w.out, '--config', file], { env: { KAIZEN_ITEMS_ROOT: w.root } });
  assert.equal(r.status, 0, r.stderr);
  const general = result(w, 'F14').artifact;
  const { from, to } = weeklyData(w);
  assert.deepEqual(header(general).slice(0, 2), [to, from]);
  assert.equal(JSON.parse(fs.readFileSync(`${general}.snapshot.json`, 'utf8')).config.score.start, 77);
});

test('one moment gives both reports, and a result of a Monday 15:14 is late after Tuesday 15:14 of the next week', () => {
  const w = world();
  const now = '2026-12-07T15:14:00-05:00';
  const r = call(w, `process.exitCode = await weekly(['--out', ${JSON.stringify(w.out)}, '--root', ${JSON.stringify(w.root)}], { now: new Date('${now}') });`);
  assert.equal(r.status, 0, r.stderr);
  const names = dated('2026-12-07');
  assert.deepEqual([outFiles(w, 'WEEKLY-REPORT-'), outFiles(w, 'GENERAL-REPORT-')], [[names.weekly], [names.general]]);
  assert.deepEqual(header(path.join(w.out, names.general)).slice(0, 2), ['2026-12-07T20:00:00.000Z', '2026-11-30T20:00:00.000Z']);
  const at = Date.parse(now);
  assert.equal(result(w, 'F13').at, new Date(at).toISOString());
  assert.equal(statusOf(w, 'F13', at + 8 * DAY), 'OK');
  assert.equal(statusOf(w, 'F13', at + 8 * DAY + 60000), 'LATE');
});

for (const [what, args, message] of [
  ['a missing items root', (w) => ['--out', w.out, '--root', path.join(w.dir, 'gone')], /items root not found/],
  ['a config that cannot be read', (w) => ['--out', w.out, '--root', w.root, '--config', path.join(w.dir, 'gone.json')], /ENOENT/],
  ['an unknown option', (w) => ['--out', w.out, '--root', w.root, '--bogus', 'x'], /^usage: /],
  ['no out folder', (w) => ['--root', w.root], /^usage: /],
]) {
  test(`a weekly run with ${what} is failed for both reports and ends as before`, () => {
    const w = world();
    const r = node(w, [METRICS, 'week', ...args(w)]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, message);
    assert.equal(r.stdout, '');
    assert.deepEqual(said(w, 'F13'), failed('the weekly report ended with exit 1'));
    assert.deepEqual(said(w, 'F14'), failed(NOT_MADE));
    assert.deepEqual(outFiles(w, 'GENERAL-REPORT-'), []);
  });
}

test('a weekly run that throws is failed for both reports and still throws', () => {
  const w = world();
  const r = call(w, `try { await weekly(['--out', 'out'], { run: async () => { throw new Error('boom text'); } }); } catch (e) { console.log(e.message); }`);
  assert.equal(r.stdout, 'boom text\n', r.stderr);
  assert.deepEqual(said(w, 'F13'), failed('the weekly report ended with exit 1'));
  assert.deepEqual(said(w, 'F14'), failed(NOT_MADE));
});

test('a general report that cannot be written leaves the weekly one ok and the exit 0', () => {
  const w = world();
  // A folder where the file goes, under every date a week that ends now can have, so the hour of the run does not matter.
  for (let back = -1; back <= 8; back++) fs.mkdirSync(path.join(w.out, `GENERAL-REPORT-${new Date(Date.now() - back * DAY).toISOString().slice(0, 10)}.md`), { recursive: true });
  const r = week(w);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /factory-report: write failed/);
  assert.equal(result(w, 'F13').status, 'ok');
  assert.deepEqual(said(w, 'F14'), failed('the general report ended with exit 1'));
});

test('with no item folder the general report is failed and the weekly one is ok', () => {
  const w = world();
  for (const item of ['100 - Alpha', '101 - Beta']) fs.rmSync(path.join(w.root, item), { recursive: true });
  const r = week(w);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^general report: no item folder in /);
  assert.equal(result(w, 'F13').status, 'ok');
  assert.deepEqual(said(w, 'F14'), failed('no item folder was found'));
});

for (const [what, name, ends] of [
  ['the items root cannot be listed', 'readdirSync', 'items'],
  ['a board cannot be looked at', 'statSync', 'STATUS.md'],
]) {
  test(`when ${what} the general report is failed and the exit stays 0`, () => {
    const w = world();
    const r = week(w, [], { nodeArgs: breakFs(name, ends) });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^general report: injected$/m);
    assert.equal(result(w, 'F13').status, 'ok');
    assert.deepEqual(said(w, 'F14'), failed('the general report could not be made'));
  });
}

// Changes the config while the run works: right after it wrote the weekly file.
const changeOnWrite = (config, changed) => ['--import', `data:text/javascript,${encodeURIComponent(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = fs.writeFileSync;
fs.writeFileSync = (p, ...rest) => {
  const done = real(p, ...rest);
  if (String(p).includes('WEEKLY-REPORT-') && String(p).endsWith('.md')) real(${JSON.stringify(config)}, ${JSON.stringify(changed)});
  return done;
};
syncBuiltinESMExports();`)}`];

test('a config whose week start changes during the run leaves the path and the window of the weekly report that was written', () => {
  const w = world();
  const text = fs.readFileSync(path.join(REPO, 'tools', 'metrics', 'config.json'), 'utf8');
  const changed = JSON.parse(text);
  changed.weekly = { ...changed.weekly, weekStartDay: (changed.weekly.weekStartDay + 2) % 7 };
  const file = put(path.join(w.dir, 'config.json'), text);
  const r = week(w, ['--config', file], { nodeArgs: changeOnWrite(file, JSON.stringify(changed)) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).weekly.weekStartDay, changed.weekly.weekStartDay, 'the config changed during the run');
  const [weekly] = outFiles(w, 'WEEKLY-REPORT-');
  assert.deepEqual(said(w, 'F13'), ['ok', `wrote ${weekly}`, [], path.join(w.out, weekly)]);
  const { from, to } = weeklyData(w);
  const general = path.join(w.out, weekly.replace('WEEKLY', 'GENERAL'));
  assert.equal(result(w, 'F14').artifact, general);
  assert.deepEqual(header(general).slice(0, 2), [to, from]);
});

test('a weekly run with a window of its own writes no result and no general report', () => {
  const w = world();
  const iso = (ms) => new Date(ms).toISOString();
  const now = Date.now();
  for (const extra of [['--from', iso(now - 30 * DAY)], ['--to', iso(now)], ['--from', iso(now - 7 * DAY), '--to', iso(now), '--split', iso(now - DAY)]]) {
    const r = week(w, extra);
    assert.equal(r.status, 0, r.stderr);
    nothingLeft(w);
  }
  const usage = week(w, ['--split', 'nonsense']);
  assert.equal(usage.status, 1, usage.stderr);
  nothingLeft(w);
  assert.deepEqual(outFiles(w, 'GENERAL-REPORT-'), []);
});

// ---- a week that already has its reports ----

const FIRST = '2026-12-07T15:00:00-05:00';
const LATER = '2026-12-09T09:00:00-05:00';
const WEEK = dated('2026-12-07');
const DATA = 'WEEKLY-REPORT-2026-12-07.json';
const SNAPSHOT = `${WEEK.general}.snapshot.json`;
// A world with the projects folder of the default Claude home: without it the weekly report lists a missing source.
function fullWorld() {
  const w = world();
  fs.mkdirSync(path.join(w.home, '.claude', 'projects'), { recursive: true });
  return w;
}
const weeklyAt = (w, now, args, options) => call(w, `process.exitCode = await weekly(${JSON.stringify(args)}, { now: new Date(${JSON.stringify(now)}) });`, options);
const runAt = (w, now, extra = [], options) => weeklyAt(w, now, ['--out', w.out, '--root', w.root, ...extra], options);
const inOut = (w, name) => path.join(w.out, name);
const lines = (w, verb, ...names) => names.map((n) => `${verb} ${inOut(w, n)}\n`).join('');
const bothWritten = (w) => lines(w, 'wrote', WEEK.weekly, DATA, WEEK.general);
const onlyGeneral = (w) => lines(w, 'exists', WEEK.weekly) + lines(w, 'wrote', WEEK.general);
const stored = (w, id) => fs.readFileSync(path.join(stateDir(w.home), `${id}.json`), 'utf8');
const change = (w, name, edit) => {
  const data = JSON.parse(fs.readFileSync(inOut(w, name), 'utf8'));
  edit(data);
  fs.writeFileSync(inOut(w, name), JSON.stringify(data));
};
// The data and the .md that goes with it, so that only the data tells that the report is not the one of the week.
const changeBoth = (w, edit) => {
  change(w, DATA, edit);
  fs.writeFileSync(inOut(w, WEEK.weekly), renderWeek(weeklyData(w)));
};
// Every file of the out folder with its bytes and its time, set back first so a new write cannot keep it.
function untouched(w) {
  const old = new Date('2026-01-01T00:00:00Z');
  for (const name of fs.readdirSync(w.out)) fs.utimesSync(inOut(w, name), old, old);
  const look = () => fs.readdirSync(w.out).sort().map((name) => [name, fs.statSync(inOut(w, name)).mtimeMs, fs.readFileSync(inOut(w, name), 'base64')]);
  const before = look();
  return () => assert.deepEqual(look(), before);
}
// The command itself, twice: the second run has to find the reports of the first one.
function twice() {
  const w = fullWorld();
  const first = week(w);
  assert.equal(first.status, 0, first.stderr);
  const names = dated(outFiles(w, 'WEEKLY-REPORT-')[0].slice('WEEKLY-REPORT-'.length, -'.md'.length));
  const results = [stored(w, 'F13'), stored(w, 'F14')];
  const same = untouched(w);
  const second = week(w);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stderr, '');
  same();
  return { w, names, results, said: second.stdout };
}

test('F13 quiet: a second scheduled weekly run leaves the report of the week untouched and says it exists', () => {
  const { w, names, results, said: out } = twice();
  assert.ok(out.startsWith(lines(w, 'exists', names.weekly)), out);
  assert.equal(stored(w, 'F13'), results[0]);
  assert.equal(result(w, 'F13').at, weeklyData(w).generatedAt);
});

test('F14 quiet: a second scheduled weekly run leaves the general report of the week untouched and says it exists', () => {
  const { w, names, results, said: out } = twice();
  assert.equal(out, lines(w, 'exists', names.weekly, names.general));
  assert.equal(stored(w, 'F14'), results[1]);
});

test('a quiet run on a later day dates both results to the report, so a late week stays late', () => {
  const w = fullWorld();
  assert.equal(runAt(w, FIRST).status, 0);
  fs.rmSync(path.join(stateDir(w.home), 'F13.json'));
  const same = untouched(w);
  const r = runAt(w, LATER);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, lines(w, 'exists', WEEK.weekly, WEEK.general));
  same();
  const at = Date.parse(FIRST);
  assert.deepEqual(said(w, 'F13'), ['ok', `wrote ${WEEK.weekly}`, [], inOut(w, WEEK.weekly)]);
  assert.deepEqual(said(w, 'F14'), ['ok', `wrote ${WEEK.general}`, [], inOut(w, WEEK.general)]);
  for (const id of ['F13', 'F14']) assert.equal(result(w, id).at, new Date(at).toISOString(), id);
  assert.equal(statusOf(w, 'F13', at + 8 * DAY), 'OK');
  assert.equal(statusOf(w, 'F13', at + 8 * DAY + 60000), 'LATE');
});

test('a quiet run reads the week from the config of --config', () => {
  const w = fullWorld();
  const config = JSON.parse(fs.readFileSync(path.join(REPO, 'tools', 'metrics', 'config.json'), 'utf8'));
  // A week that starts on Wednesday: both moments are in the week that follows the one that ended on 2026-12-02.
  config.weekly = { ...config.weekly, weekStartDay: 3 };
  const extra = ['--config', put(path.join(w.dir, 'config.json'), JSON.stringify(config))];
  assert.equal(runAt(w, FIRST, extra).status, 0);
  const r = runAt(w, LATER, extra);
  const names = dated('2026-12-02');
  assert.equal(r.stdout, lines(w, 'exists', names.weekly, names.general), r.stderr);
});

test('a quiet run keeps the ok of a general report that was made later than the weekly one', () => {
  const w = fullWorld();
  assert.equal(runAt(w, FIRST).status, 0);
  fs.rmSync(inOut(w, WEEK.general));
  assert.equal(runAt(w, '2026-12-08T09:00:00-05:00').status, 0);
  const before = stored(w, 'F14');
  const r = runAt(w, LATER);
  assert.equal(r.stdout, lines(w, 'exists', WEEK.weekly, WEEK.general), r.stderr);
  assert.equal(stored(w, 'F14'), before);
});

test('a quiet run writes the general report again when its result is not an ok of that file', () => {
  const w = fullWorld();
  assert.equal(runAt(w, FIRST).status, 0);
  for (const earlier of [{ status: 'failed', artifact: null }, { status: 'failed', artifact: inOut(w, WEEK.general) }, { status: 'ok', artifact: inOut(w, 'other.md') }]) {
    put(path.join(stateDir(w.home), 'F14.json'), JSON.stringify({ ...result(w, 'F14'), at: new Date(FIRST).toISOString(), ...earlier }));
    const r = runAt(w, LATER);
    assert.equal(r.stdout, onlyGeneral(w), r.stderr);
    assert.deepEqual(said(w, 'F14'), ['ok', `wrote ${WEEK.general}`, [], inOut(w, WEEK.general)]);
    assert.equal(result(w, 'F14').at, new Date(LATER).toISOString());
  }
});

for (const [what, spoil, extra = () => []] of [
  ['was written before its week was over', (w) => change(w, DATA, (d) => { d.generatedAt = '2026-12-07T19:59:59.999Z'; })],
  ['is dated in the future', (w) => change(w, DATA, (d) => { d.generatedAt = '2026-12-10T00:00:00.000Z'; })],
  ['has no moment it was made', (w) => change(w, DATA, (d) => { delete d.generatedAt; })],
  ['starts another window', (w) => changeBoth(w, (d) => { d.from = '2026-11-29T20:00:00.000Z'; })],
  ['ends another window', (w) => changeBoth(w, (d) => { d.to = '2026-12-06T20:00:00.000Z'; })],
  ['is not JSON', (w) => fs.writeFileSync(inOut(w, DATA), '{')],
  ['has no sources', (w) => change(w, DATA, (d) => { delete d.sources; })],
  ['has no .md beside it', (w) => fs.rmSync(inOut(w, WEEK.weekly))],
  ['has an empty .md beside it', (w) => fs.writeFileSync(inOut(w, WEEK.weekly), '')],
  ['was made with another items root', (w) => fs.cpSync(w.root, `${w.root}-2`, { recursive: true }), (w) => ['--root', `${w.root}-2`]],
  ['was made without an option of this run', () => {}, (w) => ['--notes', put(path.join(w.dir, 'notes.txt'), 'n\n')]],
  ['has an .md with other text than its data gives', (w) => fs.appendFileSync(inOut(w, WEEK.weekly), 'more\n')],
  ['has the moment it was made in a list', (w) => change(w, DATA, (d) => { d.generatedAt = [d.generatedAt]; })],
  ['has its missing sources in no list', (w) => change(w, DATA, (d) => { d.sources.missing = { length: 0 }; })],
]) {
  test(`a weekly report of the week that ${what} does not keep the run quiet`, () => {
    const w = fullWorld();
    assert.equal(runAt(w, FIRST).status, 0);
    spoil(w);
    const r = runAt(w, LATER, extra(w));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, bothWritten(w));
    assert.equal(weeklyData(w).generatedAt, new Date(LATER).toISOString());
    for (const id of ['F13', 'F14']) assert.equal(result(w, id).at, new Date(LATER).toISOString(), id);
  });
}

test('a weekly report made with a source missing does not keep the run quiet', () => {
  const w = world();
  assert.equal(runAt(w, FIRST).status, 0);
  assert.deepEqual(weeklyData(w).sources.missing, [path.join(w.home, '.claude')]);
  const r = runAt(w, LATER);
  assert.equal(r.stdout, bothWritten(w), r.stderr);
  assert.equal(result(w, 'F13').at, new Date(LATER).toISOString());
});

test('a run with no items root ends as before, also when the week has its reports', () => {
  const w = fullWorld();
  const run = (env) => node(w, [METRICS, 'week', '--out', w.out], { env });
  assert.equal(run({ KAIZEN_ITEMS_ROOT: w.root }).status, 0);
  assert.match(run({ KAIZEN_ITEMS_ROOT: w.root }).stdout, /^exists /);
  const r = run({});
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /^usage: .+ \[--again\]$/m);
  assert.deepEqual(said(w, 'F13'), failed('the weekly report ended with exit 1'));
});

// The general report over the same file and items, as of and split at other moments, with a snapshot that agrees with it.
function byHand(w, asOf, split) {
  const r = node(w, [FACTORY, '--root', w.root, '--item', '100 - Alpha', '--item', '101 - Beta', '--as-of', asOf, '--split', split, '--out', inOut(w, WEEK.general)]);
  assert.equal(r.status, 0, r.stderr);
}

for (const [what, spoil] of [
  ['is not there', (w) => fs.rmSync(inOut(w, WEEK.general))],
  ['is empty', (w) => fs.writeFileSync(inOut(w, WEEK.general), '')],
  ['has no snapshot', (w) => fs.rmSync(inOut(w, SNAPSHOT))],
  ['has a snapshot that is not JSON', (w) => fs.writeFileSync(inOut(w, SNAPSHOT), '{')],
  ['is of another split', (w) => change(w, SNAPSHOT, (s) => { s.split = '2026-12-01T20:00:00.000Z'; })],
  ['is as of another moment', (w) => change(w, SNAPSHOT, (s) => { s.asOf = '2026-12-06T20:00:00.000Z'; })],
  ['is of other items', (w) => put(path.join(w.root, '104 - New', 'STATUS.md'), board([]))],
  ['was made by hand for another split', (w) => byHand(w, '2026-12-07T20:00:00.000Z', '2026-12-01T20:00:00.000Z')],
  ['was made by hand as of another moment', (w) => byHand(w, '2026-12-08T00:00:00.000Z', '2026-11-30T20:00:00.000Z')],
  ['says another moment than its snapshot', (w) => put(inOut(w, WEEK.general), fs.readFileSync(inOut(w, WEEK.general), 'utf8').replace(/^as-of: \S+/m, 'as-of: 2026-12-06T20:00:00.000Z'))],
  ['has a snapshot with no parts', (w) => change(w, SNAPSHOT, (s) => { s.parts = null; })],
]) {
  test(`when the general report of the week ${what}, only that one is made`, () => {
    const w = fullWorld();
    assert.equal(runAt(w, FIRST).status, 0);
    spoil(w);
    const weeklyFiles = () => [WEEK.weekly, DATA].map((n) => fs.readFileSync(inOut(w, n), 'utf8'));
    const before = weeklyFiles();
    const r = runAt(w, LATER);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, onlyGeneral(w));
    assert.deepEqual(weeklyFiles(), before);
    assert.equal(result(w, 'F13').at, new Date(FIRST).toISOString());
    assert.deepEqual(said(w, 'F14'), ['ok', `wrote ${WEEK.general}`, [], inOut(w, WEEK.general)]);
    assert.equal(result(w, 'F14').at, new Date(LATER).toISOString());
  });
}

test('--again writes both reports of a week that has them, wherever it stands, and is no part of the report', () => {
  const w = fullWorld();
  assert.equal(runAt(w, FIRST).status, 0);
  // It has to be out before the options are read in pairs: first, between two of them and last.
  for (const args of [['--again', '--out', w.out, '--root', w.root], ['--out', w.out, '--again', '--root', w.root], ['--out', w.out, '--root', w.root, '--again']]) {
    const r = weeklyAt(w, LATER, args);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, bothWritten(w), args.join(' '));
    assert.doesNotMatch(weeklyData(w).sources.command, /--again/);
    for (const id of ['F13', 'F14']) assert.equal(result(w, id).at, new Date(LATER).toISOString(), id);
  }
  assert.equal(runAt(w, LATER).stdout, lines(w, 'exists', WEEK.weekly, WEEK.general));
});

test('a run with a window of its own writes its report over the one of the week, with or without --again', () => {
  const w = fullWorld();
  assert.equal(runAt(w, FIRST).status, 0);
  const before = [stored(w, 'F13'), stored(w, 'F14')];
  for (const extra of [['--to', FIRST], ['--to', FIRST, '--again']]) {
    const r = runAt(w, LATER, extra);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, lines(w, 'wrote', WEEK.weekly, DATA));
    assert.deepEqual([stored(w, 'F13'), stored(w, 'F14')], before);
  }
});

const THIRD = '2026-12-09T10:00:00-05:00';
// Makes the write of a file that ends with `ends` fail, after the first half of its text when `half` is set.
const failWrite = (ends, half = false) => ['--import', `data:text/javascript,${encodeURIComponent(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = fs.writeFileSync;
fs.writeFileSync = (p, text, ...rest) => {
  if (!String(p).endsWith(${JSON.stringify(ends)})) return real(p, text, ...rest);
  if (${half}) real(p, text.slice(0, text.length / 2), ...rest);
  throw Object.assign(new Error('injected'), { code: 'EPERM' });
};
syncBuiltinESMExports();`)}`];
const failingGeneral = () => ({ nodeArgs: failWrite(`${WEEK.general}.tmp`) });

test('a run by hand that wrote the .md of another window and not its .json does not keep the next run quiet', () => {
  const w = fullWorld();
  assert.equal(runAt(w, FIRST).status, 0);
  const hand = runAt(w, LATER, ['--to', '2026-12-07T19:00:00Z'], { nodeArgs: failWrite(DATA) });
  assert.equal(hand.status, 1, hand.stderr);
  const r = runAt(w, LATER);
  assert.equal(r.stdout, bothWritten(w), r.stderr);
});

test('a run that stopped half way through the .md leaves F13 failed until a run writes the report', () => {
  const w = fullWorld();
  assert.equal(runAt(w, FIRST).status, 0);
  const stopped = runAt(w, LATER, ['--again'], { nodeArgs: failWrite(WEEK.weekly, true) });
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.equal(result(w, 'F13').status, 'failed');
  const r = runAt(w, THIRD);
  assert.equal(r.stdout, bothWritten(w), r.stderr);
  assert.equal(result(w, 'F13').at, new Date(THIRD).toISOString());
});

const runFailingGeneral = (w, extra) => {
  const r = runAt(w, LATER, extra, failingGeneral());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(result(w, 'F14').status, 'failed');
};
// Each leaves a weekly report written after the general one beside it, and returns the arguments of the runs that follow.
for (const [what, older] of [
  ['another config', (w) => {
    const config = JSON.parse(fs.readFileSync(path.join(REPO, 'tools', 'metrics', 'config.json'), 'utf8'));
    config.score.start = 77;
    const extra = ['--config', put(path.join(w.dir, 'config.json'), JSON.stringify(config))];
    runFailingGeneral(w, extra);
    return extra;
  }],
  ['another items root with folders of the same names', (w) => {
    fs.cpSync(w.root, `${w.root}-2`, { recursive: true });
    const extra = ['--root', `${w.root}-2`];
    runFailingGeneral(w, extra);
    return extra;
  }],
  ['the same arguments and --again', (w) => {
    runFailingGeneral(w, ['--again']);
    return [];
  }],
  ['a run that stopped after the weekly file', (w) => {
    const r = call(w, `const { main } = await import(${JSON.stringify(pathToFileURL(path.join(REPO, 'tools', 'metrics', 'week.mjs')).href)});
process.exitCode = await main(${JSON.stringify(['--out', w.out, '--root', w.root])}, { now: new Date('${LATER}') });`);
    assert.equal(r.status, 0, r.stderr);
    return [];
  }],
]) {
  test(`an older general report beside a weekly one of ${what} is written again, and never turns F14 ok by itself`, () => {
    const w = fullWorld();
    assert.equal(runAt(w, FIRST).status, 0);
    const extra = older(w);
    const still = runAt(w, THIRD, extra, failingGeneral());
    assert.equal(still.stdout, lines(w, 'exists', WEEK.weekly), still.stderr);
    assert.equal(result(w, 'F14').status, 'failed');
    const r = runAt(w, THIRD, extra);
    assert.equal(r.stdout, onlyGeneral(w), r.stderr);
    assert.deepEqual(said(w, 'F14'), ['ok', `wrote ${WEEK.general}`, [], inOut(w, WEEK.general)]);
    assert.equal(result(w, 'F14').at, new Date(THIRD).toISOString());
  });
}

test('with --claude-home the general report is written again in every run', () => {
  const w = world();
  const home = path.join(w.dir, 'other-home');
  fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
  const extra = ['--claude-home', home];
  assert.equal(runAt(w, FIRST, extra).status, 0);
  fs.mkdirSync(path.join(w.home, '.claude', 'projects'), { recursive: true });
  const r = runAt(w, LATER, extra);
  assert.equal(r.stdout, onlyGeneral(w), r.stderr);
});

test('a general result dated after the run does not keep the general report', () => {
  const w = fullWorld();
  assert.equal(runAt(w, FIRST).status, 0);
  fs.rmSync(inOut(w, WEEK.general));
  assert.equal(runAt(w, '2026-12-10T09:00:00-05:00').status, 0);
  const r = runAt(w, LATER);
  assert.equal(r.stdout, onlyGeneral(w), r.stderr);
  assert.equal(result(w, 'F14').at, new Date(LATER).toISOString());
});

test('an items root that is gone ends the run as before, also when the week has its reports', () => {
  const w = fullWorld();
  assert.equal(runAt(w, FIRST).status, 0);
  fs.rmSync(w.root, { recursive: true });
  const r = runAt(w, LATER);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /items root not found/);
  assert.deepEqual(said(w, 'F13'), failed('the weekly report ended with exit 1'));
});

test('the notes file is read before a run stays quiet', () => {
  const w = fullWorld();
  const notes = put(path.join(w.dir, 'notes.txt'), 'one\n');
  const extra = ['--notes', notes];
  assert.equal(runAt(w, FIRST, extra).status, 0);
  assert.equal(runAt(w, LATER, extra).stdout, lines(w, 'exists', WEEK.weekly, WEEK.general));
  put(notes, 'two\n');
  const changed = runAt(w, THIRD, extra);
  assert.equal(changed.stdout, bothWritten(w), changed.stderr);
  fs.rmSync(notes);
  const gone = runAt(w, THIRD, extra);
  assert.equal(gone.status, 1, gone.stdout);
  assert.match(gone.stderr, /ENOENT/);
  assert.deepEqual(said(w, 'F13'), failed('the weekly report ended with exit 1'));
});

// ---- the surprise audit ----

const yesterday = () => {
  const d = new Date(Date.now() - DAY);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};
const head = () => spawnSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
// An items root with one item of `count` done rows; `kept` rows have every record a finished task leaves.
function sampleWorld(count, kept) {
  const w = world();
  fs.rmSync(w.root, { recursive: true });
  const item = path.join(w.root, '200 - Gamma');
  const day = yesterday();
  const time = `${day}T10:00:00.000Z`;
  const covering = { since: '2025-12-01T00:00:00Z', done: {}, open: {}, reopened: {} };
  const ids = Array.from({ length: count }, (_, i) => `G${i + 1}`);
  const sha = head();
  put(path.join(item, 'STATUS.md'), board(ids.map((id) => (kept ? `| ${id} Task | done | \`node t.mjs\` -> 5 pass 0 fail | commit ${sha} | ${day} |` : `| ${id} Task | done | | detail | ${day} |`))));
  const rows = !kept ? [] : [{ kind: 'baseline', time: covering.since, ...covering }, ...ids.flatMap((task) => [
    { kind: 'task', time, task, type: 'tool', estimate: { activeMs: null, wallMs: 600000, tokens: null, costUsd: null } },
    { kind: 'audit', time, task, round: 1, auditor: 'validator', reported: 1, unique: 1, confirmed: 0, refuted: 1, unproven: 0 },
    { kind: 'lesson', time, task, note: 'none' },
    { kind: 'measure', time, task, wallMs: 600000, activeMs: 300000, tokens: 1000, costUsd: 0.5, validatorTokens: 200, validatorCostUsd: 0.1, codexTokens: null, reasons: { codexTokens: 'Codex did not audit' } },
    { kind: 'close', time, task, tier: 'low' },
  ])];
  put(path.join(item, 'metrics', 'ledger.jsonl'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  if (kept) {
    put(path.join(item, 'metrics', 'gate-baseline.json'), `${JSON.stringify(covering)}\n`);
    for (const id of ids) put(path.join(item, 'audits', `${id}-validator.md`), 'PASS\n');
  }
  put(path.join(item, 'TODO.md'), '# TODO\n\n## Log\n');
  return { ...w, item };
}
const spot = (w) => path.join(w.item, 'audits', 'surprise', fs.readdirSync(path.join(w.item, 'audits', 'surprise')).find((f) => /^SPOT-.+\.md$/.test(f)));

test('a surprise audit with nothing to sample is ok and says how many closed tasks there were', () => {
  const w = sampleWorld(2, true);
  const r = audit(w);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /sample skipped \(2 closed tasks/);
  assert.deepEqual(said(w, 'F42'), ['ok', 'nothing to sample: 2 closed tasks to draw from', [], null]);
  assert.equal(statusOf(w, 'F42'), 'OK');
});

test('a surprise audit with every promise kept is ok with its report', () => {
  const w = sampleWorld(12, true);
  const r = node(w, [AUDIT, 'sample', '--items-root', 'items', '--since', 'auto', '--seed', '5']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(said(w, 'F42'), ['ok', 'every promise asked is at its threshold', [], spot(w)]);
});

test('a surprise audit with a promise under its threshold is found with its id', () => {
  const w = sampleWorld(12, false);
  const r = audit(w);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  const low = [...r.stdout.matchAll(/^surprise-audit: promise (\S+) \d+\/\d+ = (\d+)%$/gm)].filter((m) => Number(m[2]) < 90).map((m) => m[1]);
  assert.ok(low.includes('commit'), r.stdout);
  assert.deepEqual(said(w, 'F42'), ['found', `promises under their threshold: ${low.length}`, low, spot(w)]);
  assert.equal(statusOf(w, 'F42'), 'FOUND');
});

for (const [what, exit, prepare, extra] of [
  ['a missing items root', 2, (w) => fs.rmSync(w.root, { recursive: true }), []],
  ['a date that is no date', 2, () => {}, ['--since', 'lately']],
  ['a board that cannot be read', 1, (w) => {
    fs.rmSync(path.join(w.item, 'STATUS.md'));
    fs.mkdirSync(path.join(w.item, 'STATUS.md'));
  }, []],
]) {
  test(`a surprise audit with ${what} is failed and exits ${exit} as before`, () => {
    const w = sampleWorld(12, false);
    prepare(w);
    const r = audit(w, extra);
    assert.equal(r.status, exit, r.stdout + r.stderr);
    assert.match(r.stderr, /^surprise-audit: /);
    assert.deepEqual(said(w, 'F42'), failed(`the surprise audit ended with exit ${exit}`));
  });
}

test('an exit of the audit that is neither 0 nor 4 is failed and returned', () => {
  const w = world();
  const r = call(w, 'process.exitCode = await audit({}, () => 1);');
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(said(w, 'F42'), failed('the surprise audit ended with exit 1'));
});

test('a surprise audit that is not the scheduled one writes no result', () => {
  const w = sampleWorld(12, false);
  const replayed = path.join(w.item, 'audits', 'surprise', 'SPOT-2026-02-03.md');
  for (const [extra, exit] of [[['--item', w.item, '--dry-run'], 4], [['--dry-run'], 4], [['--date', '2026-02-03', '--since', '2026-01-01'], 4], [['--item', w.item, '--replay', replayed], 0]]) {
    const r = audit(w, extra);
    assert.equal(r.status, exit, `${extra}: ${r.stdout}${r.stderr}`);
    nothingLeft(w);
  }
  const item = audit(w, ['--item', w.item]);
  assert.ok([0, 4].includes(item.status), item.stderr);
  nothingLeft(w);
});

test('the other commands of the surprise audit, and a command line that is wrong before the command is known, write no result', () => {
  const w = sampleWorld(12, false);
  const gone = path.join(w.dir, 'gone');
  for (const args of [
    ['pick', '--items-root', w.root], ['window'], ['next-time', '--seed', '1'], ['check', path.join(w.item, 'audits', 'surprise')],
    ['report'], ['run', '--items-root', gone], ['sample', '--bogus'], ['sample', '--since'], ['nonsense'],
  ]) {
    node(w, [AUDIT, ...args]);
    nothingLeft(w);
  }
});

test('a surprise audit with no checks folder beside it runs as before and writes no result', () => {
  const w = sampleWorld(12, false);
  const copy = path.join(w.dir, 'installed');
  for (const folder of ['tools', 'hooks']) fs.cpSync(path.join(REPO, folder), path.join(copy, folder), { recursive: true });
  const r = node(w, [path.join(copy, 'tools', 'surprise-audit', 'surprise-audit.mjs'), 'sample', '--items-root', w.root, '--seed', '5']);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.equal(r.stderr, '');
  nothingLeft(w);
});

// ---- a result that cannot be written ----

test('a result folder that cannot be written is one line per result and changes no exit', () => {
  const w = sampleWorld(12, false);
  put(stateDir(w.home), 'a file where the state folder goes\n');
  const sampled = audit(w);
  assert.equal(sampled.status, 4, sampled.stderr);
  assert.match(sampled.stderr, /^schedule result F42 not written: \w+\n$/);
  const weekly = week(w);
  assert.equal(weekly.status, 0, weekly.stderr);
  assert.match(weekly.stderr, /^schedule result F13 not written: \w+\nschedule result F14 not written: \w+\n$/);
  assert.equal(outFiles(w, 'GENERAL-REPORT-').length, 1);
});

// ---- modules that are missing or cannot be loaded ----

const copies = new Map();
// A copy of the checkout in which each of `broken` is removed or left with a syntax error; made once per case.
function checkout(how, ...broken) {
  const key = [how, ...broken].join();
  if (!copies.has(key)) {
    const copy = path.join(ROOT, `copy${copies.size + 1}`);
    for (const folder of ['tools', 'hooks', 'checks']) fs.cpSync(path.join(REPO, folder), path.join(copy, folder), { recursive: true });
    for (const file of broken) {
      if (how === 'missing') fs.rmSync(path.join(copy, file));
      else fs.writeFileSync(path.join(copy, file), 'export const {;\n');
    }
    copies.set(key, copy);
  }
  return copies.get(key);
}

const COMMANDS = [
  ['week', ['F13', 'F14'], (w) => ['tools/metrics/metrics.mjs', 'week', '--out', w.out, '--root', w.root]],
  ['week --to', [], (w) => ['tools/metrics/metrics.mjs', 'week', '--out', w.out, '--root', w.root, '--to', '2026-12-07T15:00:00-05:00']],
  ['sample', ['F42'], (w) => ['tools/surprise-audit/surprise-audit.mjs', 'sample', '--items-root', w.root, '--seed', '5']],
  ['sample --dry-run', [], (w) => ['tools/surprise-audit/surprise-audit.mjs', 'sample', '--items-root', w.root, '--seed', '5', '--dry-run']],
];
// The exit, the output and the reports of one command of a checkout, with what differs between two runs taken out.
function outcome(copy, args) {
  const w = sampleWorld(12, false);
  const [script, ...rest] = args(w);
  const r = node(w, [path.join(copy, script), ...rest]);
  const plain = (text) => text.replaceAll(w.dir, '<w>').replace(/\d{4}-\d{2}-\d{2}/g, '<date>');
  const files = [w.out, path.join(w.item, 'audits', 'surprise')].flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d) : [])).map(plain).sort();
  return { seen: { status: r.status, stdout: plain(r.stdout), files }, stderr: r.stderr, w };
}

let unchanged;
for (const how of ['missing', 'with a syntax error']) {
  test(`with the schedule module ${how}, every command makes its report and ends as before, and a counting run says one line per result`, () => {
    unchanged ??= COMMANDS.map(([, , args]) => outcome(REPO, args).seen);
    const copy = checkout(how, path.join('checks', 'schedule.mjs'));
    COMMANDS.forEach(([name, ids, args], i) => {
      const { seen, stderr, w } = outcome(copy, args);
      assert.deepEqual(seen, unchanged[i], `${name}: ${stderr}`);
      // An error with a code is named by it, one with no code by its type.
      const cause = how === 'missing' ? '\\w+' : 'SyntaxError';
      assert.match(stderr, new RegExp(`^${ids.map((id) => `schedule result ${id} not written: ${cause}\n`).join('')}$`), name);
      nothingLeft(w);
    });
  });

  test(`with the general report module ${how}, the weekly one is ok and the general one failed`, () => {
    const copy = checkout(how, path.join('tools', 'factory-report', 'factory-report.mjs'));
    const w = world();
    const r = node(w, [path.join(copy, 'tools', 'metrics', 'metrics.mjs'), 'week', '--out', w.out, '--root', w.root]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^general report: /);
    assert.equal(result(w, 'F13').status, 'ok');
    assert.deepEqual(said(w, 'F14'), failed('the general report could not be made'));
  });
}

test('the surprise audit needs neither report module for its result', () => {
  const copy = checkout('missing', path.join('tools', 'metrics', 'week.mjs'), path.join('tools', 'factory-report', 'factory-report.mjs'));
  const w = sampleWorld(12, false);
  const r = node(w, [path.join(copy, 'tools', 'surprise-audit', 'surprise-audit.mjs'), 'sample', '--items-root', w.root, '--seed', '5']);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(result(w, 'F42').status, 'found');
});

test('a weekly report module that cannot be loaded is failed for both reports and ends with an error', () => {
  const copy = checkout('with a syntax error', path.join('tools', 'metrics', 'week.mjs'));
  const w = world();
  const r = node(w, [path.join(copy, 'tools', 'metrics', 'metrics.mjs'), 'week', '--out', w.out, '--root', w.root]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /SyntaxError/);
  assert.deepEqual(said(w, 'F13'), failed('the weekly report ended with exit 1'));
  assert.deepEqual(said(w, 'F14'), failed(NOT_MADE));
});

test('a checkout with no liveness module is no installed copy: the weekly run ends with 1 and replaces the earlier ok of both reports', () => {
  const copy = checkout('missing', path.join('checks', 'liveness.mjs'));
  const w = world();
  assert.equal(week(w).status, 0);
  assert.deepEqual([result(w, 'F13').status, result(w, 'F14').status], ['ok', 'ok']);
  const r = node(w, [path.join(copy, 'tools', 'metrics', 'metrics.mjs'), 'week', '--out', w.out, '--root', w.root]);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(said(w, 'F13'), failed('the weekly report ended with exit 1'));
  assert.deepEqual(said(w, 'F14'), failed(NOT_MADE));
});

test('a run that is not the scheduled one leaves an earlier result as it was, byte for byte', () => {
  const w = sampleWorld(12, false);
  assert.equal(week(w).status, 0);
  assert.equal(audit(w).status, 4);
  const stored = () => ['F13', 'F14', 'F42'].map((id) => fs.readFileSync(path.join(stateDir(w.home), `${id}.json`), 'utf8'));
  const before = stored();
  week(w, ['--to', new Date().toISOString()]);
  week(w, ['--split', 'nonsense']);
  audit(w, ['--dry-run']);
  audit(w, ['--item', path.join(w.dir, 'gone')]);
  audit(w, ['--bogus']);
  assert.deepEqual(stored(), before);
});
