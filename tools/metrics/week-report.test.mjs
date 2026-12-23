import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWeek, renderWeek, main } from './week.mjs';
import { loadConfig } from './session.mjs';

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const MID = '2026-12-10T12:00:00Z';
const NOW = new Date('2026-12-16T12:00:00-05:00');
const HEADINGS = ['# Weekly factory report', '## Totals', '## Where the cost went', '## By item', '## By session', '## By role', '## By model', '## By account', '## Codex', '## Quality', '## Estimate vs actual', '## By tier', '## Normalized', '## Practice', '## Owner interactions', '## Delta vs previous week', '## Notes', '## Sources'];

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// Cost of an opus response = input x 4 / 1e6.
const asst = (id, input, model = 'claude-opus-5-5') => JSON.stringify({ type: 'assistant', timestamp: MID, message: { id, model, usage: { input_tokens: input } } });
const sessionRow = (id) => ({ kind: 'session', time: MID, id });

// sessions: { <id>: { item?: folder name, lines: [...], subagents?: { <agentType>: [...] } } }
function fixture(t, sessions) {
  const home = scratch(t);
  const root = scratch(t);
  const write = (f, lines) => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, lines.join('\n') + '\n');
    fs.utimesSync(f, new Date(TO), new Date(TO));
  };
  const ledgers = {};
  for (const [id, s] of Object.entries(sessions)) {
    write(path.join(home, 'projects', 'p', `${id}.jsonl`), s.lines);
    for (const [type, lines] of Object.entries(s.subagents ?? {})) {
      write(path.join(home, 'projects', 'p', id, 'subagents', `agent-${type}.jsonl`), lines);
      fs.writeFileSync(path.join(home, 'projects', 'p', id, 'subagents', `agent-${type}.meta.json`), JSON.stringify({ agentType: type }));
    }
    if (s.item) (ledgers[s.item] ??= []).push(sessionRow(id));
  }
  for (const [name, rows] of Object.entries(ledgers)) {
    fs.mkdirSync(path.join(root, name, 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'metrics', 'ledger.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  return { home, root, codex: scratch(t), out: path.join(scratch(t), 'out') };
}
const argsOf = (fx, extra = [], [from, to] = [FROM, TO]) => ['--from', from, '--to', to, '--root', fx.root, '--claude-home', fx.home, '--codex-home', fx.codex, '--out', fx.out, ...extra];
const buildOf = (fx) => buildWeek({ from: FROM, to: TO, root: fx.root, claudeHome: fx.home, codexHomes: [fx.codex] });
async function run(argv) {
  const out = [];
  const err = [];
  const { log, error } = console;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try { return { code: await main(argv, { now: NOW }), out: out.join('\n'), err: err.join('\n') }; } finally { console.log = log; console.error = error; }
}
const report = (fx, date = '2026-12-14') => ({
  md: fs.readFileSync(path.join(fx.out, `WEEKLY-REPORT-${date}.md`), 'utf8'),
  json: JSON.parse(fs.readFileSync(path.join(fx.out, `WEEKLY-REPORT-${date}.json`), 'utf8')),
});
const one = () => ({ s1: { lines: [asst('m1', 1000)] } });

test('S10.a headings appear in the fixed order', async (t) => {
  const fx = fixture(t, one());
  assert.equal((await run(argsOf(fx))).code, 0);
  const { md } = report(fx);
  const found = md.split('\n').filter((l) => /^#{1,2} /.test(l));
  assert.equal(found.length, HEADINGS.length);
  HEADINGS.forEach((h, i) => assert.ok(found[i].startsWith(h), `${found[i]} should start with ${h}`));
  assert.match(found[0], /^# Weekly factory report \S+ -> \S+$/);
  assert.match(md, /^- claude transcripts: read 1, skipped 0$/m);
  assert.match(md, /^- command: .*metrics\.mjs week /m);
});

test('S10.b no split heading without --split', async (t) => {
  const fx = fixture(t, one());
  await run(argsOf(fx));
  assert.ok(!report(fx).md.includes('## Before / after split'));
});

test('S10.c a rerun overwrites both files', async (t) => {
  const fx = fixture(t, one());
  await run(argsOf(fx));
  assert.equal(report(fx).json.totals.responses, 1);
  fs.writeFileSync(path.join(fx.home, 'projects', 'p', 's2.jsonl'), asst('m2', 5) + '\n');
  fs.utimesSync(path.join(fx.home, 'projects', 'p', 's2.jsonl'), new Date(TO), new Date(TO));
  await run(argsOf(fx));
  assert.equal(report(fx).json.totals.responses, 2);
  assert.deepEqual(fs.readdirSync(fx.out).sort(), ['WEEKLY-REPORT-2026-12-14.json', 'WEEKLY-REPORT-2026-12-14.md']);
});

test('S10.d the file date is the end of the window in the configured offset', async (t) => {
  const fx = fixture(t, one());
  assert.equal((await run(argsOf(fx, [], ['2026-12-08T03:00:00Z', '2026-12-15T03:00:00Z']))).code, 0);
  assert.deepEqual(fs.readdirSync(fx.out).sort(), ['WEEKLY-REPORT-2026-12-14.json', 'WEEKLY-REPORT-2026-12-14.md']);

  const config = path.join(scratch(t), 'config.json');
  fs.writeFileSync(config, JSON.stringify({ ...loadConfig(), weekly: { utcOffset: '+09:00', weekStartDay: 1, weekStartHour: 15, cwdItems: {} } }));
  const fx2 = fixture(t, one());
  assert.equal((await run(argsOf(fx2, ['--config', config]))).code, 0);
  assert.deepEqual(fs.readdirSync(fx2.out).sort(), ['WEEKLY-REPORT-2026-12-15.json', 'WEEKLY-REPORT-2026-12-15.md']);
});

test('S10.e notes are copied verbatim, (none) without', async (t) => {
  const fx = fixture(t, one());
  const notes = path.join(scratch(t), 'notes.md');
  const text = 'Gap: one hub is gone | tokens unknown\n- bullet with `code`\n\nConclusions: more later';
  fs.writeFileSync(notes, text);
  await run(argsOf(fx, ['--notes', notes]));
  const md = report(fx).md;
  assert.ok(md.slice(md.indexOf('## Notes'), md.indexOf('## Sources')).includes(text));
  const fx2 = fixture(t, one());
  await run(argsOf(fx2));
  const md2 = report(fx2).md;
  assert.match(md2.slice(md2.indexOf('## Notes'), md2.indexOf('## Sources')), /^\(none\)$/m);
});

test('S10.f an out path that is a file exits 1', async (t) => {
  const fx = fixture(t, one());
  fs.writeFileSync(fx.out, 'file');
  const r = await run(argsOf(fx));
  assert.equal(r.code, 1);
  assert.notEqual(r.err, '');
  assert.equal(r.out, '');
});

test('S10.g stdout has the wrote lines, markdown then json', async (t) => {
  const fx = fixture(t, one());
  const r = await run(argsOf(fx));
  assert.equal(r.out, `wrote ${path.join(fx.out, 'WEEKLY-REPORT-2026-12-14.md')}\nwrote ${path.join(fx.out, 'WEEKLY-REPORT-2026-12-14.json')}`);
});

test('S10.h the top 5 are by cost descending, ties by name, with one-decimal shares', async (t) => {
  // costs: G 4, B 3, C 3, D 2, A 1, E 0.5, F 0.25 (total 13.75)
  const cost = { G: 4, B: 3, C: 3, D: 2, A: 1, E: 0.5, F: 0.25 };
  const sessions = {};
  Object.entries(cost).forEach(([k, c], i) => { sessions[`s${k}`] = { item: `00${i + 1} - ${k}`, lines: [asst(`m${k}`, (c * 1e6) / 4)] }; });
  const fx = fixture(t, sessions);
  const md = renderWeek(await buildOf(fx));
  const block = (title) => {
    const start = md.indexOf(title);
    const end = md.indexOf('\n\n', start);
    return md.slice(start, end).split('\n').slice(1).map((l) => /^- (.+): \$([\d.]+) \((\d+\.\d)%\)$/.exec(l).slice(1));
  };
  assert.deepEqual(block('Items (top 5 by cost):'), [['001 - G', '4.0000', '29.1'], ['002 - B', '3.0000', '21.8'], ['003 - C', '3.0000', '21.8'], ['004 - D', '2.0000', '14.5'], ['005 - A', '1.0000', '7.3']]);
  assert.deepEqual(block('Sessions (top 5 by cost):').map((r) => r[0]), ['sG', 'sB', 'sC', 'sD', 'sA']);

  const roles = fixture(t, { s1: { lines: [asst('m1', 250000)], subagents: { alpha: [asst('m2', 250000)], beta: [asst('m3', 500000)] } } });
  const rmd = renderWeek(await buildOf(roles));
  const rs = rmd.indexOf('Roles (top 5 by cost):');
  const lines = rmd.slice(rs, rmd.indexOf('\n\n', rs)).split('\n').slice(1);
  assert.deepEqual(lines.map((l) => l.split(':')[0]), ['- beta', '- alpha', '- main']);
});

test('S10.i an unreadable notes file exits 1 and writes nothing', async (t) => {
  const fx = fixture(t, one());
  const r = await run(argsOf(fx, ['--notes', path.join(scratch(t), 'missing.md')]));
  assert.equal(r.code, 1);
  assert.notEqual(r.err, '');
  assert.equal(r.out, '');
  assert.ok(!fs.existsSync(path.join(fx.out, 'WEEKLY-REPORT-2026-12-14.md')));
});

test('S10.j a null value renders as n/a', async (t) => {
  const fx = fixture(t, { s1: { lines: [asst('m1', 1000, 'claude-unpriced-9')] } });
  await run(argsOf(fx));
  const { md, json } = report(fx);
  assert.equal(json.totals.cost, null);
  assert.match(md, /^- cost: n\/a$/m);
  assert.match(md, /^- cost per closed task: n\/a$/m);
});

test('S10.k shares are 75.0 and 25.0, and n/a when the total cost is 0 or null', async (t) => {
  const shares = async (sessions) => {
    const md = renderWeek(await buildOf(fixture(t, sessions)));
    const start = md.indexOf('Items (top 5 by cost):');
    return md.slice(start, md.indexOf('\n\n', start)).split('\n').slice(1).map((l) => /\((.+)\)$/.exec(l)[1]);
  };
  assert.deepEqual(await shares({ a: { item: '001 - A', lines: [asst('m1', 750000)] }, b: { item: '002 - B', lines: [asst('m2', 250000)] } }), ['75.0%', '25.0%']);
  assert.deepEqual(await shares({ a: { item: '001 - A', lines: [asst('m1', 0)] } }), ['n/a']);
  assert.deepEqual(await shares({ a: { item: '001 - A', lines: [asst('m1', 10, 'claude-unpriced-9')] }, b: { item: '002 - B', lines: [asst('m2', 10)] } }), ['n/a', 'n/a']);
});

test('S10.m an unreadable source folder exits 1', async (t) => {
  const claude = fixture(t, one());
  fs.rmSync(path.join(claude.home, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(claude.home, 'projects'), 'a file');
  const codex = fixture(t, one());
  fs.writeFileSync(path.join(codex.codex, 'sessions'), 'a file');
  for (const fx of [claude, codex]) {
    const r = await run(argsOf(fx));
    assert.equal(r.code, 1);
    assert.notEqual(r.err, '');
    assert.equal(r.out, '');
  }
});

test('S10.n a missing claude home is listed in sources.missing', async (t) => {
  const fx = fixture(t, one());
  const gone = path.join(scratch(t), 'no-claude');
  assert.equal((await run(argsOf({ ...fx, home: gone }))).code, 0);
  const { json, md } = report(fx);
  assert.deepEqual(json.sources.missing, [gone]);
  assert.equal(json.totals.responses, 0);
  assert.ok(md.includes(`- missing homes: ${gone}`));
});

test('S10.l a write error prints a message and exits 1', async (t) => {
  const fx = fixture(t, one());
  fs.mkdirSync(path.join(fx.out, 'WEEKLY-REPORT-2026-12-14.md'), { recursive: true });
  const r = await run(argsOf(fx));
  assert.equal(r.code, 1);
  assert.notEqual(r.err, '');
  assert.ok(!r.out.includes('.json'));
});

// By tier: ledger-only weeks (the transcript homes are empty).
const MINUTE = 60000;
const day = (hhmm, d = '2026-12-10') => `${d}T${hhmm}:00Z`;
const tagRow = (task, time) => ({ kind: 'tag', time, agent: `a-${task}`, task, round: 1 });
const closeAt = (task, time, extra = {}) => ({ kind: 'close', time, task, ...extra });
const auditRow = (task, time, auditor = 'validator') => ({ kind: 'audit', time, task, round: 1, auditor, reported: 1, unique: 1, confirmed: 0, refuted: 0, unproven: 0 });
async function tierWeek(t, items) {
  const root = scratch(t);
  for (const [name, rows] of Object.entries(items)) {
    fs.mkdirSync(path.join(root, name, 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'metrics', 'ledger.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  return buildWeek({ from: FROM, to: TO, root, claudeHome: scratch(t), codexHomes: [scratch(t)] });
}
const mdOf = (r) => renderWeek({ ...r, notes: null, sources: { ...r.sources, command: null } });
const tierRows = [
  tagRow('L1', day('10:00')), auditRow('L1', day('10:40')), closeAt('L1', day('11:00'), { tier: 'low' }),
  tagRow('L2', day('10:00')), auditRow('L2', day('10:10')), auditRow('L2', day('10:20'), 'finding-verifier'), closeAt('L2', day('10:30'), { tier: 'low' }),
  tagRow('M1', day('09:00')), auditRow('M1', day('10:00')), auditRow('M1', day('10:30')), closeAt('M1', day('11:00'), { tier: 'medium' }),
  tagRow('H1', day('09:00')), auditRow('H1', day('10:00')), closeAt('H1', day('12:00'), { tier: 'high' }),
  tagRow('U1', day('12:00')), auditRow('U1', day('12:30')), closeAt('U1', day('13:00')),
  tagRow('U2', day('12:00')), closeAt('U2', day('14:00')),
  tagRow('U3', day('12:00')), closeAt('U3', day('12:15')),
  // Not counted: a backfilled close, a close before the window.
  tagRow('B1', day('09:00')), auditRow('B1', day('09:10')), closeAt('B1', day('09:30'), { tier: 'low', backfilled: 'yes' }),
  tagRow('O1', day('08:00', '2026-12-01')), closeAt('O1', day('09:00', '2026-12-01'), { tier: 'high' }),
];

test('boundary: byTier counts and medians', async (t) => {
  const r = await tierWeek(t, { '001 - Alpha': tierRows });
  assert.deepEqual(r.byTier, {
    low: { closes: 2, auditRows: 3, medianWallMs: 30 * MINUTE },
    medium: { closes: 1, auditRows: 2, medianWallMs: 120 * MINUTE },
    high: { closes: 1, auditRows: 1, medianWallMs: 180 * MINUTE },
    unknown: { closes: 3, auditRows: 1, medianWallMs: 60 * MINUTE },
  });
  const md = mdOf(r);
  assert.match(md, /^\| Tier \| Closes \| Audit rows \| Median wall \|$/m);
  assert.match(md, /^\| low \| 2 \| 3 \| 30 min \|$/m);
  assert.match(md, /^\| high \| 1 \| 1 \| 180 min \|$/m);
  assert.ok(md.indexOf('## Estimate vs actual') < md.indexOf('## By tier') && md.indexOf('## By tier') < md.indexOf('## Normalized'));
});

test('boundary: close without tier counts as unknown', async (t) => {
  const r = await tierWeek(t, { '001 - Alpha': [tagRow('U1', day('12:00')), closeAt('U1', day('13:00'))], '002 - Beta': [tagRow('U1', day('12:00')), closeAt('U1', day('12:30'))] });
  assert.deepEqual(r.byTier.unknown, { closes: 2, auditRows: 0, medianWallMs: 30 * MINUTE });
  assert.equal(r.byTier.low.closes + r.byTier.medium.closes + r.byTier.high.closes, 0);
  assert.match(mdOf(r), /^\| unknown \| 2 \| 0 \| 30 min \|$/m);
  assert.doesNotMatch(mdOf(r), /^\| low \|/m);
});

test('boundary: backfilled close not counted', async (t) => {
  const r = await tierWeek(t, { '001 - Alpha': [tagRow('B1', day('09:00')), auditRow('B1', day('09:10')), closeAt('B1', day('09:30'), { tier: 'low', backfilled: 'yes' })] });
  assert.deepEqual(Object.values(r.byTier).map((x) => x.closes), [0, 0, 0, 0]);
  assert.match(mdOf(r), /^## By tier\r?\n\r?\nNo closed tasks\.$/m);
});

test('boundary: no closes prints No closed tasks.', async (t) => {
  const r = await tierWeek(t, { '001 - Alpha': [tagRow('O1', day('08:00', '2026-12-01')), closeAt('O1', day('09:00', '2026-12-01'), { tier: 'high' })] });
  assert.deepEqual(r.byTier, { low: { closes: 0, auditRows: 0, medianWallMs: null }, medium: { closes: 0, auditRows: 0, medianWallMs: null }, high: { closes: 0, auditRows: 0, medianWallMs: null }, unknown: { closes: 0, auditRows: 0, medianWallMs: null } });
  assert.match(mdOf(r), /^## By tier\r?\n\r?\nNo closed tasks\.$/m);
  // A close with no wall time keeps its count and shows n/a.
  const n = await tierWeek(t, { '001 - Alpha': [closeAt('N1', day('09:00'), { tier: 'low' })] });
  assert.equal(n.byTier.low.closes, 1);
  assert.equal(n.byTier.low.medianWallMs, null);
  assert.match(mdOf(n), /^\| low \| 1 \| 0 \| n\/a \|$/m);
});

test('boundary: older report renders not computed', async (t) => {
  const r = await tierWeek(t, { '001 - Alpha': tierRows });
  delete r.byTier;
  assert.match(mdOf(r), /^## By tier\r?\n\r?\nnot computed \(report made before the By tier section\)$/m);
});

// Factory share: cost of an opus response = input x 4 / 1e6, so the inputs below are the shares.
const shareLine = (md) => md.split('\n').filter((l) => l.startsWith('factory item '));
const factoryConfig = (t, keys) => {
  const file = path.join(scratch(t), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...loadConfig(), factoryItem: undefined, factoryShareCap: undefined, ...keys }));
  return file;
};
const split = (factory, other) => ({
  f: { item: '000 - Factory', lines: [asst('m1', factory)] },
  o: { item: '005 - Flood', lines: [asst('m2', other)] },
});
const renderedWith = async (t, sessions, keys) => {
  const fx = fixture(t, sessions);
  return renderWeek(await buildWeek({ from: FROM, to: TO, root: fx.root, claudeHome: fx.home, codexHomes: [fx.codex], configPath: factoryConfig(t, keys) }));
};
const lineOf = async (t, sessions, keys) => shareLine(await renderedWith(t, sessions, keys));

test('S10.o the factory share is one line at the top, without a verdict when there is no cap', async (t) => {
  const md = await renderedWith(t, split(750000, 250000), {});
  assert.deepEqual(shareLine(md), ['factory item 000: 75.0% of spend']);
  assert.ok(md.indexOf('factory item ') < md.indexOf('## Totals'));
});

test('S10.p the cap is a percent: OVER only above it, equal is OK', async (t) => {
  const cap = { factoryItem: '000', factoryShareCap: 30 };
  assert.deepEqual(await lineOf(t, split(250000, 750000), cap), ['factory item 000: 25.0% of spend, cap 30%, OK']);
  assert.deepEqual(await lineOf(t, split(300000, 700000), cap), ['factory item 000: 30.0% of spend, cap 30%, OK']);
  assert.deepEqual(await lineOf(t, split(750000, 250000), cap), ['factory item 000: 75.0% of spend, cap 30%, OVER']);
  assert.deepEqual(await lineOf(t, split(70000, 930000), { factoryShareCap: 7 }), ['factory item 000: 7.0% of spend, cap 7%, OK']);
  assert.deepEqual(await lineOf(t, split(750000, 250000), { factoryItem: '005', factoryShareCap: 30 }), ['factory item 005: 25.0% of spend, cap 30%, OK']);
});

test('S10.q a share that cannot be computed is n/a, never OK', async (t) => {
  const na = ['factory item 000: n/a of spend, cap 30%, n/a'];
  const cap = { factoryShareCap: 30 };
  const unpriced = { f: { item: '000 - Factory', lines: [asst('m1', 10)] }, o: { item: '005 - Flood', lines: [asst('m2', 10, 'claude-unpriced-9')] } };
  assert.deepEqual(await lineOf(t, unpriced, cap), na);
  assert.deepEqual(await lineOf(t, split(0, 0), cap), na);
  assert.deepEqual(await lineOf(t, { o: { item: '005 - Flood', lines: [asst('m2', 10)] } }, cap), [`${na[0]} (no item folder carries number 000)`], 'no folder for the factory item');
  assert.deepEqual(await lineOf(t, split(1, 1), { factoryShareCap: '30' }), ['factory item 000: 50.0% of spend, cap n/a, n/a'], 'a cap that is not a number');
});

test('S10.r the shipped config names the factory item and caps it at 30 percent', () => {
  const config = loadConfig();
  assert.equal(config.factoryItem, '000');
  assert.equal(config.factoryShareCap, 30);
});

test('S10.s a share above the cap by less than one point is OVER', async (t) => {
  assert.deepEqual(await lineOf(t, split(301000, 699000), { factoryShareCap: 30 }), ['factory item 000: 30.1% of spend, cap 30%, OVER']);
});

test('S10.t a saved report without the factory share renders without the line', async (t) => {
  const r = await buildOf(fixture(t, split(1, 1)));
  delete r.factory;
  const md = mdOf(r);
  assert.deepEqual(shareLine(md), []);
  assert.match(md, /^# Weekly factory report [^\n]*\n\n## Totals\n/);
});

test('S10.u without exactly one folder for the number the share is n/a and names the cause', async (t) => {
  const two = {
    f: { item: '000 - Factory', lines: [asst('m1', 100)] },
    z: { item: '000 - Zother', lines: [asst('m2', 900)] },
  };
  const cause = '(2 item folders carry number 000: 000 - Factory, 000 - Zother)';
  assert.deepEqual(await lineOf(t, two, { factoryShareCap: 30 }), [`factory item 000: n/a of spend, cap 30%, n/a ${cause}`]);
  assert.deepEqual(await lineOf(t, two, {}), [`factory item 000: n/a of spend ${cause}`]);
  assert.deepEqual(await lineOf(t, { o: { item: '005 - Flood', lines: [asst('m2', 10)] } }, { factoryShareCap: 30 }),
    ['factory item 000: n/a of spend, cap 30%, n/a (no item folder carries number 000)']);
});

test('S10.v spend under a label that is only the factory number counts for the factory item', async (t) => {
  const sessions = {
    f: { item: '000 - Factory', lines: [asst('m1', 100)] },
    c: { lines: [JSON.stringify({ type: 'system', timestamp: MID, cwd: '/work/factory' }), asst('m2', 900)] },
    o: { item: '005 - Flood', lines: [asst('m3', 1000)] },
  };
  const weekly = { ...loadConfig().weekly, cwdItems: { '/work/factory': '000' } };
  assert.deepEqual(await lineOf(t, sessions, { factoryShareCap: 30, weekly }), ['factory item 000: 50.0% of spend, cap 30%, OVER']);
});
