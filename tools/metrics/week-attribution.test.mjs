import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWeek, renderWeek } from './week.mjs';
import { loadConfig } from './session.mjs';

// Drive paths are built at run time, so no literal drive-letter path sits in the source.
const drive = (letter, sep, ...parts) => `${letter}:${sep}${parts.join(sep)}`;

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const MID = '2026-12-10T12:00:00Z';
const OPUS = 'claude-opus-5-5';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const asst = (id, ts, { model = OPUS, input = 0 } = {}) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model, usage: { input_tokens: input } } });
const user = (ts, text = 'x') => JSON.stringify({ type: 'user', timestamp: ts, message: { content: text } });
const custom = (title) => JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: 's' });
const ai = (title) => JSON.stringify({ type: 'ai-title', aiTitle: title, sessionId: 's' });
const cwdLine = (cwd) => JSON.stringify({ type: 'system', timestamp: MID, cwd });

// A fixture: transcripts under <home>/projects, item folders (with optional ledger rows) under <root>.
function fixture(t, { files = {}, items = {}, weekly } = {}) {
  const home = scratch(t);
  const root = scratch(t);
  for (const [rel, lines] of Object.entries(files)) {
    const f = path.join(home, 'projects', rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, lines.join('\n') + '\n');
    fs.utimesSync(f, new Date(TO), new Date(TO));
  }
  for (const [name, rows] of Object.entries(items)) {
    fs.mkdirSync(path.join(root, name, 'metrics'), { recursive: true });
    if (rows.length) fs.writeFileSync(path.join(root, name, 'metrics', 'ledger.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  let configPath;
  if (weekly) {
    configPath = path.join(scratch(t), 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ ...loadConfig(), weekly }));
  }
  return { home, root, configPath };
}
const sessionRow = (id, time) => ({ kind: 'session', time, id });
const week = (fx) => buildWeek({ from: FROM, to: TO, root: fx.root, claudeHome: fx.home, codexHomes: [], configPath: fx.configPath });
const byId = (r, id) => r.sessions.find((s) => s.id === id);
const sum = (o, pick) => Object.values(o).reduce((n, v) => n + pick(v), 0);

test('S3.a a custom title beats an AI title, none gives an empty title', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'p/s1.jsonl': [custom('first custom'), ai('an ai title'), custom('last custom'), asst('m1', MID)],
      'p/s2.jsonl': [ai('old ai'), ai('last ai'), asst('m2', MID)],
      'p/s3.jsonl': [asst('m3', MID)],
    },
  }));
  assert.equal(byId(r, 's1').title, 'last custom');
  assert.equal(byId(r, 's2').title, 'last ai');
  assert.equal(byId(r, 's3').title, '');
});

test('S3.b subagent responses belong to the parent session and groups add up', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'p/s1.jsonl': [asst('m1', MID, { input: 10 })],
      'p/s1/subagents/agent-a.jsonl': [asst('m2', MID, { input: 20, model: 'claude-haiku-5-5' })],
    },
  }));
  assert.equal(r.sessions.length, 1);
  assert.equal(r.sessions[0].responses, 2);
  assert.equal(r.sessions[0].tokens.total, 30);
  assert.equal(sum(r.byRole, (g) => g.tokens.total), r.totals.tokens.total);
  assert.equal(sum(r.byModel, (g) => g.tokens.total), r.totals.tokens.total);
  assert.equal(sum(r.byModel, (g) => g.responses), r.totals.responses);
});

test('S3.c a gap equal to the idle cutoff is not active', async (t) => {
  const cutoff = loadConfig().idleCutoffMs;
  const at = (ms) => new Date(Date.parse(MID) + ms).toISOString();
  const r = await week(fixture(t, { files: { 'p/s1.jsonl': [asst('m1', at(0)), user(at(cutoff)), asst('m2', at(2 * cutoff - 1000))] } }));
  assert.equal(byId(r, 's1').activeMs, cutoff - 1000);
  assert.equal(r.totals.activeMs, cutoff - 1000);
});

