// The schedule results of the weekly report (F13), the general report (F14) and the surprise audit (F42). metrics.mjs and
// surprise-audit.mjs load this from the Kaizen checkout, and only the run that is the scheduled function writes a result.
// See README.md in this folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeResult } from '../../checks/schedule.mjs';
import { main as factoryReport } from '../factory-report/factory-report.mjs';
import { loadConfig } from '../metrics/session.mjs';
import { fileDate, main as weeklyReport, weekWindow } from '../metrics/week.mjs';

// Never throws: a result that cannot be written does not change how the command ends.
function leave(id, status, summary, now, { named = [], artifact = null } = {}) {
  try {
    writeResult(os.homedir(), { schema: 1, id, at: new Date(now).toISOString(), status, summary, named, artifact });
  } catch (e) {
    console.error(`schedule result ${id} not written: ${e.code ?? 'error'}`);
  }
}

const NOT_GENERAL = 'the general report could not be made';

// The general report beside the weekly one, over the same week. Never throws: the weekly report was written.
async function general(options, { from, to }, date, now) {
  const failed = (summary) => leave('F14', 'failed', summary, now);
  try {
    const root = options['--root'] ?? process.env.KAIZEN_ITEMS_ROOT;
    const items = fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{3} - /.test(d.name) && fs.statSync(path.join(root, d.name, 'STATUS.md'), { throwIfNoEntry: false })?.isFile())
      .map((d) => d.name).sort();
    if (!items.length) {
      console.error(`general report: no item folder in ${root}`);
      return failed('no item folder was found');
    }
    const name = `GENERAL-REPORT-${date}.md`;
    const out = path.join(options['--out'], name);
    const config = options['--config'] === undefined ? [] : ['--config', options['--config']];
    const args = ['--root', root, ...items.flatMap((i) => ['--item', i]), '--as-of', to, '--split', from, ...config, '--out', out];
    const code = await factoryReport(args, { now: () => +now });
    if (code !== 0) return failed(`the general report ended with exit ${code}`);
    leave('F14', 'ok', `wrote ${name}`, now, { artifact: path.resolve(out) });
  } catch (e) {
    console.error(`general report: ${e.message}`);
    failed(NOT_GENERAL);
  }
}

// `metrics week`. A run with a window of its own is not the scheduled one. The exit and the output of the weekly report
// stay as they are; a run that ended with 0 also makes the general report.
export async function weekly(args, { now = new Date(), run = weeklyReport } = {}) {
  if (args.some((a) => ['--from', '--to', '--split'].includes(a))) return run(args, { now });
  const failed = (exit) => {
    leave('F13', 'failed', `the weekly report ended with exit ${exit}`, now);
    leave('F14', 'failed', 'the weekly report failed, so this one was not made', now);
  };
  let code;
  try { code = await run(args, { now }); } catch (e) { failed(1); throw e; }
  if (code !== 0) {
    failed(code);
    return code;
  }
  // The run ended with 0, so the arguments are pairs of an option and its value.
  const options = Object.fromEntries(args.flatMap((a, i) => (i % 2 ? [] : [[a, args[i + 1]]])));
  let window;
  let date;
  try {
    const config = loadConfig(options['--config']);
    window = weekWindow(now, config);
    date = fileDate(Date.parse(window.to), config);
  } catch (e) {
    console.error(`weekly report: its window cannot be read: ${e.message}`);
    leave('F13', 'failed', 'the weekly report was written, but its window could not be read', now);
    leave('F14', 'failed', NOT_GENERAL, now);
    return code;
  }
  const name = `WEEKLY-REPORT-${date}.md`;
  leave('F13', 'ok', `wrote ${name}`, now, { artifact: path.resolve(options['--out'], name) });
  await general(options, window, date, now);
  return code;
}

// `surprise-audit sample`, with its parsed options. `run(facts)` does the sample and fills `facts`: `drawable` when there
// was nothing to sample, else `low` (the promises under their threshold) and `report`. A run that names its item, day or
// old report, or writes nothing, is not the scheduled one.
export async function audit(o, run, { now = new Date() } = {}) {
  const facts = {};
  if (['item', 'dry-run', 'replay', 'date'].some((k) => o[k] !== undefined)) return run(facts);
  const failed = (exit) => leave('F42', 'failed', `the surprise audit ended with exit ${exit}`, now);
  let code;
  try { code = await run(facts); } catch (e) { failed(e.exit ?? 1); throw e; }
  if (code === 4) leave('F42', 'found', `promises under their threshold: ${facts.low.length}`, now, { named: facts.low, artifact: path.resolve(facts.report) });
  else if (code !== 0) failed(code);
  else if (facts.report === undefined) leave('F42', 'ok', `nothing to sample: ${facts.drawable} closed tasks to draw from`, now);
  else leave('F42', 'ok', 'every promise is at its threshold', now, { artifact: path.resolve(facts.report) });
  return code;
}
