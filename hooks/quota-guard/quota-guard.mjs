// quota-guard: PreToolUse hook for the agent launch tools (Agent, Task). A new worker is stopped when the account of the
// running profile has used 90% of its 5-hour quota or 96% of its weekly one, so what is left goes to closing the work
// and writing the handoff. That rule reads the usage file of tools/usage and nothing else. The rules of launch-rules.mjs run
// before it and record a launch that lacks the proof of the step before it. See README.md in this folder.
// class: advisory - it only saves quota, so a crash or a timeout of this hook must not stop a launch.
import fs from 'node:fs';
import { loadConfig, runGuard } from '../lib/guard-core.mjs';
import { WINDOWS, readWindows, staleness } from '../lib/usage-limits.mjs';
import { launchRules } from './launch-rules.mjs';

// The guard core answers a run over its budget with a deny. This budget is longer than the 15 s hook timeout of the snippet,
// so a run that slow is ended by the timeout instead, which has no onFailure: the launch goes on.
const BUDGET_MS = 20_000;

const RECORD = 'node <KAIZEN_ROOT>/tools/usage/record.mjs set --home <config folder> --five-hour <percent> <reset time> --seven-day <percent> <reset time>';

// The reset time is rewritten from the parsed value, so no other text of the file reaches the answer.
function resetText(resetsAt) {
  const time = Date.parse(resetsAt);
  return Number.isNaN(time) ? 'reset time unknown' : `resets at ${new Date(time).toISOString()}`;
}

let note; // the line for the model about a window that could not be checked
let blocked = false; // a rule of a launch that blocks has answered, so the note is held back

const launch = launchRules.map((rule) => ({
  ...rule,
  check: async (ctx) => {
    const found = await rule.check(ctx);
    if (found?.verdict === 'deny' && loadConfig().guards['quota-guard']?.rules?.[rule.name] === 'enforce') blocked = true;
    return found;
  },
}));

await runGuard({
  name: 'quota-guard',
  budgetMs: BUDGET_MS,
  rules: [...launch, {
    name: 'quota-stop',
    // the retry cap keeps the recover text of such a rule, so the third stopped launch still names what is full
    ownerOverCap: true,
    check: () => {
      const windows = readWindows();
      const now = Date.now();
      const [fiveHour, weekly] = WINDOWS.map((w) => ({ ...w, reading: windows[w.key], stale: staleness(windows[w.key], now) }));

      const full = [fiveHour, weekly].filter((w) => !w.stale && w.reading.usedPercent >= w.limit);
      if (full.length) {
        const said = full.map((w) => `the ${w.label} window is at ${w.reading.usedPercent}% (stop at ${w.limit}%, ${resetText(w.reading.resetsAt)})`);
        return { verdict: 'deny', reason: `No new workers: ${said.join(' and ')}.`, recover: `launch no more workers; write the handoff (${said.join(' and ')}).` };
      }

      // a null 5-hour window beside a current weekly reading means the account has no 5-hour window open
      const noOpenWindow = windows.five_hour === null && !weekly.stale;
      const unread = [noOpenWindow ? null : fiveHour, weekly].filter((w) => w?.stale);
      if (!unread.length) return null;
      const reason = `The quota stop could not check this launch: ${unread.map((w) => `the ${w.label} reading ${w.stale}`).join(' and ')}.`;
      note = `${reason} Record the figures you see: ${RECORD}`;
      return { verdict: 'info', reason };
    },
  }],
});

// The note is printed only when the core has answered nothing: it exits on a failure, the rule that sets a note found no more
// than that, and a rule of a launch answers only when it blocks. Two JSON objects are no answer, so a rule added to the list
// that can deny or ask must hold the note back.
if (note && !blocked) fs.writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: note } }));
