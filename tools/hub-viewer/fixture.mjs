// A throw-away item folder and pane-record hub under os.tmpdir(), shared by the tests and the live check of the hub viewer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isValidRecord } from '../hub/records.mjs';

const BOARD = [
  '# Sample',
  '',
  '| Task | State | Validator | Expected | Detail | Updated |',
  '| --- | --- | --- | --- | --- | --- |',
  '| T1 Parse | done | node parse | pass | first | 2026-01-01 |',
  '| 🆕 T2 Add pane | in progress (half way) | node pane | pane | second | 2026-01-02 |',
  '| T3 Ask | question (which port?) | node ask | answer | third | 2026-01-03 |',
  '| T4 Wait | blocked | node wait | free | fourth | 2026-01-04 |',
  '| T5 Later | pending | node later | later | fifth | 2026-01-05 |',
  '| T6 Old | dropped | none | none | sixth | 2026-01-06 |',
  '| T7 <b>Odd</b> | reviewing | node odd | odd | seventh | 2026-01-07 |',
  '| T8 More | done | node more | more | eighth | 2026-01-08 |',
  '',
].join('\n');

/**
 * Creates the item `777 - Sample` in its base state: a `ready` record of `777-T2`, a closed `777-T1`, a board and one report.
 * Times are counted back from `now`; without it, from the clock at each call of `addRecord` and `appendEvent`, so what is
 * added later is later. The written process ids are those of this process, so a record counts as alive.
 */
export function makeFixture({ now } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-viewer-'));
  const itemDir = path.join(root, '777 - Sample');
  const hubDir = path.join(root, 'hub');
  for (const dir of [hubDir, path.join(itemDir, 'hub'), path.join(itemDir, 'audits')]) fs.mkdirSync(dir, { recursive: true });

  const ago = (minutes) => new Date((now ?? Date.now()) - minutes * 60_000).toISOString();
  const recordPath = (task) => path.join(hubDir, `${task.toLowerCase()}.json`);

  const addRecord = (task, state = 'ready', openedMinutesAgo = 41) => {
    const shell = { shellPid: process.pid, shellStart: '1' };
    const byState = { starting: {}, ready: { ...shell, claudePid: process.pid, claudeStart: '1' }, orphan: shell, failed: { reason: 'no ready file' } };
    const record = {
      task, item: itemDir, cwd: root, col: 'L', row: 0, nonce: 'fixture', opened: ago(openedMinutesAgo),
      launcherPid: process.pid, launcherStart: '1', state, ...byState[state],
    };
    if (!isValidRecord(record)) throw new Error(`invalid fixture record: ${task} ${state}`);
    fs.writeFileSync(recordPath(task), JSON.stringify(record));
  };
  const removeRecord = (task) => fs.rmSync(recordPath(task), { force: true });
  const appendEvent = (task, event, minutesAgo = 0) => {
    fs.appendFileSync(path.join(itemDir, 'hub', 'events.jsonl'), `${JSON.stringify({ time: ago(minutesAgo), run: null, event, task })}\n`);
  };
  const writeReport = (fileName, text) => fs.writeFileSync(path.join(itemDir, 'audits', fileName), text);
  const writeBoard = (text) => fs.writeFileSync(path.join(itemDir, 'STATUS.md'), text);
  const writeBrokenRecord = (fileName) => fs.writeFileSync(path.join(hubDir, fileName), 'not JSON');
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });

  writeBoard(BOARD);
  addRecord('777-T2');
  appendEvent('777-T2', 'open', 41);
  appendEvent('777-T1', 'open', 30);
  appendEvent('777-T1', 'close', 10);
  writeReport('T2-worker-report.md', 'REPORT BODY 777');

  return { root, itemDir, hubDir, addRecord, removeRecord, appendEvent, writeReport, writeBoard, writeBrokenRecord, cleanup };
}
