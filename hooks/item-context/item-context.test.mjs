import { test, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'item-context.mjs');
let base, rootDir, tmpDir, hub17;

// itemsRoot: undefined -> the fixture root; null -> variable not set.
const run = (input, session = 's1', itemsRoot) => {
  const env = { ...process.env, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir };
  delete env.KAIZEN_ITEMS_ROOT;
  if (itemsRoot !== null) env.KAIZEN_ITEMS_ROOT = itemsRoot ?? rootDir;
  return spawnSync(process.execPath, [script], {
    input: typeof input === 'string' ? input : JSON.stringify({ session_id: session, prompt: input.prompt }),
    env,
    encoding: 'utf8',
  });
};
const ctx = (r) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;

before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'item-context-test-'));
  rootDir = path.join(base, 'items');
  tmpDir = path.join(base, 'tmp');
  fs.mkdirSync(tmpDir);
  const item = path.join(rootDir, '001 - Alpha Service');
  fs.mkdirSync(path.join(item, 'handoffs'), { recursive: true });
  fs.mkdirSync(path.join(item, 'odd', 'tasks'), { recursive: true });
  for (const [dir, heading] of [['002 - Multilanguage', '## Current state'], ['003 - Gamma Tool', '## Resume']]) {
    fs.mkdirSync(path.join(rootDir, dir));
    fs.writeFileSync(path.join(rootDir, dir, '00-README.md'), `# T\r\n${heading}\r\nHEADINGMARK\r\n## Other\r\nNEXTSECTION\r\n`);
  }
  // Folders that are not items: names that look like items one level deeper must never match.
  for (const dir of ['items-resolved/090 - Old Done', '_tools/091 - Helper Tool', '_owner/092 - Owner Notes']) {
    fs.mkdirSync(path.join(rootDir, dir), { recursive: true });
    fs.writeFileSync(path.join(rootDir, dir, '00-README.md'), '# T\r\n## Current state\r\nDEEPMARK\r\n');
  }
  fs.writeFileSync(path.join(item, 'handoffs', 'HUB-2026-11-16.md'), 'HUBMARK-16\r\n');
  hub17 = path.join(item, 'handoffs', 'HUB-2026-11-17.md');
  fs.writeFileSync(hub17, 'HUBMARK-17\r\n');
  fs.writeFileSync(
    path.join(item, '00-README.md'),
    '# Title\r\n## Estado actual (keep current)\r\nSTATUSMARK\r\n## Otra seccion\r\nNEXTSECTION\r\n',
  );
  const logs = [1, 2, 3, 4, 5, 6, 7].map((n) => `- **L${n}** entry ${n}`);
  fs.writeFileSync(path.join(item, 'odd', 'tasks', 'feat.md'), ['# Feat', '## Log', ...logs].join('\r\n') + '\r\n');
  // Task files with fewer log lines, one sorting before and one after feat.md: the file with most log lines must win.
  fs.writeFileSync(path.join(item, 'odd', 'tasks', 'aaa.md'), '## Log\r\n- **L1** AAAMARK\r\n- **L2** AAAMARK\r\n');
  fs.writeFileSync(path.join(item, 'odd', 'tasks', 'zzz.md'), '## Log\r\n- **L1** ZZZMARK\r\n- **L2** ZZZMARK\r\n');

  const mk = (dir, files = {}) => {
    fs.mkdirSync(path.join(rootDir, dir), { recursive: true });
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(rootDir, dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(rootDir, dir, rel), text);
    }
  };
  // Size caps: a hub of 5000 chars, a state section of 3000 chars, and everything at once.
  mk('004 - Hub Cap', { 'handoffs/HUB-2026-01-01.md': 'H'.repeat(5000) });
  mk('005 - State Cap', { '00-README.md': `# T\r\n## Current state\r\n${'S'.repeat(3000)}\r\n` });
  mk('006 - Item Cap', {
    'handoffs/HUB-2026-01-01.md': 'H'.repeat(5000),
    '00-README.md': `# T\r\n## Current state\r\n${'S'.repeat(3000)}\r\n`,
    'odd/tasks/t.md': [1, 2, 3, 4, 5].map((n) => `- **L${n}** ${'L'.repeat(900)}`).join('\r\n') + '\r\n',
  });
  // A name that is also a common fragment of other words.
  mk('007 - API', { '00-README.md': '# T\r\n## Current state\r\nAPIMARK\r\n' });
  // Folders that point outside the items root.
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(outside, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'HUB-2026-12-31.md'), 'OUTHUB\r\n');
  fs.writeFileSync(path.join(outside, 'tasks', 'x.md'), '- **L1** OUTLOG\r\n');
  mk('008 - Junction Item', { '00-README.md': '# T\r\n## Current state\r\nJUNCTIONSTATE\r\n' });
  fs.mkdirSync(path.join(rootDir, '008 - Junction Item', 'odd'));
  fs.symlinkSync(outside, path.join(rootDir, '008 - Junction Item', 'handoffs'), 'junction');
  fs.symlinkSync(path.join(outside, 'tasks'), path.join(rootDir, '008 - Junction Item', 'odd', 'tasks'), 'junction');
  // Read errors: handoffs is a file (ENOTDIR); 00-README.md is a folder (EISDIR).
  mk('009 - Error One', { handoffs: 'not a folder', '00-README.md': '# T\r\n## Current state\r\nERRONEMARK\r\n' });
  mk('010 - Error Two', { 'handoffs/HUB-2026-01-01.md': 'ERRTWOHUB\r\n', '00-README.md/.keep': '' });
  // Files over 5 MB.
  const big = (rel) => {
    mk('011 - Big Files', { [rel]: '' });
    fs.truncateSync(path.join(rootDir, '011 - Big Files', rel), 5 * 1024 * 1024 + 1);
  };
  for (const rel of ['handoffs/HUB-2026-01-01.md', '00-README.md', 'odd/tasks/t.md']) big(rel);
  // Session capture: a plain item, and one whose ledger cannot be written (a folder where the file should be).
  mk('012 - Capture Item', { '00-README.md': '# T\r\n## Current state\r\nCAPTUREMARK\r\n' });
  mk('013 - Locked Ledger', { '00-README.md': '# T\r\n## Current state\r\nLOCKEDMARK\r\n' });
  fs.mkdirSync(path.join(rootDir, '013 - Locked Ledger', 'metrics', 'ledger.jsonl'), { recursive: true });
});

