// The schedule results of the weekly report (F13), the general report (F14) and the surprise audit (F42). metrics.mjs and
// surprise-audit.mjs load this from the Kaizen checkout, and only the run that is the scheduled function writes a result.
// A scheduled weekly run of a week that has its reports writes no report again, unless --again asks for it.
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
    console.error(`schedule result ${id} not written: ${e.code ?? e.name}`);
  }
}

const filled = (file) => {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return !!stat?.isFile() && stat.size > 0;
};

// The weekly report of the week that ended, when the one in the out folder is it: its window, date and path, and the
// moment it was made. null on any doubt, and then the run writes it: a report that is skipped by mistake is the worse end.
async function existingWeekly(args, options, now) {
  try {
    // A run with no items root ends with its usage error, whatever the folder holds.
    if (!(options['--root'] ?? process.env.KAIZEN_ITEMS_ROOT)) return null;
    const [{ weekWindow, reportDate }, { loadConfig }] = await Promise.all([import('../metrics/week.mjs'), import('../metrics/session.mjs')]);
    const config = loadConfig(options['--config']);
    const { from, to } = weekWindow(now, config);
    const date = reportDate(to, config);
    const file = path.join(options['--out'], `WEEKLY-REPORT-${date}.md`);
    const data = JSON.parse(fs.readFileSync(file.replace(/md$/, 'json'), 'utf8'));
    const madeAt = Date.parse(data.generatedAt);
    // As week.mjs records it. Another spelling of the same arguments only writes the report again.
    const command = ['node tools/metrics/metrics.mjs week', ...args.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a))].join(' ');
    // Made before its week was over, it does not cover the week; dated after this moment, its date cannot be believed.
    const covers = data.from === from && data.to === to && madeAt >= Date.parse(to) && madeAt <= +now;
    const sameInputs = data.sources.command === command && data.sources.missing.length === 0;
    return covers && sameInputs && filled(file) ? { from, to, date, file, madeAt } : null;
  } catch { return null; }
}

// Whether the general report of this week over these items is there. The time of the file proves nothing: git resets it.
function hasGeneral(file, from, to, items) {
  try {
    const snapshot = JSON.parse(fs.readFileSync(`${file}.snapshot.json`, 'utf8'));
    return filled(file) && snapshot.asOf === to && snapshot.split === from && JSON.stringify(snapshot.items) === JSON.stringify(items);
  } catch { return false; }
}

// The general report beside the weekly one, over the same week. `madeAt` is there when the weekly one was not written
// again: then a general one that is there is not written again either. Never throws: the weekly report is there.
async function general(options, { from, to, date, file, madeAt }, now) {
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
    if (madeAt !== undefined && hasGeneral(out, from, to, items)) {
      console.log(`exists ${out}`);
      const artifact = path.resolve(out);
      // An ok result of this file stays as it is; any other is replaced, dated to the report and not to this run.
      const stored = await import('../../checks/schedule.mjs').then((m) => m.readResult(os.homedir(), 'F14'), () => null);
      if (!(stored?.status === 'ok' && stored.artifact === artifact)) await leave('F14', 'ok', `wrote ${name}`, madeAt, { artifact });
      return;
    }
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
export async function weekly(argv, { now = new Date(), run } = {}) {
  // --again has no value, so it is out before anything reads the list as pairs.
  const args = argv.filter((a) => a !== '--again');
  // What the run that wrote the weekly file says of it: its window, its date and its path.
  let made;
  const report = async () => (run ?? (await import('../metrics/week.mjs')).main)(args, { now, wrote: (w) => { made = w; } });
  if (args.some((a) => ['--from', '--to', '--split'].includes(a))) return report();
  // A list that is no list of pairs of an option and its value ends the run with an error, and is never quiet.
  const options = Object.fromEntries(args.flatMap((a, i) => (i % 2 ? [] : [[a, args[i + 1]]])));
  const existing = argv.includes('--again') ? null : await existingWeekly(args, options, now);
  if (existing) {
    console.log(`exists ${existing.file}`);
    // Dated to the report: a run that made nothing cannot hide a late week.
    await leave('F13', 'ok', `wrote ${path.basename(existing.file)}`, existing.madeAt, { artifact: path.resolve(existing.file) });
    await general(options, existing, now);
    return 0;
  }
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