// A user or assistant line with a uuid; the assistant one reuses message id `msg`.
const line = (type, uuid, ts, msg) => JSON.stringify({ type, uuid, timestamp: ts, ...(msg ? { message: { id: msg, model: OPUS, usage: { input_tokens: 1 } } } : {}) });
const at = (sec) => new Date(Date.parse(MID) + sec * 1000).toISOString();

test('S3.d a session with activity but no counted response gets a row and its active time', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'a/s1.jsonl': [line('assistant', 'a1', at(0), 'm1')],
      'b/s2.jsonl': [line('assistant', 'b1', at(60), 'm1'), line('user', 'b2', at(120))],
    },
  }));
  assert.equal(byId(r, 's2').responses, 0);
  assert.equal(byId(r, 's2').activeMs, 60000);
  assert.equal(r.totals.activeMs, 60000);
  assert.equal(r.totals.responses, 1);
});

test('S3.e copied lines of a forked transcript add no active time', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'a/parent.jsonl': [line('user', 'u1', at(0)), line('assistant', 'u2', at(60), 'm1'), line('user', 'u3', at(120))],
      'b/fork.jsonl': [line('user', 'u1', at(0)), line('assistant', 'u2', at(60), 'm1'), line('user', 'u3', at(120)), line('user', 'u4', at(180))],
    },
  }));
  assert.equal(byId(r, 'parent').activeMs, 120000);
  assert.equal(byId(r, 'fork').activeMs, 0);
  assert.equal(r.totals.activeMs, 120000);
});

test('S4.a a session row in an item ledger decides the item', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [cwdLine(drive('C', '/', 'elsewhere')), asst('m1', MID)] },
    items: { '001 - Alpha': [sessionRow('s1', MID)] },
  }));
  assert.equal(byId(r, 's1').item, '001 - Alpha');
  assert.equal(byId(r, 's1').attribution, 'ledger');
});

test('S4.b two ledgers with the same session: the earliest row wins', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [asst('m1', MID)] },
    items: { '001 - Alpha': [sessionRow('s1', '2026-12-09T10:00:00Z')], '002 - Beta': [sessionRow('s1', '2026-12-08T10:00:00Z')] },
  }));
  assert.equal(byId(r, 's1').item, '002 - Beta');
});

test('S4.c a cwdItems key matches ignoring case and slash style', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [cwdLine(drive('d', '\\', 'projects', 'DEMO', 'tools')), asst('m1', MID)] },
    weekly: { utcOffset: '-05:00', weekStartDay: 1, weekStartHour: 15, cwdItems: { [drive('D', '/', 'Projects', 'Demo')]: '000 - Demo' } },
  }));
  assert.equal(byId(r, 's1').item, '000 - Demo');
  assert.equal(byId(r, 's1').attribution, 'cwd');
});

test('S4.g a cwdItems key matches only on a path boundary', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'p/s1.jsonl': [cwdLine(drive('d', '\\', 'projects', 'demo', 'sub')), asst('m1', MID)],
      'p/s2.jsonl': [cwdLine(drive('D', '/', 'Projects', 'Demo2')), asst('m2', MID)],
      'p/s3.jsonl': [cwdLine(drive('D', '/', 'Projects', 'Demo')), asst('m3', MID)],
    },
    weekly: { utcOffset: '-05:00', weekStartDay: 1, weekStartHour: 15, cwdItems: { [drive('D', '/', 'Projects', 'Demo')]: '000 - Demo' } },
  }));
  assert.equal(byId(r, 's1').item, '000 - Demo');
  assert.equal(byId(r, 's2').item, 'unassigned');
  assert.equal(byId(r, 's3').item, '000 - Demo');
});