after(() => fs.rmSync(base, { recursive: true, force: true }));

test('a) no item in prompt -> no output', () => {
  const r = run({ prompt: 'hello, what time is it' });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('b) item id -> latest hub, status section, last 5 logs, source of truth', () => {
  const r = run({ prompt: 'let us continue with 001' });
  assert.strictEqual(r.status, 0);
  const text = ctx(r);
  assert.match(text, /^## Item 001 - Alpha Service — auto context \(item-context hook\)/);
  assert.ok(text.includes(`Source of truth: ${rootDir.replace(/\\/g, '/')}/001 - Alpha Service.`));
  assert.ok(text.includes('HUBMARK-17') && !text.includes('HUBMARK-16'));
  assert.ok(text.includes('STATUSMARK') && !text.includes('NEXTSECTION'));
  for (const n of [3, 4, 5, 6, 7]) assert.ok(text.includes(`- **L${n}**`));
  assert.ok(!text.includes('- **L2**'));
  assert.ok(text.includes('For more: mem_search "001" in Engram'));
  assert.ok(text.includes('odd/tasks/feat.md'));
});

test('c) same session, same prompt -> no output', () => {
  const r = run({ prompt: 'let us continue with 001' });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('d) changed file -> re-injected with updated prefix', () => {
  fs.writeFileSync(hub17, 'HUBMARK-17 changed\r\n');
  const r = run({ prompt: 'let us continue with 001' });
  assert.ok(ctx(r).startsWith('(updated since last injection) ## Item 001'));
  assert.strictEqual(run({ prompt: 'let us continue with 001' }).stdout, '', 'unchanged again -> silent');
});

test('e) similar numbers do not match', () => {
  assert.strictEqual(run({ prompt: 'item 1023' }, 's2').stdout, '');
  assert.strictEqual(run({ prompt: 'version 0012' }, 's2').stdout, '');
});

test('f) name match -> context for 002, heading "Current state" accepted', () => {
  const text = ctx(run({ prompt: 'review multilanguage' }, 's3'));
  assert.ok(text.includes('## Item 002 - Multilanguage'));
  assert.ok(text.includes('HEADINGMARK') && !text.includes('NEXTSECTION'));
  assert.ok(text.includes('For more: mem_search "002"'));
  assert.ok(!text.includes('Item 001'));
});

test('g) heading "Resume" accepted', () => {
  const text = ctx(run({ prompt: 'open the gamma tool item' }, 's3'));
  assert.ok(text.includes('## Item 003 - Gamma Tool'));
  assert.ok(text.includes('HEADINGMARK') && !text.includes('NEXTSECTION'));
});

test('h) invalid stdin -> exit 0, no output', () => {
  const r = run('not json');
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('i) root not set -> exit 0, no output, no error', () => {
  const r = run({ prompt: 'continue with 001' }, 's4', null);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
  assert.strictEqual(r.stderr, '');
});

test('j) root missing on disk -> exit 0, no output', () => {
  const r = run({ prompt: 'continue with 001' }, 's5', path.join(base, 'does-not-exist'));
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('k) item-like names under items-resolved, _tools and _owner never match', () => {
  for (const prompt of ['090', 'old done', '091', 'helper tool', '092', 'owner notes', 'items-resolved']) {
    const r = run({ prompt }, 's6');
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stdout, '', prompt);
  }
});

const lines = (text) => text.split('\n');
const stderrLines = (r) => r.stderr.split('\n').filter(Boolean);

test('1) a folder that resolves outside the items root is skipped with one stderr line', () => {
  const r = run({ prompt: 'status of 008' }, 'c1');
  assert.strictEqual(r.status, 0);
  const text = ctx(r);
  assert.ok(text.includes('JUNCTIONSTATE'));
  assert.ok(!text.includes('OUTHUB') && !text.includes('OUTLOG'));
  assert.deepStrictEqual(stderrLines(r), [
    'item-context: skipped 008 - Junction Item/handoffs: outside the items root',
    'item-context: skipped 008 - Junction Item/odd/tasks: outside the items root',
  ]);
});

test('2) a name matches only as a whole phrase', () => {
  assert.strictEqual(run({ prompt: 'recapitalize the plan' }, 'n0').stdout, '');
  assert.strictEqual(run({ prompt: 'rapid-fire' }, 'n0').stdout, '');
  ['the API item', 'api,', '(API)', 'API'].forEach((prompt, i) => {
    assert.ok(ctx(run({ prompt }, `n${i + 1}`)).includes('## Item 007 - API'), prompt);
  });
});

test('4) a hub, readme or task file over 5 MB is skipped with one stderr line', () => {
  const r = run({ prompt: 'status of 011' }, 'z1');
  assert.strictEqual(r.status, 0);
  assert.deepStrictEqual(stderrLines(r).sort(), [
    'item-context: skipped 011 - Big Files/00-README.md: larger than 5 MB',
    'item-context: skipped 011 - Big Files/handoffs/HUB-2026-01-01.md: larger than 5 MB',
    'item-context: skipped 011 - Big Files/odd/tasks/t.md: larger than 5 MB',
  ]);
  assert.ok(ctx(r).startsWith('## Item 011 - Big Files'));
});

test('5) writing the state prunes state files older than 7 days and keeps the recent ones', () => {
  const dir = path.join(tmpDir, 'claude-item-context');
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, 'old-session.json');
  const recent = path.join(dir, 'recent-session.json');
  fs.writeFileSync(old, '{}');
  fs.writeFileSync(recent, '{}');
  const eightDays = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  fs.utimesSync(old, eightDays, eightDays);
  assert.ok(ctx(run({ prompt: 'status of 001' }, 'p1')));
  assert.ok(!fs.existsSync(old), 'old state removed');
  assert.ok(fs.existsSync(recent), 'recent state kept');
  assert.ok(fs.existsSync(path.join(dir, 'p1.json')), 'own state kept');
});

test('6) every cut stays within its cap, marker included', () => {
  const hub = lines(ctx(run({ prompt: 'status of 004' }, 'k1')));
  assert.strictEqual(hub[3].length, 4000);
  assert.ok(hub[3].endsWith('…[truncated]'));

  const state = lines(ctx(run({ prompt: 'status of 005' }, 'k2')));
  assert.strictEqual(state[2].length + 1 + state[3].length, 2000);
  assert.ok(state[3].endsWith('…[truncated]'));

  const item = ctx(run({ prompt: 'status of 006' }, 'k3'));
  assert.strictEqual(item.length, 8000);
  assert.ok(item.endsWith('…[truncated]'));

  const logs = lines(ctx(run({ prompt: 'status of 006' }, 'k4'))).filter((l) => l.startsWith('- **L'));
  assert.ok(logs.length > 0 && logs.every((l) => l.length <= 600), 'log lines within 600');
});

test('7) the task file with most log lines wins, whatever the file order', () => {
  const text = ctx(run({ prompt: 'status of 001' }, 'w1'));
  assert.ok(text.includes('entry 7') && text.includes('odd/tasks/feat.md'));
  assert.ok(!text.includes('AAAMARK') && !text.includes('ZZZMARK'));
});

test('8) a read error other than a missing file is reported and skips only that part', () => {
  const r = run({ prompt: 'status of 009 and 010' }, 'e1');
  assert.strictEqual(r.status, 0);
  const text = ctx(r);
  assert.ok(text.includes('ERRONEMARK'), 'readme of 009 still injected');
  assert.ok(text.includes('ERRTWOHUB'), 'hub of 010 still injected');
  assert.deepStrictEqual(stderrLines(r).sort(), [
    'item-context: cannot read 009 - Error One/handoffs: ENOTDIR',
    'item-context: cannot read 010 - Error Two/00-README.md: EISDIR',
  ]);
});

test('9) a missing handoffs folder, readme or tasks folder is silent', () => {
  const r = run({ prompt: 'status of 002' }, 'q1');
  assert.ok(ctx(r).includes('HEADINGMARK'));
  assert.strictEqual(r.stderr, '');
});

test('10) root that is a file or an empty string -> exit 0, no output, no error', () => {
  const file = path.join(base, 'a-file');
  fs.writeFileSync(file, 'x');
  for (const root of [file, '']) {
    const r = run({ prompt: 'continue with 001' }, 'r1', root);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stdout, '');
    assert.strictEqual(r.stderr, '');
  }
});

const ledgerRows = (dir) => {
  const file = path.join(rootDir, dir, 'metrics', 'ledger.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

test('first prompt naming an item appends one session row', () => {
  const r = run({ prompt: 'status of 012' }, 'cap1');
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr, '');
  assert.ok(ctx(r).includes('CAPTUREMARK'));
  const rows = ledgerRows('012 - Capture Item');
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].kind, 'session');
  assert.strictEqual(rows[0].id, 'cap1');
});

test('second prompt same session appends nothing', () => {
  const r = run({ prompt: 'status of 012' }, 'cap1');
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '', 'context unchanged -> silent');
  assert.strictEqual(r.stderr, '');
  assert.strictEqual(ledgerRows('012 - Capture Item').length, 1);
});

test('another session naming the same item appends its own row', () => {
  assert.strictEqual(run({ prompt: 'status of 012' }, 'cap2').status, 0);
  assert.deepStrictEqual(ledgerRows('012 - Capture Item').map((x) => x.id), ['cap1', 'cap2']);
});

test('no session id writes nothing', () => {
  const before = ledgerRows('012 - Capture Item').length;
  const r = run(JSON.stringify({ prompt: 'status of 012' }));
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr, '');
  assert.strictEqual(ledgerRows('012 - Capture Item').length, before);
});

test('missing item folder writes nothing', () => {
  const listing = fs.readdirSync(rootDir).sort();
  const r = run({ prompt: 'status of 099' }, 'cap3');
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
  assert.strictEqual(r.stderr, '');
  assert.deepStrictEqual(fs.readdirSync(rootDir).sort(), listing);
});

test('a recorded session does not wait for a held lock', () => {
  const dir = path.join(rootDir, '014 - Held Lock', 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, '014 - Held Lock', '00-README.md'), '# T\r\n## Current state\r\nHELDMARK\r\n');
  const row = JSON.stringify({ kind: 'session', time: new Date().toISOString(), id: 'cap5' });
  fs.writeFileSync(path.join(dir, 'ledger.jsonl'), row + '\n');
  fs.writeFileSync(path.join(dir, 'ledger.lock'), '');
  const t0 = Date.now();
  const r = run({ prompt: 'status of 014' }, 'cap5');
  assert.ok(Date.now() - t0 < 1000, 'finished without waiting for the lock');
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr, '');
  assert.ok(ctx(r).includes('HELDMARK'));
  assert.strictEqual(ledgerRows('014 - Held Lock').length, 1);
});

test('a metrics link outside the item writes nothing', () => {
  const item = path.join(rootDir, '015 - Linked Metrics');
  const target = path.join(base, 'elsewhere');
  fs.mkdirSync(item);
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(item, '00-README.md'), '# T\r\n## Current state\r\nLINKMARK\r\n');
  fs.symlinkSync(target, path.join(item, 'metrics'), 'junction');
  const r = run({ prompt: 'status of 015' }, 'cap6');
  assert.strictEqual(r.status, 0);
  assert.ok(ctx(r).includes('LINKMARK'));
  assert.deepStrictEqual(stderrLines(r), ['item-context: session capture failed: ledger path outside the item folder']);
  assert.deepStrictEqual(fs.readdirSync(target), []);
});

