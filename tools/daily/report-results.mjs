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

// The weekly report of the week that ended, when the one in the out folder is it: its window, date and path, and the
// moment it was made. null on any doubt, and then the run writes it: a report that is skipped by mistake is the worse end.
async function existingWeekly(args, options, now) {
  try {
    // A real run ends with an error without its items root or its notes file, so this one cannot be quiet then.
    fs.readdirSync(options['--root'] ?? process.env.KAIZEN_ITEMS_ROOT);
    const notes = options['--notes'] === undefined ? null : fs.readFileSync(options['--notes'], 'utf8');
    const [{ weekWindow, reportDate, renderWeek }, { loadConfig }] = await Promise.all([import('../metrics/week.mjs'), import('../metrics/session.mjs')]);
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
    const sameInputs = data.sources.command === command && data.notes === notes && data.sources.missing.length === 0;
    // Only what week.mjs writes: a list in place of the moment, or an object in place of a list, passes the checks above.
    const asWritten = data.generatedAt === new Date(madeAt).toISOString() && Array.isArray(data.sources.missing);
    // The .md has to be the text of this .json: a run that stopped between or inside them leaves one that is not.
    return covers && sameInputs && asWritten && fs.readFileSync(file, 'utf8') === renderWeek(data) ? { from, to, date, file, madeAt } : null;
  } catch { return null; }
}

// Whether the general report that is there can stay. The result has to be an ok of this file from the weekly report on:
// an older one, or a failure, says nothing of a report made with what this week's weekly one was made with. The file has to
// verify against its snapshot, and that has to be of this week and these items. The time of the file proves nothing: git
// resets it. false on any doubt: a report made twice costs minutes, a wrong one that stays costs the week.
async function hasGeneral(file, { from, to, madeAt }, items, verifyArgs, now) {
  try {
    const { readResult } = await import('../../checks/schedule.mjs');
    const stored = readResult(os.homedir(), 'F14');
    const at = Date.parse(stored?.at);
    if (!(stored?.status === 'ok' && stored.artifact === path.resolve(file) && at >= madeAt && at <= +now)) return false;
    const snapshot = JSON.parse(fs.readFileSync(`${file}.snapshot.json`, 'utf8'));
    if (!(snapshot.asOf === to && snapshot.split === from && JSON.stringify(snapshot.items) === JSON.stringify(items))) return false;
    const { main: factoryReport } = await import('../factory-report/factory-report.mjs');
    const silent = () => {};
    return await factoryReport(['--verify', file, ...verifyArgs], { log: silent, error: silent }) === 0;
  } catch { return false; }
}

// The general report beside the weekly one, over the same week. `madeAt` is there when the weekly one was not written
// again: only then can a general one that is there stay. Never throws: the weekly report is there.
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
    const config = options['--config'] === undefined ? [] : ['--config', options['--config']];
    // With --claude-home the history of the default home, which only this report reads, is in no list of missing sources.
    const mayStay = madeAt !== undefined && options['--claude-home'] === undefined;
    if (mayStay && await hasGeneral(out, { from, to, madeAt }, items, ['--root', root, ...config], now)) {
      console.log(`exists ${out}`);
      return;
    }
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