test('S4.d an NNN segment names an item only when its folder exists', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'p/s1.jsonl': [cwdLine(drive('D', '\\', 'work', 'items', '002 - Beta', 'notes')), asst('m1', MID)],
      'p/s2.jsonl': [cwdLine(drive('D', '/', 'work', '999 - Ghost', 'x')), asst('m2', MID)],
      'p/s3.jsonl': [cwdLine(drive('D', '/', 'work', '999 - Ghost', 'x')), custom('working on 001'), asst('m3', MID)],
    },
    items: { '001 - Alpha': [], '002 - Beta': [] },
  }));
  assert.equal(byId(r, 's1').item, '002 - Beta');
  assert.equal(byId(r, 's1').attribution, 'cwd');
  assert.equal(byId(r, 's2').item, 'unassigned');
  assert.equal(byId(r, 's2').attribution, 'unassigned');
  assert.equal(byId(r, 's3').item, '001 - Alpha');
  assert.equal(byId(r, 's3').attribution, 'title');
});

test('S4.e one item number in the title names the item, two leave it unassigned', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'p/s1.jsonl': [ai('Fix the rater for 002'), asst('m1', MID)],
      'p/s2.jsonl': [custom('Compare 001 with 002'), asst('m2', MID)],
      'p/s3.jsonl': [custom('Version 1234 notes'), asst('m3', MID)],
    },
    items: { '001 - Alpha': [], '002 - Beta': [] },
  }));
  assert.equal(byId(r, 's1').item, '002 - Beta');
  assert.equal(byId(r, 's2').item, 'unassigned');
  assert.equal(byId(r, 's3').item, 'unassigned');
});

test('S4.f items add up to the totals', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'p/s1.jsonl': [asst('m1', MID, { input: 5 })],
      'p/s2.jsonl': [custom('about 002'), asst('m2', MID, { input: 7 }), asst('m3', MID, { input: 11 })],
      'p/s3.jsonl': [asst('m4', MID, { input: 13 })],
    },
    items: { '001 - Alpha': [sessionRow('s1', MID)], '002 - Beta': [] },
  }));
  assert.deepEqual(Object.keys(r.byItem).sort(), ['001 - Alpha', '002 - Beta', 'unassigned']);
  assert.equal(sum(r.byItem, (g) => g.tokens.total), r.totals.tokens.total);
  assert.equal(sum(r.byItem, (g) => g.responses), r.totals.responses);
  assert.equal(sum(r.byItem, (g) => g.sessions), r.sessions.length);
  assert.equal(r.byItem['002 - Beta'].responses, 2);
});

// A user line as the transcripts write it; `extra` adds fields such as origin or isMeta.
const brief = (ts, content, extra = {}) => JSON.stringify({ type: 'user', timestamp: ts, message: { content }, ...extra });
const BEFORE = '2026-12-01T00:00:00Z';
const expectItem = (r, id, item, attribution) => {
  assert.equal(byId(r, id).item, item);
  assert.equal(byId(r, id).attribution, attribution);
};

test('S4.h a brief marker beats an earlier ledger row', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [brief(MID, 'Kaizen task: 002 T1\nwork on it'), asst('m1', MID)] },
    items: { '001 - Alpha': [sessionRow('s1', '2026-12-09T10:00:00Z')], '002 - Beta': [] },
  }));
  expectItem(r, 's1', '002 - Beta', 'marker');
});

test('S4.i a marker only in a later user line does not count', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [brief(MID, 'hello'), brief(at(60), 'Kaizen task: 002 T1'), asst('m1', at(120))] },
    items: { '001 - Alpha': [sessionRow('s1', MID)], '002 - Beta': [] },
  }));
  expectItem(r, 's1', '001 - Alpha', 'ledger');
});

test('S4.j a marker inside a harness block or a malformed marker leaves the ledger rule', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'p/s1.jsonl': [brief(MID, '<system-reminder>\nKaizen task: 002 T1\n</system-reminder>\nhello'), asst('m1', MID)],
      'p/s2.jsonl': [brief(MID, 'Kaizen task: 002 two words'), asst('m2', MID)],
    },
    items: { '001 - Alpha': [sessionRow('s1', MID), sessionRow('s2', MID)], '002 - Beta': [] },
  }));
  expectItem(r, 's1', '001 - Alpha', 'ledger');
  expectItem(r, 's2', '001 - Alpha', 'ledger');
});

