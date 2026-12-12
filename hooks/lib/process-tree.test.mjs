import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePowerShell, parseWmic, parsePs, pidsOutsideSession, readProcessTable, outsideSession } from './process-tree.mjs';

test('PowerShell JSON: both date spellings, one object or a list', () => {
  const t = parsePowerShell('[{"ProcessId":4,"ParentProcessId":1,"Name":"a.exe","CreationDate":"\\/Date(1767261600000)\\/"},{"ProcessId":5,"ParentProcessId":4,"Name":"b.exe","CreationDate":"2026-01-01T10:00:01.000Z"}]');
  assert.deepEqual([t.get(4).created, t.get(5).created, t.get(5).ppid, t.get(5).name], [1767261600000, 1767261601000, 4, 'b.exe']);
  assert.equal(parsePowerShell('{"ProcessId":4,"ParentProcessId":1,"Name":"a.exe","CreationDate":null}').get(4).created, NaN);
});

test('wmic csv is read by its header, the offset in minutes is applied', () => {
  const t = parseWmic('\r\nNode,CreationDate,Name,ParentProcessId,ProcessId\r\nPC,20260101100000.500000+000,a.exe,1,4\r\nPC,20260101110000.000000+060,b.exe,4,5\r\nPC,bad,row,with,too,many\r\n');
  assert.deepEqual([t.size, t.get(4).created, t.get(5).created, t.get(5).ppid], [2, 1767261600500, 1767261600000, 4]);
  assert.throws(() => parseWmic('Node,Name\r\n'));
});

test('wmic fractions of a second order a parent created later in the same second after its child', () => {
  const csv = (parent) => `Node,CreationDate,Name,ParentProcessId,ProcessId\r\nPC,20260101100001.000000+000,claude.exe,1,10\r\nPC,${parent},a.exe,10,50\r\nPC,20260101100002.100000+000,b.exe,50,60\r\nPC,20260101100003.000000+000,c.exe,10,70\r\n`;
  assert.deepEqual(pidsOutsideSession(parseWmic(csv('20260101100002.900000+000')), 70, [60]), [60]);
  assert.deepEqual(pidsOutsideSession(parseWmic(csv('20260101100002.050000+000')), 70, [60]), []);
});

test('ps lstart output is read', () => {
  const t = parsePs('    1     0 Thu Jan  1 10:00:00 2026 /sbin/init\n  200     1 Thu Jan  1 10:00:05 2026 claude\n');
  assert.deepEqual([t.get(200).name, t.get(200).ppid, t.get(200).created - t.get(1).created], ['claude', 1, 5000]);
  assert.throws(() => parsePs(''));
});

const row = (ppid, name, created) => ({ ppid, name, created });
const rows = new Map([
  [1, row(0, 'explorer.exe', 0)], [10, row(1, 'Claude.EXE', 1)], [50, row(10, 'bash', 2)], [100, row(50, 'node', 3)],
  [200, row(10, 'node', 2)], [300, row(200, 'node', 3)], [400, row(200, 'node', 1)], [20, row(1, 'claude.exe', 1)], [900, row(20, 'node', 2)],
  [901, row(902, 'node', 2)], [902, row(901, 'node', 2)],
]);

test('only descendants of the claude ancestor of self are inside', () => {
  assert.deepEqual(pidsOutsideSession(rows, 100, [200, 300]), []);
  assert.deepEqual(pidsOutsideSession(rows, 100, [900, 300, 10, 1, 400, 901, 777]), [900, 10, 1, 400, 901, 777]);
  assert.deepEqual(pidsOutsideSession(rows, 100, [300]), []);
});

test('nothing is inside without a table, a known self or a claude ancestor', () => {
  assert.deepEqual(pidsOutsideSession(null, 100, [200]), [200]);
  assert.deepEqual(pidsOutsideSession(rows, 12345, [200]), [200]);
  assert.deepEqual(pidsOutsideSession(rows, 1, [200]), [200]);
  assert.deepEqual(pidsOutsideSession(rows, 901, [200]), [200]);
});

const withEnv = (env, fn) => {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

test('the test-only table and self pid are honoured only with KAIZEN_GUARD_TEST=1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-'));
  const file = path.join(dir, 'table.json');
  const at = (s) => new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString();
  fs.writeFileSync(file, JSON.stringify([{ pid: 424242, ppid: 0, name: 'claude.exe', created: at(0) }, { pid: 424243, ppid: 424242, name: 'node.exe', created: at(1) }, { pid: 424244, ppid: 424243, name: 'node.exe', created: at(2) }]));
  const fake = { KAIZEN_GUARD_PROCESS_TABLE: file, KAIZEN_GUARD_SELF_PID: '424243' };
  try {
    assert.deepEqual(withEnv({ ...fake, KAIZEN_GUARD_TEST: '1' }, () => [readProcessTable()?.has(424244), outsideSession([424244])]), [true, []]);
    assert.notEqual(withEnv({ ...fake, KAIZEN_GUARD_TEST: undefined }, () => readProcessTable()?.has(424244)), true);
    assert.deepEqual(withEnv({ ...fake, KAIZEN_GUARD_TEST: undefined }, () => outsideSession([424244])), [424244]);
    assert.notEqual(withEnv({ ...fake, KAIZEN_GUARD_TEST: '0' }, () => readProcessTable()?.has(424244)), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
