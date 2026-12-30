// The schedule results of the weekly report (F13), the general report (F14) and the surprise audit (F42). metrics.mjs and
// surprise-audit.mjs load this from the Kaizen checkout, and only the run that is the scheduled function writes a result.
// See README.md in this folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every module of the repository is loaded where it is used: one that is missing or broken stops only what needs it.

// Never throws: a schedule module that cannot be loaded, or a result that cannot be written, does not change the command.
async function leave(id, status, summary, now, { named = [], artifact = null } = {}) {
  try {
    const { writeResult } = await import('../../checks/schedule.mjs');
    writeResult(os.homedir(), { schema: 1, id, at: new Date(now).toISOString(), status, summary, named, artifact });
  } catch (e) {
    console.error(`schedule result ${id} not written: ${e.code ?? 'error'}`);
  }
}

// The general report beside the weekly one, over the same week. Never throws: the weekly report was written.
async function general(options, { from, to, date, file }, now) {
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
    const out = path.join(path.dirname(file), name);
    const config = options['--config'] === undefined ? [] : ['--config', options['--config']];
    const args = ['--root', root, ...items.flatMap((i) => ['--item', i]), '--as-of', new Date(to).toISOString(), '--split', new Date(from).toISOString(), ...config, '--out', out];
    const { main: factoryReport } = await import('../factory-report/factory-report.mjs');
    const code = await factoryReport(args, { now: () => +now });
    if (code !== 0) return failed(`the general report ended with exit ${code}`);
    await leave('F14', 'ok', `wrote ${name}`, now, { artifact: path.resolve(out) });
  } catch (e) {
    console.error(`general report: ${e.message}`);
    await failed('the general report could not be made');
  }
}

// `metrics week`. A run with a window of its own is not the scheduled one. The exit and the output of the weekly report
// stay as they are; a run that ended with 0 also makes the general report.
export async function weekly(args, { now = new Date(), run } = {}) {
  // What the run that wrote the weekly file says of it: its window, its date and its path.
  let made;
  const report = async () => (run ?? (await import('../metrics/week.mjs')).main)(args, { now, wrote: (w) => { made = w; } });
  if (args.some((a) => ['--from', '--to', '--split'].includes(a))) return report();
  const failed = async (exit) => {
    await leave('F13', 'failed', `the weekly report ended with exit ${exit}`, now);
    await leave('F14', 'failed', 'the weekly report failed, so this one was not made', now);
  };
  let code;
  try { code = await report(); } catch (e) { await failed(1); throw e; }
  if (code !== 0) {
    await failed(code);
    return code;
  }
  // The run ended with 0, so the arguments are pairs of an option and its value.
  const options = Object.fromEntries(args.flatMap((a, i) => (i % 2 ? [] : [[a, args[i + 1]]])));
  await leave('F13', 'ok', `wrote ${path.basename(made.file)}`, now, { artifact: path.resolve(made.file) });
  await general(options, made, now);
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
  try { code = await run(facts); } catch (e) { await failed(e.exit ?? 1); throw e; }
  if (code === 4) await leave('F42', 'found', `promises under their threshold: ${facts.low.length}`, now, { named: facts.low, artifact: path.resolve(facts.report) });
  else if (code !== 0) await failed(code);
  else if (facts.report === undefined) await leave('F42', 'ok', `nothing to sample: ${facts.drawable} closed tasks to draw from`, now);
  else await leave('F42', 'ok', 'every promise asked is at its threshold', now, { artifact: path.resolve(facts.report) });
  return code;
}