test('S4.k a marker id with no folder falls through to ledger, cwd and title', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'p/s1.jsonl': [brief(MID, 'Kaizen task: 099 T1'), asst('m1', MID)],
      'p/s2.jsonl': [cwdLine(drive('D', '/', 'work', '002 - Beta', 'x')), brief(MID, 'Kaizen task: 099 T1'), asst('m2', MID)],
      'p/s3.jsonl': [custom('about 002'), brief(MID, 'Kaizen task: 099 T1'), asst('m3', MID)],
    },
    items: { '001 - Alpha': [sessionRow('s1', MID)], '002 - Beta': [] },
  }));
  expectItem(r, 's1', '001 - Alpha', 'ledger');
  expectItem(r, 's2', '002 - Beta', 'cwd');
  expectItem(r, 's3', '002 - Beta', 'title');
});

test('S4.l with several markers the first whose id has a folder wins', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [brief(MID, 'Kaizen task: 099 T0\nKaizen task: 002 T1\nKaizen task: 001 T2'), asst('m1', MID)] },
    items: { '001 - Alpha': [], '002 - Beta': [] },
  }));
  expectItem(r, 's1', '002 - Beta', 'marker');
});

test('S4.m a brief line with no origin field and text blocks still counts', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [brief(MID, [{ type: 'text', text: 'Kaizen task: 002 T1\nwork' }, { type: 'text', text: 'more' }]), asst('m1', MID)] },
    items: { '001 - Alpha': [sessionRow('s1', MID)], '002 - Beta': [] },
  }));
  expectItem(r, 's1', '002 - Beta', 'marker');
});

test('S4.n a brief line with a non-human origin still counts', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [brief(MID, 'Kaizen task: 002 T1', { origin: { kind: 'task-notification' } }), asst('m1', MID)] },
    items: { '001 - Alpha': [sessionRow('s1', MID)], '002 - Beta': [] },
  }));
  expectItem(r, 's1', '002 - Beta', 'marker');
});

test('S4.o a meta line and a tool result before the brief are skipped', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'p/s1.jsonl': [
        brief(MID, 'Kaizen task: 001 T1', { isMeta: true }),
        brief(MID, [{ type: 'tool_result', tool_use_id: 'x', text: 'Kaizen task: 001 T1' }]),
        brief(MID, 'Kaizen task: 002 T1'),
        asst('m1', MID),
      ],
    },
    items: { '001 - Alpha': [], '002 - Beta': [] },
  }));
  expectItem(r, 's1', '002 - Beta', 'marker');
});

test('S4.p a brief line before the window still counts when the session is active inside it', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [brief(BEFORE, 'Kaizen task: 002 T1'), asst('m1', MID)] },
    items: { '001 - Alpha': [sessionRow('s1', MID)], '002 - Beta': [] },
  }));
  expectItem(r, 's1', '002 - Beta', 'marker');
});

test('S4.q a marker id whose folder is under items-resolved resolves to that folder', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [brief(MID, 'Kaizen task: 005 T1'), asst('m1', MID)] },
    items: { '001 - Alpha': [sessionRow('s1', MID)], 'items-resolved/005 - Done': [] },
  }));
  expectItem(r, 's1', '005 - Done', 'marker');
});

test('S4.r an array brief puts each text block on its own line', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [brief(MID, [{ type: 'text', text: 'intro' }, { type: 'text', text: 'Kaizen task: 002 T1' }]), asst('m1', MID)] },
    items: { '001 - Alpha': [sessionRow('s1', '2026-12-09T10:00:00Z')], '002 - Beta': [] },
  }));
  expectItem(r, 's1', '002 - Beta', 'marker');
});

test('S4.s a slash-command line is not the brief', async (t) => {
  const r = await week(fixture(t, {
    files: {
      'p/s1.jsonl': [
        brief(MID, '<command-name>/clear</command-name>\n<command-message>clear</command-message>'),
        brief(MID, '  <command-message>x</command-message>'),
        brief(MID, 'Kaizen task: 002 T1'),
        asst('m1', MID),
      ],
    },
    items: { '001 - Alpha': [sessionRow('s1', '2026-12-09T10:00:00Z')], '002 - Beta': [] },
  }));
  expectItem(r, 's1', '002 - Beta', 'marker');
});

