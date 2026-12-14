import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLedger } from './ledger.mjs';

const backfill = fileURLToPath(new URL('./backfill.mjs', import.meta.url));

// A root with two item folders (one nested under items-resolved), each with a seed ledger line, plus a map file.
function fixture(t, map) {
  // The root sits in a base folder with a sibling folder, so a test can aim a map dir outside the root.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-backfill-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'root');
  fs.mkdirSync(path.join(base, 'outside'), { recursive: true });
  fs.mkdirSync(root);
  for (const dir of ['100 - Alpha', 'items-resolved/200 - Beta']) {
    fs.mkdirSync(path.join(root, dir, 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'metrics', 'ledger.jsonl'), '{"kind":"session","time":"2026-01-01T00:00:00.000Z","id":"s1"}\n');
  }
  const mapFile = path.join(root, 'map.json');
  fs.writeFileSync(mapFile, JSON.stringify(map));
  return { root, mapFile, outside: path.join(base, 'outside') };
}
const run = ({ root, mapFile }) => spawnSync(process.execPath, [backfill, '--map', mapFile, '--root', root], { encoding: 'utf8' });
const ledgerFile = (root, dir) => path.join(root, dir, 'metrics', 'ledger.jsonl');
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const ALL = ['100 - Alpha', 'items-resolved/200 - Beta'];
const MAP = {
  items: [
    { dir: '100 - Alpha', tasks: [{ task: 'N1', type: 'guard/hook' }, { task: 'N2', type: 'doc/method' }] },
    { dir: 'items-resolved/200 - Beta', tasks: [{ task: 'PC1', type: 'bugfix' }] },
  ],
};

test('run 1 adds the mapped rows', (t) => {
  const f = fixture(t, MAP);
  const r = run(f);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '6 rows added');
  const rows = readLedger(path.join(f.root, '100 - Alpha')).rows;
  assert.deepEqual(rows.filter((x) => x.kind === 'task').map((x) => [x.task, x.type, x.backfilled]), [['N1', 'guard/hook', 'yes'], ['N2', 'doc/method', 'yes']]);
  assert.deepEqual(rows.filter((x) => x.kind === 'close').map((x) => [x.task, x.backfilled]), [['N1', 'yes'], ['N2', 'yes']]);
  const beta = readLedger(path.join(f.root, 'items-resolved/200 - Beta')).rows;
  assert.equal(beta.filter((x) => x.backfilled === 'yes').length, 2);
});

test('run 2 adds 0 rows and every ledger is byte-identical', (t) => {
  const f = fixture(t, { items: [...MAP.items.slice(0, 1).map((i) => ({ ...i, tags: [{ agent: 'a1', task: 'N1', round: 1 }] })), MAP.items[1]] });
  assert.equal(run(f).status, 0);
  const before = ALL.map((d) => sha(ledgerFile(f.root, d)));
  const r = run(f);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '0 rows added');
  assert.deepEqual(ALL.map((d) => sha(ledgerFile(f.root, d))), before);
});

test('a missing item folder writes nothing and exits 1', (t) => {
  const f = fixture(t, { items: [MAP.items[0], { dir: '300 - Gone', tasks: [{ task: 'T1', type: 'tool' }] }] });
  const before = ALL.map((d) => sha(ledgerFile(f.root, d)));
  const r = run(f);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /300 - Gone/);
  assert.deepEqual(ALL.map((d) => sha(ledgerFile(f.root, d))), before);
});

test('an unknown type writes nothing and exits 1', (t) => {
  const f = fixture(t, { items: [MAP.items[0], { dir: 'items-resolved/200 - Beta', tasks: [{ task: 'PC1', type: 'chore' }] }] });
  const before = ALL.map((d) => sha(ledgerFile(f.root, d)));
  const r = run(f);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /PC1/);
  assert.deepEqual(ALL.map((d) => sha(ledgerFile(f.root, d))), before);
});

test('a duplicate task in the map exits 1', (t) => {
  const f = fixture(t, { items: [{ dir: '100 - Alpha', tasks: [{ task: 'N1', type: 'tool' }, { task: 'N1', type: 'bugfix' }] }] });
  const before = ALL.map((d) => sha(ledgerFile(f.root, d)));
  const r = run(f);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /N1/);
  assert.deepEqual(ALL.map((d) => sha(ledgerFile(f.root, d))), before);
});

test('tag rows are written when the map has them', (t) => {
  const f = fixture(t, { items: [{ dir: '100 - Alpha', tasks: [{ task: 'N1', type: 'tool' }], tags: [{ agent: 'a1', task: 'N1', round: 1 }, { agent: 'a2', task: 'N1', round: 2 }] }] });
  const r = run(f);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '4 rows added');
  const tags = readLedger(path.join(f.root, '100 - Alpha')).rows.filter((x) => x.kind === 'tag');
  assert.deepEqual(tags.map((x) => [x.agent, x.task, x.round, x.backfilled]), [['a1', 'N1', 1, 'yes'], ['a2', 'N1', 2, 'yes']]);
});

test('a bad task id in the last item writes nothing', (t) => {
  const f = fixture(t, { items: [MAP.items[0], { dir: 'items-resolved/200 - Beta', tasks: [{ task: 'PC1', type: 'bugfix' }, { task: 'bad id!', type: 'tool' }] }] });
  const before = ALL.map((d) => sha(ledgerFile(f.root, d)));
  const r = run(f);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /bad id!/);
  assert.deepEqual(ALL.map((d) => sha(ledgerFile(f.root, d))), before);
});

test('a bad tag round writes nothing', (t) => {
  const f = fixture(t, { items: [{ ...MAP.items[0], tags: [{ agent: 'a1', task: 'N1', round: 0 }] }, MAP.items[1]] });
  const before = ALL.map((d) => sha(ledgerFile(f.root, d)));
  const r = run(f);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /round/);
  assert.deepEqual(ALL.map((d) => sha(ledgerFile(f.root, d))), before);
});

test('a map dir outside the root writes nothing', (t) => {
  const f = fixture(t, MAP);
  const outLedger = path.join(f.outside, 'metrics', 'ledger.jsonl');
  const before = ALL.map((d) => sha(ledgerFile(f.root, d)));
  for (const dir of ['../outside', f.outside, '.']) {
    fs.writeFileSync(f.mapFile, JSON.stringify({ items: [MAP.items[0], { dir, tasks: [{ task: 'X1', type: 'tool' }] }] }));
    const r = run(f);
    assert.equal(r.status, 1, dir);
    assert.match(r.stderr, /outside the root/, dir);
  }
  assert.equal(fs.existsSync(path.join(f.outside, 'metrics')), false);
  assert.equal(fs.existsSync(outLedger), false);
  assert.deepEqual(ALL.map((d) => sha(ledgerFile(f.root, d))), before);
});

test('a tag round written as text dedupes on rerun', (t) => {
  const f = fixture(t, { items: [{ dir: '100 - Alpha', tasks: [], tags: [{ agent: 'a1', task: 'N1', round: '1' }] }] });
  assert.equal(run(f).stdout.trim(), '1 rows added');
  const before = sha(ledgerFile(f.root, ALL[0]));
  assert.equal(run(f).stdout.trim(), '0 rows added');
  assert.equal(sha(ledgerFile(f.root, ALL[0])), before);
});