test('unwritable ledger: prompt context still returned, one stderr line, exit 0', () => {
  const r = run({ prompt: 'status of 013' }, 'cap4');
  assert.strictEqual(r.status, 0);
  assert.ok(ctx(r).includes('LOCKEDMARK'));
  const err = stderrLines(r);
  assert.strictEqual(err.length, 1);
  assert.ok(err[0].startsWith('item-context: session capture failed:'), err[0]);
});

// Task marker: the first line of a rolled-over session's brief tags that session's main thread.
const markerItem = (n, name) => {
  const dir = path.join(rootDir, `${n} - ${name}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '00-README.md'), '# T\r\n## Current state\r\nMARKERMARK\r\n');
  return dir.slice(rootDir.length + 1);
};
const tags = (dir) => ledgerRows(dir).filter((x) => x.kind === 'tag');

test('MT.a marker line for the named item records one tag row for the session', () => {
  const dir = markerItem('016', 'Marker Item');
  const r = run({ prompt: 'Kaizen task: 016 T1\nwork on item 016' }, 'mt1');
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr, '');
  const [row, ...rest] = tags(dir);
  assert.deepStrictEqual(rest, []);
  assert.deepStrictEqual({ agent: row.agent, task: row.task, round: row.round }, { agent: 'mt1', task: 'T1', round: 1 });
});

test('MT.b a second prompt in the same session adds no second tag', () => {
  const dir = markerItem('019', 'Marker Item');
  assert.strictEqual(run({ prompt: 'Kaizen task: 019 T2\nstatus of 019' }, 'mt1').status, 0);
  assert.strictEqual(run({ prompt: 'Kaizen task: 019 T1\nstatus of 019 again' }, 'mt1').stderr, '');
  assert.deepStrictEqual(tags(dir).map((x) => [x.agent, x.task]), [['mt1', 'T2']]);
});

test('MT.c another item id, a malformed task or no session id records no tag', () => {
  const dir = markerItem('020', 'Marker Item');
  const other = markerItem('021', 'Other Marker');
  assert.strictEqual(run({ prompt: 'Kaizen task: 021 T1\nstatus of 020 and 021' }, 'mtc9').stderr, '');
  assert.deepStrictEqual(tags(dir), [], 'the marker names item 021 only');
  assert.deepStrictEqual(tags(other).map((x) => x.agent), ['mtc9']);
  const prompts = ['Kaizen task: 099 T1\nstatus of 020', 'Kaizen task: 020 -bad\nstatus of 020', 'Kaizen task: 020 two words\nstatus of 020', 'Kaizen task: 020\nstatus of 020', 'see Kaizen task: 020 T1 in 020'];
  prompts.forEach((prompt, i) => assert.strictEqual(run({ prompt }, `mtc${i}`).stderr, '', prompt));
  assert.strictEqual(run(JSON.stringify({ prompt: 'Kaizen task: 020 T1\nstatus of 020' })).stderr, '');
  assert.deepStrictEqual(tags(dir), []);
});

test('MT.d the session row is still written as before and the context is unchanged', () => {
  const dir = markerItem('018', 'Marker Plain');
  const withMarker = ctx(run({ prompt: 'Kaizen task: 018 T1\nstatus of 018' }, 'mtd1'));
  const plain = ctx(run({ prompt: 'status of 018' }, 'mtd2'));
  assert.strictEqual(withMarker, plain);
  assert.deepStrictEqual(ledgerRows(dir).filter((x) => x.kind === 'session').map((x) => x.id), ['mtd1', 'mtd2']);
});

// Harness blocks: ids, names and markers quoted inside them never name an item.
const BLOCK_TAGS = ['system-reminder', 'side-sessions-event', 'cross-session-message', 'task-notification', 'teammate-message', 'ci-monitor-event', 'local-command-stdout'];
const qbItems = () => [markerItem('030', 'Zulu Alpha'), markerItem('031', 'Zulu Beta')];
const ledgerText = (dir) => {
  const file = path.join(rootDir, dir, 'metrics', 'ledger.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
};
// The prompt names nothing: no output and no ledger change in any QB item.
const assertSilent = (prompt, sid) => {
  const dirs = qbItems();
  const before = dirs.map(ledgerText);
  const r = run({ prompt }, sid);
  assert.strictEqual(r.status, 0, prompt);
  assert.strictEqual(r.stdout, '', prompt);
  assert.deepStrictEqual(dirs.map(ledgerText), before, prompt);
};
const sessionIds = (dir) => ledgerRows(dir).filter((x) => x.kind === 'session').map((x) => x.id);

test('QB.a an id, a name or an attribute inside any of the seven blocks names nothing', () => {
  let n = 0;
  for (const t of BLOCK_TAGS) {
    const prompts = [
      `hello <${t}>quoted 031</${t}> bye`,
      `hello <${t}>quoted Zulu Beta</${t}> bye`,
      `hello <${t} from-name="031 - Zulu Beta" from="local_x">body</${t}> bye`,
      `hello\n<${t}>\nline one\nsee 031 here\n</${t}>\nbye`,
    ];
    for (const prompt of prompts) assertSilent(prompt, `qba${n++}`);
  }
});

test('QB.b owner text naming one item plus a block quoting another injects the owner item only', () => {
  const [a, b] = qbItems();
  const before = ledgerText(b);
  const r = run({ prompt: 'work on 030\n<system-reminder>It reported: "see 031"</system-reminder>' }, 'qbb1');
  const text = ctx(r);
  assert.ok(text.includes('## Item 030') && !text.includes('Item 031'));
  assert.deepStrictEqual(sessionIds(a).filter((id) => id === 'qbb1'), ['qbb1']);
  assert.strictEqual(ledgerText(b), before);
});

test('QB.c a brief with a leading block and a marker names only the marker item', () => {
  const [a, b] = qbItems();
  const before = ledgerText(b);
  const prompt = '<system-reminder>\nLinked sessions now 031\n</system-reminder>\n\nBackground:\ncites 031 and Zulu Beta.\nKaizen task: 030 T1\nmore text';
  const text = ctx(run({ prompt }, 'qbc1'));
  assert.ok(text.includes('## Item 030') && !text.includes('Item 031'));
  assert.deepStrictEqual(sessionIds(a).filter((id) => id === 'qbc1'), ['qbc1']);
  assert.deepStrictEqual(tags(a).filter((x) => x.agent === 'qbc1').map((x) => x.task), ['T1']);
  assert.strictEqual(ledgerText(b), before);
});

test('QB.d a marker line inside a block records no tag, owner text outside still counts', () => {
  const [a] = qbItems();
  const r = run({ prompt: '<system-reminder>\nKaizen task: 030 T9\n</system-reminder>\nstatus of 030' }, 'qbd1');
  assert.ok(ctx(r).includes('## Item 030'));
  assert.deepStrictEqual(sessionIds(a).filter((id) => id === 'qbd1'), ['qbd1']);
  assert.deepStrictEqual(tags(a).filter((x) => x.agent === 'qbd1'), []);
});

test('QB.e text before an unclosed tag counts, text after it does not', () => {
  const [a, b] = qbItems();
  const before = ledgerText(b);
  const text = ctx(run({ prompt: 'status of 030\n<system-reminder>\nunfinished, see 031 and Zulu Beta' }, 'qbe1'));
  assert.ok(text.includes('## Item 030') && !text.includes('Item 031'));
  assert.deepStrictEqual(sessionIds(a).filter((id) => id === 'qbe1'), ['qbe1']);
  assert.strictEqual(ledgerText(b), before);
});

test('QB.f removing a block never joins the text around it', () => {
  assertSilent('0<system-reminder>x</system-reminder>31', 'qbf1');
  assertSilent('03<system-reminder>x</system-reminder>1', 'qbf2');
  assertSilent('Zulu <system-reminder>x</system-reminder>Beta', 'qbf3');
  const [a] = qbItems();
  const text = ctx(run({ prompt: '<system-reminder>x</system-reminder>Kaizen task: 030 T1' }, 'qbf4'));
  assert.ok(text.includes('## Item 030'));
  assert.deepStrictEqual(sessionIds(a).filter((id) => id === 'qbf4'), ['qbf4']);
  assert.deepStrictEqual(tags(a).filter((x) => x.agent === 'qbf4'), []);
});

test('QB.k an unclosed tag still separates a marker glued before it', () => {
  const [a, b] = qbItems();
  const sid = 'qbk1';
  const text = ctx(run({ prompt: 'status of 031\nKaizen task: 030 T1<system-reminder>unfinished' }, sid));
  assert.ok(text.includes('## Item 030') && text.includes('## Item 031'));
  assert.ok(sessionIds(a).includes(sid) && sessionIds(b).includes(sid));
  assert.deepStrictEqual(tags(a).concat(tags(b)).filter((x) => x.agent === sid), []);
});

test('QB.l the first marker naming an existing item scopes the prompt, whatever the order', () => {
  const [a, b] = qbItems();
  ['099 T0\nKaizen task: 030 T1', '030 T1\nKaizen task: 099 T0'].forEach((markers, i) => {
    const sid = `qbl${i}`;
    const beforeB = ledgerText(b);
    const text = ctx(run({ prompt: `Kaizen task: ${markers}\nstatus of 031` }, sid));
    assert.ok(text.includes('## Item 030') && !text.includes('Item 031'), markers);
    assert.ok(sessionIds(a).includes(sid), markers);
    assert.deepStrictEqual(tags(a).filter((x) => x.agent === sid).map((x) => x.task), ['T1'], markers);
    assert.strictEqual(ledgerText(b), beforeB, markers);
  });
});

test('QB.g a typed opening tag hides everything after it', () => {
  assertSilent('please explain the <system-reminder> tag, see 031 and Zulu Beta', 'qbg1');
});

test('QB.h a 2 MB prompt with 5000 blocks and an unclosed tag is handled in under 2 s', () => {
  const block = `<system-reminder>${'x'.repeat(380)} 031 Zulu Beta</system-reminder>\n`;
  const prompt = block.repeat(5000) + '<system-reminder>\n' + 'y'.repeat(1000) + ' 031';
  assert.ok(prompt.length > 2_000_000);
  const t0 = Date.now();
  assertSilent(prompt, 'qbh1');
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

test('QB.i a look-alike tag strips nothing', () => {
  const [a] = qbItems();
  const lookalikes = ['system-reminderX', 'SYSTEM-REMINDER'];
  lookalikes.forEach((t, i) => {
    const sid = `qbi${i}`;
    const r = run({ prompt: `<${t}>030</${t}>` }, sid);
    assert.ok(ctx(r).includes('## Item 030'), t);
    assert.ok(sessionIds(a).includes(sid), t);
  });
});

test('QB.j a marker for a missing item is silent; a malformed marker falls back to every item named', () => {
  assertSilent('Kaizen task: 099 T1\nstatus of 030 and 031', 'qbj0');
  const [a, b] = qbItems();
  const sid = 'qbj1';
  const text = ctx(run({ prompt: 'Kaizen task: 030 -bad\nstatus of 030 and 031' }, sid));
  assert.ok(text.includes('## Item 030') && text.includes('## Item 031'));
  assert.ok(sessionIds(a).includes(sid) && sessionIds(b).includes(sid));
  assert.deepStrictEqual(tags(a).concat(tags(b)).filter((x) => x.agent === sid), []);
});

test('MK.a a marker for an id with no folder hides every other item the prompt names', () => {
  assertSilent('Kaizen task: 099 T1\nKaizen: Item\nstatus of 030 and Zulu Beta', 'mka1');
});

test('MK.b a malformed marker is not a marker: the name match applies', () => {
  const [a, b] = qbItems();
  const sid = 'mkb1';
  const r = run({ prompt: 'Kaizen task: 099 two words\nstatus of 030 and Zulu Beta' }, sid);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr, '');
  const text = ctx(r);
  assert.ok(text.includes('## Item 030') && text.includes('## Item 031'));
  assert.ok(sessionIds(a).includes(sid) && sessionIds(b).includes(sid));
  assert.deepStrictEqual(tags(a).concat(tags(b)).filter((x) => x.agent === sid), []);
});

test('MK.c a marker for an existing item ignores a second item named by name', () => {
  const [a, b] = qbItems();
  const sid = 'mkc1';
  const beforeB = ledgerText(b);
  const r = run({ prompt: 'Kaizen task: 030 T1\nsee also Zulu Beta' }, sid);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr, '');
  const text = ctx(r);
  assert.ok(text.includes('## Item 030') && !text.includes('Item 031'));
  assert.ok(sessionIds(a).includes(sid));
  assert.deepStrictEqual(tags(a).filter((x) => x.agent === sid).map((x) => x.task), ['T1']);
  assert.strictEqual(ledgerText(b), beforeB);
});

test('MK.d two markers, the first for a missing item: the second item is the only one', () => {
  const [a, b] = qbItems();
  const sid = 'mkd1';
  const beforeA = ledgerText(a);
  const r = run({ prompt: 'Kaizen task: 099 T0\nKaizen task: 031 T2\nsee also Zulu Alpha' }, sid);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr, '');
  const text = ctx(r);
  assert.ok(text.includes('## Item 031') && !text.includes('Item 030'));
  assert.ok(sessionIds(b).includes(sid));
  assert.deepStrictEqual(tags(b).filter((x) => x.agent === sid).map((x) => x.task), ['T2']);
  assert.strictEqual(ledgerText(a), beforeA);
});

test('MK.e a missing marker module is one stderr line and exit 0', () => {
  const dir = fs.mkdtempSync(path.join(base, 'alone-'));
  fs.copyFileSync(script, path.join(dir, 'item-context.mjs'));
  const env = { ...process.env, KAIZEN_ITEMS_ROOT: rootDir, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir };
  const r = spawnSync(process.execPath, [path.join(dir, 'item-context.mjs')], { input: JSON.stringify({ session_id: 'mke1', prompt: 'status of 030' }), env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
  const lines = r.stderr.trim().split(/\r?\n/);
  assert.strictEqual(lines.length, 1, r.stderr);
  assert.ok(lines[0].startsWith('item-context:'), r.stderr);
});