const BOTH = { '000 - Factory': [sessionRow('s1', '2026-12-09T10:00:00Z')], '005 - Flood': [sessionRow('s1', '2026-12-09T10:00:01Z')] };
const notesOf = (r, notes) => {
  const md = renderWeek({ ...r, notes, sources: { ...r.sources, command: null } });
  return md.slice(md.indexOf('## Notes'), md.indexOf('## Sources'));
};

test('S4.t a title that starts with an item number beats a ledger tag for another item', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [custom('005 · M10c · front pieces'), asst('m1', MID, { input: 9 })] },
    items: BOTH,
  }));
  expectItem(r, 's1', '005 - Flood', 'title');
  assert.equal(r.byItem['005 - Flood'].tokens.total, 9);
  assert.equal(r.byItem['000 - Factory'], undefined);
  assert.deepEqual(r.titleConflicts, [{ session: 's1', ledgerItem: '000 - Factory', titleItem: '005 - Flood' }]);
});

test('S4.x a worker marker before the item number is skipped', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [custom('🤖 005 · M10c · front pieces'), asst('m1', MID)] },
    items: BOTH,
  }));
  expectItem(r, 's1', '005 - Flood', 'title');
  assert.deepEqual(r.titleConflicts, [{ session: 's1', ledgerItem: '000 - Factory', titleItem: '005 - Flood' }]);
});

test('S4.y a hub marker before the item number is skipped', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [custom('🧠 005 - front pieces'), asst('m1', MID)] },
    items: BOTH,
  }));
  expectItem(r, 's1', '005 - Flood', 'title');
  assert.deepEqual(r.titleConflicts, [{ session: 's1', ledgerItem: '000 - Factory', titleItem: '005 - Flood' }]);
});

test('S4.z another emoji, a repeated marker, or a marker without exactly one space, does not state an item', async (t) => {
  for (const title of ['🎉 005 · front pieces', '🤖005 · front pieces', '🧠 🤖 005 · front pieces', '🤖  005 · front pieces', '🤖\t005 · front pieces']) {
    const r = await week(fixture(t, { files: { 'p/s1.jsonl': [custom(title), asst('m1', MID)] }, items: { '000 - Factory': BOTH['000 - Factory'], '005 - Flood': [] } }));
    expectItem(r, 's1', '000 - Factory', 'ledger');
    assert.deepEqual(r.titleConflicts, []);
  }
});

test('S4.u the conflict is printed under Notes, after any notes text', async (t) => {
  const r = await week(fixture(t, { files: { 'p/s1.jsonl': [ai('005 - front pieces'), asst('m1', MID)] }, items: BOTH }));
  expectItem(r, 's1', '005 - Flood', 'title');
  const line = '- title conflict: session s1 is titled for 005 - Flood, the ledger says 000 - Factory; the title wins';
  assert.ok(notesOf(r, null).includes(line));
  assert.ok(!notesOf(r, null).includes('(none)'));
  const both = notesOf(r, 'hand written');
  assert.ok(both.indexOf('hand written') >= 0 && both.indexOf('hand written') < both.indexOf(line));
});

test('S4.v without the title shape, or without a ledger conflict, the order of rules is unchanged', async (t) => {
  const ledgered = ['same', 'bare', 'late', 'nofolder', 'custom', 'marked'];
  const r = await week(fixture(t, {
    files: {
      'p/same.jsonl': [custom('000 · factory work'), asst('m1', MID)],
      'p/bare.jsonl': [custom('005 front pieces'), asst('m2', MID)],
      'p/late.jsonl': [custom('fix 005 · front'), asst('m3', MID)],
      'p/nofolder.jsonl': [custom('099 · gone'), asst('m4', MID)],
      'p/custom.jsonl': [ai('005 · old ai title'), custom('plain name'), asst('m5', MID)],
      'p/marked.jsonl': [brief(MID, 'Kaizen task: 000 T1'), custom('005 · front'), asst('m6', MID)],
      'p/noledger.jsonl': [cwdLine(drive('D', '/', 'work', '000 - Factory')), custom('005 · front'), asst('m7', MID)],
    },
    items: { '000 - Factory': ledgered.map((id) => sessionRow(id, MID)), '005 - Flood': [] },
  }));
  for (const id of ['same', 'bare', 'late', 'nofolder', 'custom']) expectItem(r, id, '000 - Factory', 'ledger');
  expectItem(r, 'marked', '000 - Factory', 'marker');
  expectItem(r, 'noledger', '000 - Factory', 'cwd');
  assert.deepEqual(r.titleConflicts, []);
  assert.match(notesOf(r, null), /^\(none\)$/m);
});

test('S4.w a title number that two folders share does not override the ledger and is called ambiguous', async (t) => {
  const r = await week(fixture(t, {
    files: { 'p/s1.jsonl': [custom('005 · x'), asst('m1', MID)], 'p/s2.jsonl': [ai('005 - y'), asst('m2', MID)] },
    items: { '000 - Factory': [sessionRow('s1', MID)], '005 - Flood': [], '005 - Old': [sessionRow('s2', MID)] },
  }));
  expectItem(r, 's1', '000 - Factory', 'ledger');
  expectItem(r, 's2', '005 - Old', 'ledger');
  assert.deepEqual(r.titleConflicts, [
    { session: 's1', ledgerItem: '000 - Factory', ambiguous: '005' },
    { session: 's2', ledgerItem: '005 - Old', ambiguous: '005' },
  ]);
  const line = '- title conflict: session s2 is titled for item 005, a number that more than one item folder carries (ambiguous); the ledger item 005 - Old stays';
  assert.ok(notesOf(r, null).includes(line), notesOf(r, null));
});

// One session with the given title and a ledger row in 000 - Factory, plus a later one in 005 - Flood when `both`.
const ROWS_000 = { '000 - Factory': BOTH['000 - Factory'], '005 - Flood': [] };
const titled = async (t, title, items = BOTH, lines = [custom(title)]) => week(fixture(t, { files: { 'p/s1.jsonl': [...lines, asst('m1', MID)] }, items }));
const assertMoves = async (t, title, items) => {
  const r = await titled(t, title, items);
  expectItem(r, 's1', '005 - Flood', 'title');
  assert.deepEqual(r.titleConflicts, [{ session: 's1', ledgerItem: '000 - Factory', titleItem: '005 - Flood' }], title);
};
const assertStays = async (t, title, items) => {
  const r = await titled(t, title, items);
  expectItem(r, 's1', '000 - Factory', 'ledger');
  assert.deepEqual(r.titleConflicts, [], title);
};

test('title mention: a title that names one item moves the session there when it has a ledger row in it', async (t) => {
  for (const title of ['🧠 Sub Hub Flood', 'Diseño del chat Flood, T2', '🧠 005 T1 · Panel Inicio: hub, una tarea a la vez', 'Hub avatar showman, 005 Flood (T3 a T4)', 'sub hub FLOOD']) {
    await assertMoves(t, title);
  }
});

test('title mention: without a row in that item only the number followed by the name moves the session', async (t) => {
  for (const title of ['🧠 Panel Inicio T1, 005 Flood', 'Panel Inicio, 005 - Flood', 'panel (005 flood)']) await assertMoves(t, title, ROWS_000);
  for (const title of ['fix 005 · front', '🧠 Sub Hub Flood', 'Flood 005', '005 T1 flood', 'T005 Flood', 'v 005 Floods']) await assertStays(t, title, ROWS_000);
});

test('title mention: a title that names both items keeps the ledger item', async (t) => {
  for (const title of ['Factory y Flood', '000 y 005', 'Factory, 005 Flood']) await assertStays(t, title);
});

test('title mention: a letter or digit next to the name or the number breaks the mention', async (t) => {
  for (const title of ['Floods', 'Floodé notes', 'éFlood', 'Flood2', '2Flood', 'T005', '0050', 'é005']) await assertStays(t, title);
});

test('title mention: the AI title is read when there is no custom one, and a custom title hides it', async (t) => {
  const fromAi = await titled(t, '', BOTH, [ai('Sub Hub Flood')]);
  expectItem(fromAi, 's1', '005 - Flood', 'title');
  const hidden = await titled(t, '', BOTH, [ai('Sub Hub Flood'), custom('plain name')]);
  expectItem(hidden, 's1', '000 - Factory', 'ledger');
});

test('title mention: a moved session is listed under Notes like any title conflict', async (t) => {
  const r = await titled(t, '🧠 Sub Hub Flood');
  assert.ok(notesOf(r, null).includes('- title conflict: session s1 is titled for 005 - Flood, the ledger says 000 - Factory; the title wins'), notesOf(r, null));
});

test('title mention: a name of several words is matched as one phrase', async (t) => {
  const items = { '000 - Factory': BOTH['000 - Factory'], '005 - Flood Rater (v2)': [sessionRow('s1', MID)] };
  const r = await titled(t, 'hub del flood rater (v2)', items);
  expectItem(r, 's1', '005 - Flood Rater (v2)', 'title');
  await assertStays(t, 'flood and rater (v2)', items);
});

test('title mention: a number that two folders share never wins and leaves no note', async (t) => {
  const items = { ...BOTH, '005 - Old': [sessionRow('s1', MID)] };
  for (const title of ['🧠 005 T1 · Panel', 'hub, 005 Flood', '005 y Factory']) await assertStays(t, title, items);
});

test('title mention: without a ledger row an item name in the title changes nothing', async (t) => {
  const r = await titled(t, 'Sub Hub Flood', { '000 - Factory': [], '005 - Flood': [] });
  expectItem(r, 's1', 'unassigned', 'unassigned');
  assert.deepEqual(r.titleConflicts, []);
});

// One session with the title and a ledger row in each item of `rows`; the first of them is the earliest.
const sessionIn = async (t, title, folders, rows) => week(fixture(t, {
  files: { 'p/s1.jsonl': [custom(title), asst('m1', MID)] },
  items: Object.fromEntries(folders.map((f) => [f, rows.includes(f) ? [sessionRow('s1', `2026-12-09T10:00:0${rows.indexOf(f)}Z`)] : []])),
}));
const NESTED = ['000 - Factory', '014 - Factory Hub Viewer'];

test('title mention: a folder name inside a longer matched one is not a mention of its own', async (t) => {
  expectItem(await sessionIn(t, 'Sub Hub Factory Hub Viewer', NESTED, NESTED), 's1', '014 - Factory Hub Viewer', 'title');
  expectItem(await sessionIn(t, 'Panel T3, 014 Factory Hub Viewer', NESTED, ['000 - Factory']), 's1', '014 - Factory Hub Viewer', 'title');
  expectItem(await sessionIn(t, 'Factory and Factory Hub Viewer', NESTED, NESTED), 's1', '000 - Factory', 'ledger');
  expectItem(await sessionIn(t, 'Factory Hub Viewer, then factory', NESTED, NESTED), 's1', '000 - Factory', 'ledger');
  const own = await sessionIn(t, 'Sub Hub Factory Hub Viewer', NESTED, ['014 - Factory Hub Viewer', '000 - Factory']);
  expectItem(own, 's1', '014 - Factory Hub Viewer', 'ledger');
  assert.deepEqual(own.titleConflicts, []);
});

test('title mention: a title and a folder name match across Unicode forms, and the item keeps the folder spelling', async (t) => {
  const composed = 'Caf\u00e9';
  const decomposed = 'Cafe\u0301';
  for (const [folder, written] of [[composed, decomposed], [decomposed, composed]]) {
    const item = `005 - ${folder}`;
    const items = ['000 - Factory', item];
    expectItem(await sessionIn(t, `Sub Hub ${written}`, items, items), 's1', item, 'title');
    expectItem(await sessionIn(t, `Panel, 005 ${written}`, items, ['000 - Factory']), 's1', item, 'title');
  }
});
