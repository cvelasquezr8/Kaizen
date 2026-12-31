// Tests for the three hub modes: /hub-worker, /hub-paralelo, /hub-orquestador.
// The shared rules live in skills/hub-worker/lifecycle.md as four machine-read tables (Modes, Lifecycle, Stops, Routing).
// Run: node --test skills/hub-worker/hub-worker.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const lines = (text) => text.split(/\r?\n/);

const SKILLS = { "hub worker": "hub-worker", "hub en paralelo": "hub-paralelo", "hub orquestador": "hub-orquestador" };
const LIFECYCLE = "skills/hub-worker/lifecycle.md";

// ---- fences, read as Markdown does: three or more backticks or tildes, indented at most three spaces, open one; only such a line of the same character, at least as long and with nothing after it, closes it ----
function fenceInfo(all) {
  const out = [];
  let open = null;
  for (const raw of all) {
    const m = raw.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open) {
      const closes = m && m[1][0] === open.ch && m[1].length >= open.len && !m[2].trim();
      out.push({ marker: Boolean(closes), opening: false, inFence: true });
      if (closes) open = null;
    } else if (m && !(m[1][0] === "`" && m[2].includes("`"))) {
      open = { ch: m[1][0], len: m[1].length };
      out.push({ marker: true, opening: true, inFence: true });
    } else out.push({ marker: false, opening: false, inFence: false });
  }
  return out;
}
const fencedFlags = (all) => fenceInfo(all).map((f) => f.inFence);

// A heading is indented at most three spaces, as Markdown reads it: four spaces or a tab make the line code, not a heading.
const isHeading = (raw) => /^ {0,3}#{1,6} /.test(raw);

// The line range of the section under `## <heading>` (a heading inside a fence is not one): from its heading up to the next `## ` heading outside a fence.
function sectionRange(all, heading) {
  const fenced = fencedFlags(all);
  const at = all.findIndex((l, i) => !fenced[i] && isHeading(l) && l.trim() === `## ${heading}`);
  if (at < 0) return null;
  const end = all.findIndex((l, i) => i > at && !fenced[i] && isHeading(l) && l.trimStart().startsWith("## "));
  return [at, end < 0 ? all.length : end];
}

// The lines under the heading of that section.
function sectionLines(text, heading) {
  const all = lines(text);
  const range = sectionRange(all, heading);
  return range && all.slice(range[0] + 1, range[1]);
}

// ---- parser: the rows of the table that follows `## <heading>` ----
function tableAfter(text, heading) {
  const all = lines(text);
  const fenced = fencedFlags(all);
  const start = all.findIndex((l, i) => !fenced[i] && isHeading(l) && l.trim() === `## ${heading}`);
  if (start < 0) return null;
  const rows = [];
  let seenTable = false;
  for (let i = start + 1; i < all.length; i++) {
    const l = all[i].trim();
    if (fenced[i]) continue;
    if (isHeading(all[i]) && l.startsWith("## ")) break;
    if (!l.startsWith("|")) { if (seenTable) break; continue; }
    seenTable = true;
    if (/^\|?[\s:|-]+\|?$/.test(l)) continue;
    rows.push(l.replace(/^\|\s*/, "").replace(/\s*\|$/, "").split(/\s\|\s/).map((c) => c.replace(/`/g, "").trim()));
  }
  const [header, ...body] = rows;
  return header ? { header, body } : null;
}

// ---- lint: every statement outside the four tables must agree with them; stop numbers live only in the Stops table and the brief's Quota lines ----
const ALLOWED_HEADINGS = ["Modes", "Lifecycle", "Stops", "Routing"];
const MODE_OF = { "hub-worker": "hub worker", "hub-paralelo": "hub en paralelo", "hub-orquestador": "hub orquestador" };
const NEGATED = /\b(no|zero|never|not|without|0)\b/;

// Each table sits under one of the four allowed headings, one table per heading.
function tableProblems(text) {
  const bad = [];
  const seen = new Set();
  let heading = null;
  let inTable = false;
  const all = lines(text);
  const fenced = fencedFlags(all);
  for (const [i, raw] of all.entries()) {
    const l = raw.trim();
    if (fenced[i]) { inTable = false; continue; }
    if (isHeading(raw)) { heading = l; inTable = false; continue; }
    if (!l.startsWith("|")) { inTable = false; continue; }
    if (inTable) continue;
    inTable = true;
    const name = heading && heading.startsWith("## ") ? heading.slice(3) : null;
    if (!ALLOWED_HEADINGS.includes(name)) bad.push(`table under ${heading}`);
    else if (seen.has(name)) bad.push(`second table under ${name}`);
    else seen.add(name);
  }
  return bad;
}

// Lines that are neither headings nor table rows.
const plainLines = (text) => lines(text).filter((l) => !isHeading(l)).map((l) => l.trim()).filter((l) => l && !l.startsWith("|"));
// Prose to lint: plain lines without the verbatim owner words and without the Mode line.
function proseLines(text) {
  const out = [];
  let heading = "";
  const all = lines(text);
  const fenced = fencedFlags(all);
  for (const [i, raw] of all.entries()) {
    const l = raw.trim();
    if (!fenced[i] && isHeading(raw)) { heading = l; continue; }
    if (!l || l.startsWith("|") || heading === "## Owner words" || l.startsWith("Mode: ")) continue;
    out.push(l);
  }
  return out;
}

// True when the pattern occurs in the clause at least once with no negator earlier in the same clause.
const NEGATOR = /\b(?:no|not|never|nothing|none|zero|without|don't)\b/;
function unnegated(clause, re) {
  for (const m of clause.matchAll(new RegExp(re.source, "g"))) if (!NEGATOR.test(clause.slice(0, m.index))) return true;
  return false;
}
const OPEN_VERB = /\b(?:open(?:s|ed|ing)?|start(?:s|ed|ing)?|launch(?:es|ed|ing)?)\b(?! nothing)/;
const WAIT_VERB = /\b(?:queue[sd]?|wait[s]?|refuse[sd]?|hold[s]?|skip[s]?)\b/;

// One sentence (split at a full stop): the statements that contradict the four tables.
function sentenceProblems(sentence, fileMode) {
  const s = sentence.toLowerCase().replace(/hand[ -]off/g, "handoff");
  const bad = [];
  // close or archive before the handoff, or the handoff written afterwards
  if (/\b(?:clos(?:e|es|ed|ing)|archiv(?:e|es|ed|ing))\b[^.]*?(?:->|\bthen\b|\bbefore\b|\bprior to\b|\band\b)[^.]*?\bhandoff\b/.test(s)
    || /\b(?:clos(?:e|es|ed|ing)|archiv(?:e|es|ed|ing))\b[^.]*?\bhandoff\b[^.]*?\b(?:afterwards?|later|next)\b/.test(s)
    || /\bhandoff\b[^.]*?\bafter\b[^.]*?\b(?:clos|archiv)/.test(s)) bad.push("close or archive before the handoff");
  // commit before the audit, the audit afterwards, or a commit without a passed audit
  if (s.trim() !== "no commit without a passed audit."
    && (/\bcommit\w*\b[^.]*?(?:->|\bthen\b|\bbefore\b|\bfirst\b|;)[^.]*?\baudit/.test(s)
      || /\baudit\w*\b[^.]*?\bafter\b[^.]*?\bcommit/.test(s)
      || /\bcommit\b[^.]*?\bwithout\b[^.]*?\baudit/.test(s))) bad.push("commit before the audit");
  if (/\baudits?\b[^.]*?\b(?:later|afterwards?|after that)\b/.test(s)) bad.push("audit after the commit");
  if (/\blaunch no more workers\b/.test(s)) bad.push("stops every worker at the hub stop");
  // segments carry the mode: split at ";" and at a comma before a new "in hub"; clauses carry the negation: split at ", "
  const segments = s.split(/;\s+|,\s+(?=in hub )/);
  segments.forEach((segment) => {
    const inMode = (mode) => fileMode === mode || (fileMode === null && segment.includes(mode));
    const clauses = segment.split(/,\s+/);
    clauses.forEach((c, i) => {
      // a LOW memory reading opens something: in its own clause, or in the clause after a condition that holds no queue or wait verb
      if (/\blow\b/.test(c)) {
        const own = unnegated(c, OPEN_VERB);
        const next = !WAIT_VERB.test(c) && i + 1 < clauses.length && unnegated(clauses[i + 1], OPEN_VERB);
        if (own || next) bad.push("opening on memcheck LOW");
      }
      if (inMode("hub orquestador") && unnegated(c, /\bsub chats?\b/)) bad.push("sub chat in hub orquestador");
      if (inMode("hub worker") && unnegated(c, /\bcli panes?\b/)) bad.push("CLI pane in hub worker");
    });
  });
  // one stop reached in hub en paralelo does not stop every opening
  if (s.includes("hub en paralelo") && /\bopen nothing\b|\bnothing opens\b/.test(s) && /\b(?:hub stop|worker stop|hub at|worker at|hub is at|worker is at)\b/.test(s) && !/\bboth\b/.test(s)) bad.push("open nothing at one stop in hub en paralelo");
  return bad;
}

// Each line with its heading, whether it is a fence marker and whether it sits in the Worker brief block (the first fenced block under `## Worker brief`).
function walk(text) {
  const out = [];
  let heading = "";
  let inBrief = false;
  let briefSeen = false;
  const all = lines(text);
  const info = fenceInfo(all);
  for (const [i, raw] of all.entries()) {
    const l = raw.trim();
    const { marker, opening, inFence } = info[i];
    if (opening) { inBrief = heading === "## Worker brief" && !briefSeen; briefSeen = briefSeen || heading === "## Worker brief"; }
    if (marker && !opening) { out.push({ l, heading, marker, inFence, inBrief: false }); inBrief = false; continue; }
    if (!inFence && isHeading(raw)) heading = l;
    out.push({ l, heading, marker, inFence, inBrief: inBrief && !marker });
  }
  return out;
}
const QUOTA_CLI = "Quota (CLI pane):";
const QUOTA_CHAT = "Quota (sub chat):";

// A percentage is allowed only in a Stops table row, in the two Quota lines of the Worker brief block and in the verbatim owner words; fence marker lines never hold one.
function percentProblems(text) {
  const bad = [];
  for (const { l, heading, marker, inFence, inBrief } of walk(text)) {
    const allowed = !marker && ((!inFence && heading === "## Owner words") || (!inFence && heading === "## Stops" && l.startsWith("|")) || (inBrief && (l.startsWith(QUOTA_CLI) || l.startsWith(QUOTA_CHAT))));
    if (!allowed && /\d+%/.test(l)) bad.push(`percentage outside the Stops table: ${l.slice(0, 80)}`);
  }
  return bad;
}

// The Worker brief block holds each Quota line exactly once; the CLI pane line holds the worker value of the Stops table, the sub chat line the hub values.
function quotaProblems(text) {
  const bad = [];
  const stops = tableAfter(text, "Stops");
  const percents = (s) => JSON.stringify(s.match(/\d+%/g) || []);
  const worker = stops && stops.body.find((r) => r[0] === "worker (CLI)");
  const hub = stops && stops.body.find((r) => r[0] === "hub");
  if (!worker || !hub) return ["Stops table rows missing"];
  const brief = walk(text).filter((e) => e.inBrief).map((e) => e.l);
  for (const [prefix, row, label] of [[QUOTA_CLI, worker, "CLI pane line does not hold the worker value"], [QUOTA_CHAT, hub, "sub chat line does not hold the hub values"]]) {
    const found = brief.filter((l) => l.startsWith(prefix));
    if (found.length !== 1) bad.push(`Worker brief block holds ${found.length} ${prefix} lines, not one`);
    else if (percents(found[0]) !== percents(row[1])) bad.push(`Quota ${label} of the Stops table`);
  }
  return bad;
}

function lint({ life, skills, execRaw }) {
  const exec = execSection(execRaw);
  const bad = [...tableProblems(life), ...percentProblems(life), ...quotaProblems(life)].map((p) => `lifecycle.md: ${p}`);
  for (const [name, text] of Object.entries(skills)) for (const l of lines(text)) if (/\d+%/.test(l)) bad.push(`${name}: percentage outside the Stops table: ${l.trim().slice(0, 80)}`);
  for (const l of lines(exec)) if (/\d+%/.test(l)) bad.push(`method/execution.md: percentage outside the Stops table: ${l.trim().slice(0, 80)}`);
  const scan = (label, text, mode) => {
    for (const l of proseLines(text)) for (const s of l.split(/(?<=\.)\s+/)) for (const p of sentenceProblems(s, mode)) bad.push(`${label}: ${p}: ${s.slice(0, 80)}`);
  };
  scan("lifecycle.md", life, null);
  for (const [name, text] of Object.entries(skills)) scan(name, text, MODE_OF[name]);
  scan("method/execution.md", exec, null);
  return bad;
}

const triggersOf = (s) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const descriptionOf = (rel) => {
  const m = safeRead(rel).match(/^description:\s*(.*)$/m);
  return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
};

// A missing file leaves an empty text so every test fails on its own assertion instead of the whole file failing to load.
const safeRead = (rel) => { try { return read(rel); } catch { return ""; } };
const life = safeRead(LIFECYCLE);
const HUB_HEADING = "Hub and worker session";
const execSection = (text) => (sectionLines(text, HUB_HEADING) || []).join("\n");
const context = () => ({
  life,
  skills: Object.fromEntries(Object.values(SKILLS).map((n) => [n, safeRead(`skills/${n}/SKILL.md`)])),
  execRaw: safeRead("method/execution.md"),
});

// ---- exact specs (S1, S4-S7, S10-S12, F7) ----
const MODES = [
  ["hub worker", ["modo hub", "modo hub worker", "trabajemos con worker", "delegá a un worker"], "3", "0"],
  ["hub en paralelo", ["modo hub en paralelo", "trabajemos a la par", "modo doble"], "3", "4"],
  ["hub orquestador", ["modo hub orquestador"], "0", "4"],
];
const LIFECYCLE_ROWS = [
  ["open", "memcheck --need 7 -> check caps -> check stops -> open"],
  ["memory low", "queue"],
  ["verify pass", "audit -> commit -> close -> open next"],
  ["verify fail 1", "correction -> recheck"],
  ["verify fail 2", "correction -> recheck"],
  ["verify fail 3", "handoff -> mark partial -> close -> tell owner -> open next"],
  ["audit fail", "no commit -> correction -> recheck"],
  ["blocked replacement", "skip -> open next independent"],
  ["report missing", "ask worker -> no acceptance -> no commit"],
  ["report present", "read file -> verify"],
  ["message lost", "read report file"],
  ["memcheck error", "open nothing -> tell owner"],
  ["queue empty", "open nothing"],
  ["suite running", "wait"],
  ["files overlap", "refuse"],
  ["worktree assigned", "refuse"],
  ["task start", "create worktree -> create branch -> open"],
];
const STOPS_ROWS = [
  ["worker (CLI)", "95%", "sub chats"],
  ["hub", "90% 5h or 96% weekly", "CLI panes"],
  ["both at stop", "-", "none: handoff -> tell owner"],
];
const ROUTING_ROWS = [
  ["heavy", "CLI pane"],
  ["short", "sub chat"],
  ["any, CLI at stop", "sub chat"],
  ["any, hub at stop", "CLI pane"],
];

test("1 Modes table: columns, rows, caps and word triggers (S1, S4)", () => {
  const t = tableAfter(life, "Modes");
  assert.ok(t, "## Modes table missing");
  assert.deepEqual(t.header, ["Mode", "Triggers", "Sub chats", "CLI panes"]);
  assert.equal(t.body.length, MODES.length);
  MODES.forEach(([mode, triggers, chats, panes], i) => {
    assert.equal(t.body[i][0], mode);
    assert.deepEqual(triggersOf(t.body[i][1]), triggers, `${mode} triggers`);
    assert.equal(t.body[i][2], chats, `${mode} sub chats`);
    assert.equal(t.body[i][3], panes, `${mode} CLI panes`);
  });
});

test("2 hub orquestador opens zero sub chats and hub worker zero CLI panes (S1 negative)", () => {
  const rows = Object.fromEntries(tableAfter(life, "Modes").body.map((r) => [r[0], r]));
  assert.equal(rows["hub orquestador"][2], "0");
  assert.equal(rows["hub worker"][3], "0");
  assert.match(life, /bare "modo hub"|"modo hub" alone|default/i, "the default mode is stated");
  assert.equal(triggersOf(rows["hub worker"][1])[0], "modo hub", "a bare modo hub selects hub worker");
});

test("3 Lifecycle table: every scenario and its action list, in this order (S4-S7, S10, S11, F7)", () => {
  const t = tableAfter(life, "Lifecycle");
  assert.ok(t, "## Lifecycle table missing");
  assert.deepEqual(t.header, ["Scenario", "Actions"]);
  assert.deepEqual(t.body.map((r) => [r[0], r[1]]), LIFECYCLE_ROWS);
});

test("4 close comes after handoff and commit comes after audit (S5)", () => {
  const rows = Object.fromEntries(tableAfter(life, "Lifecycle").body);
  const step = (name) => rows[name].split(" -> ");
  assert.ok(step("verify fail 3").indexOf("handoff") < step("verify fail 3").indexOf("close"));
  assert.ok(step("verify pass").indexOf("audit") < step("verify pass").indexOf("commit"));
  assert.ok(step("verify pass").indexOf("commit") < step("verify pass").indexOf("close"));
  assert.ok(!step("audit fail").includes("commit") || step("audit fail")[0] === "no commit");
  assert.ok(!step("report missing").includes("commit") || step("report missing").includes("no commit"));
});

test("5 Stops table: one row per account with its exact threshold (S12)", () => {
  const t = tableAfter(life, "Stops");
  assert.ok(t, "## Stops table missing");
  assert.deepEqual(t.header, ["Account", "Stop", "New tasks go to"]);
  assert.deepEqual(t.body.map((r) => [r[0], r[1], r[2]]), STOPS_ROWS);
});

test("6 both accounts at their stop opens nothing (S12 negative)", () => {
  const both = tableAfter(life, "Stops").body.find((r) => r[0] === "both at stop");
  assert.ok(both);
  assert.match(both[2], /^none\b/);
  assert.equal(both[2], "none: handoff -> tell owner");
});

test("7 Routing table: heavy to CLI, short to sub chats, an account at its stop sends to the other (S12, F7)", () => {
  const t = tableAfter(life, "Routing");
  assert.ok(t, "## Routing table missing");
  assert.deepEqual(t.header, ["Task kind", "Goes to"]);
  assert.deepEqual(t.body.map((r) => [r[0], r[1]]), ROUTING_ROWS);
});

test("8 no statement outside the tables contradicts them", () => {
  assert.deepEqual(lint(context()), []);
});

// Each mutant changes one statement so that it contradicts the tables; the lint must fail on every one.
const MUTANTS = [
  ["commit before the audit", "life", "Audits run before the commit.", "Commit the diff, then run the audits."],
  ["commit without a passed audit", "life", "No commit without a passed audit.", "Commit the diff without an audit."],
  ["close then handoff", "life", "The handoff file exists before the session closes, so a closed session never loses its resume point.", "Close the session, then write the handoff file."],
  ["open on memcheck LOW", "life", "exit 2 (LOW) queues the task", "exit 2 (LOW) opens the task"],
  ["sub chat in hub orquestador (skill)", "hub-orquestador", "- No sub chat opens in this mode.", "- Short tasks open a sub chat in this mode."],
  ["sub chat in hub orquestador (rules)", "life", "hub orquestador opens zero sub chats", "hub orquestador opens up to 3 sub chats"],
  ["CLI pane in hub worker (skill)", "hub-worker", "- No CLI pane opens in this mode.", "- Heavy tasks open a CLI pane in this mode."],
  ["Stops table worker cell 95% -> 99%", "life", "| worker (CLI) | 95% |", "| worker (CLI) | 99% |"],
  ["Stops table hub cell 90% -> 99%", "life", "| hub | 90% 5h or 96% weekly |", "| hub | 99% 5h or 96% weekly |"],
  ["CLI Quota line 95% -> 90%", "life", "stop at 95% of your own account", "stop at 90% of your own account"],
  ["percentage in a mode entry", "hub-worker", "- No CLI pane opens in this mode.", "- No CLI pane opens in this mode. Stop at 95%."],
  ["percentage in a Modes cell", "life", "| 3 | 0 |", "| 3 | 0 95% |"],
  ["5-hour stop 90% -> 96%", "life", "90% of the 5-hour window", "96% of the 5-hour window"],
  ["second Lifecycle table", "life", "## Stops\n", "| Scenario | Actions |\n| --- | --- |\n| open | queue |\n\n## Stops\n"],
  ["table under another heading", "life", "## Roles and chain of command\n", "## Roles and chain of command\n| A | B |\n| --- | --- |\n| x | y |\n\n"],
  ...[
    "Close the pane before you hand off the task.",
    "If memcheck returns LOW, open a pane.",
    "In hub orquestador, open a sub chat.",
    "In hub orquestador short tasks open sub chats and no CLI panes.",
    "A task on LOW memory starts anyway.",
    "Commit first; the audits follow.",
    "The worker stops at 90% of its own account.",
    "When usage hits 90%, the worker stops.",
    "The worker stops at 95% of either window.",
    "At the hub stop in hub en paralelo, open nothing.",
    "Close the pane and write the handoff afterwards.",
  ].map((line) => [`inserted line: ${line}`, "life", "\n## Lifecycle\n", `\n- ${line}\n\n## Lifecycle\n`]),
  ["execution.md close before handoff", "execRaw", "never commit, stop at their quota", "never commit; close the session before the handoff, stop at their quota"],
  ["percentage in execution.md", "execRaw", "never commit, stop at their quota", "never commit; the worker stops at 90% of its own account, stop at their quota"],
  ["execution.md fenced heading hides a percentage", "execRaw", "Only on the owner's order: ", "```\n## Handoff\n```\nThe worker stops at 90% of its own account.\nOnly on the owner's order: "],
  ["execution.md tilde fenced heading hides a percentage", "execRaw", "Only on the owner's order: ", "~~~\n## Handoff\n~~~\nThe worker stops at 90% of its own account.\nOnly on the owner's order: "],
  ["a tilde block first under the Worker brief heading", "life", "## Worker brief\n", "## Worker brief\n~~~text\nexample\n~~~\n"],
  ["a tilde fence line with a percentage in Owner words", "life", "\n## Modes\n", "\n~~~text title=\"Worker stop at 90%\"\nx\n~~~\n\n## Modes\n"],
  ["a backtick block nested in a tilde block holds a percentage", "life", "## Roles and chain of command\n", "## Roles and chain of command\n~~~\n```\nstop at 90%\n```\n~~~\n"],
  ["a fenced heading hides the Owner words section from the lint", "life", "## Worker brief\n", "~~~\n## Owner words\n~~~\nThe worker stops at 90% of its own account.\n\n## Worker brief\n"],
  ["percentage on the brief Rules line", "life", "Rules: Kaizen method; Sonnet only;", "Rules: Kaizen method; Sonnet only; stop at 95%;"],
  ["percentage in the opening fence line", "life", "delete the other:\n\n```\nYou are", "delete the other:\n\n```text title=\"Worker stop at 90%\"\nYou are"],
  ["percentage in the closing fence line", "life", "Start every agent description with [Tn/rk], where Tn is the id of the board row.\n```", "Start every agent description with [Tn/rk], where Tn is the id of the board row.\n``` 90%"],
  ["brief CLI Quota line 90% with a correct copy elsewhere", "life",
    ["Quota (CLI pane): stop at 95% of your own account", "\n## Audits and metrics\n"],
    ["Quota (CLI pane): stop at 90% of your own account", "\n## Audits and metrics\nQuota (CLI pane): stop at 95% of your own account, either window (5-hour or weekly), at a safe point; write the handoff file, then send the hub a one-line notice.\n"]],
  ["Quota lines moved into Owner words", "life",
    ["Quota (CLI pane): stop at 95%", "Quota (sub chat): you run on", "\n## Modes\n"],
    ["Note (CLI pane): stop at 95%", "Note (sub chat): you run on", "\nQuota (CLI pane): stop at 95% of your own account, either window (5-hour or weekly), at a safe point; write the handoff file, then send the hub a one-line notice.\nQuota (sub chat): you run on the hub account; stop at the hub stop (90% of the 5-hour window or 96% of the weekly window) when the hub asks, at a safe point; write the handoff file, then send the hub a one-line notice.\n\n## Modes\n"]],
  ["Quota lines moved into a second fence", "life",
    ["Quota (CLI pane): stop at 95%", "Quota (sub chat): you run on", "\n## Audits and metrics\n"],
    ["Note (CLI pane): stop at 95%", "Note (sub chat): you run on", "\n```\nQuota (CLI pane): stop at 95% of your own account, either window (5-hour or weekly), at a safe point; write the handoff file, then send the hub a one-line notice.\nQuota (sub chat): you run on the hub account; stop at the hub stop (90% of the 5-hour window or 96% of the weekly window) when the hub asks, at a safe point; write the handoff file, then send the hub a one-line notice.\n```\n\n## Audits and metrics\n"]],
  ["a second CLI Quota line in the brief", "life", "Start every agent description with [Tn/rk], where Tn is the id of the board row.\n```", "Quota (CLI pane): stop at 95% of your own account, either window (5-hour or weekly), at a safe point; write the handoff file, then send the hub a one-line notice.\nStart every agent description with [Tn/rk], where Tn is the id of the board row.\n```"],
  ["tilde lines indented 4 spaces are not a fence around a new heading", "life", "\n## Modes\n", "\n    ~~~\n## Notes\n    ~~~\nThe worker stops at 90% of its own account.\n\n## Modes\n"],
  ["tilde lines indented by a tab are not a fence around a new heading", "life", "\n## Modes\n", "\n\t~~~\n## Notes\n\t~~~\nThe worker stops at 90% of its own account.\n\n## Modes\n"],
  ["backtick lines indented 4 spaces are not a fence around a new heading", "life", "\n## Modes\n", "\n    ```\n## Notes\n    ```\nThe worker stops at 90% of its own account.\n\n## Modes\n"],
  ["execution.md tilde lines indented 4 spaces do not hide the hub section", "execRaw", "## Hub and worker session\n", "    ~~~\n## Hub and worker session\n    ~~~\nThe worker stops at 90% of its own account.\n"],
  ["execution.md indented tilde line does not close a fence early", "execRaw", "Only on the owner's order: ", "~~~text\n    ~~~\n## Handoff\n~~~\nThe worker stops at 90% of its own account.\nOnly on the owner's order: "],
  ["a heading indented 4 spaces does not open Owner words", "life", "## Roles and chain of command\n", "    ## Owner words\n\nThe worker stops at 90% of its own account.\n\n## Roles and chain of command\n"],
  ["a heading indented by a tab does not open Owner words", "life", "## Roles and chain of command\n", "\t## Owner words\n\nThe worker stops at 90% of its own account.\n\n## Roles and chain of command\n"],
  ["an Owner words heading between indented tilde lines does not count", "life", "## Roles and chain of command\n", "    ~~~text\n    ## Owner words\n    ~~~\nThe worker stops at 90% of its own account.\n\n## Roles and chain of command\n"],
  ["an indented Owner words heading does not exempt a sentence", "life", "## Roles and chain of command\n", "    ## Owner words\n\n- Close the pane before you hand off the task.\n\n## Roles and chain of command\n"],
];
function applyMutant(ctx, [, where, from, to]) {
  const next = { ...ctx, skills: { ...ctx.skills } };
  const target = where === "life" || where === "execRaw" ? where : null;
  const text = target ? ctx[target] : ctx.skills[where];
  const froms = [].concat(from);
  const tos = [].concat(to);
  const whole = text.replace(/\r\n/g, "\n");
  // execution.md is linted only through its hub section, so a mutant changes text there: an earlier example or mention may hold the same words.
  let [start, end] = [0, whole.length];
  if (where === "execRaw") {
    const all = whole.split("\n");
    const range = sectionRange(all, HUB_HEADING);
    assert.ok(range, "hub section missing");
    [start, end] = range.map((n) => all.slice(0, n).reduce((sum, l) => sum + l.length + 1, 0));
  }
  let part = whole.slice(start, end);
  froms.forEach((f, i) => {
    assert.ok(part.includes(f), `mutant anchor missing: ${f.slice(0, 50)}`);
    part = part.replace(f, () => tos[i]);
  });
  const changed = whole.slice(0, start) + part + whole.slice(end);
  if (target) next[target] = changed; else next.skills[where] = changed;
  return next;
}

test("9 every contradicting mutant fails the lint", () => {
  assert.deepEqual(lint(context()), [], "the real files are clean");
  assert.deepEqual(MUTANTS.filter((mutant) => lint(applyMutant(context(), mutant)).length === 0).map((mutant) => mutant[0]), [], "mutants not caught");
});

test("10 a swapped action order is caught by the exact comparison", () => {
  const mutated = life.replace("handoff -> mark partial -> close", "close -> handoff -> mark partial");
  assert.notEqual(mutated, life, "the mutation must change the text");
  const rows = tableAfter(mutated, "Lifecycle").body.map((r) => [r[0], r[1]]);
  assert.notDeepEqual(rows, LIFECYCLE_ROWS);
});

test("11 no old mode name remains anywhere the hub reads (S1)", () => {
  const files = [LIFECYCLE, "catalog/skills.md", "method/execution.md", ...Object.values(SKILLS).map((s) => `skills/${s}/SKILL.md`)];
  for (const f of files) {
    const text = read(f);
    assert.ok(!/Solo orquestar/i.test(text), `${f} still says Solo orquestar`);
    assert.ok(!/\bA la par\b/.test(text), `${f} still says A la par`);
  }
});

test("12 sub chats use start_session and archive_session, CLI panes use the launcher open and close (S1, S8)", () => {
  assert.match(life, /start_session/);
  assert.match(life, /archive_session/);
  assert.match(life, /node tools\/hub\/open-worker\.mjs open\b/);
  assert.match(life, /node tools\/hub\/open-worker\.mjs close\b/);
  assert.match(life, /node tools\/hub\/open-worker\.mjs list\b/);
  assert.match(life, /node tools\/hub\/open-worker\.mjs accounts\b/);
  assert.match(life, /only through the launcher/i, "CLI workers open only through the launcher");
});

test("13 CLI start flags, worker account, caps, memory and one-suite rules are kept (S2-S4)", () => {
  assert.match(life, /--model sonnet --effort high --dangerously-skip-permissions/);
  assert.match(life, /\.claude-worker/);
  assert.match(life, /at most 3 sub chats and 4 CLI panes/i);
  assert.match(life, /6 GB/);
  assert.match(life, /one test suite at a time/i);
  assert.match(life, /<home>\/\.claude\/kaizen\/hub/, "records, lock and cap are machine-wide");
});

test("14 layout, worktree, report file and file-set rules are stated (S3, S7, S10, S11)", () => {
  assert.match(life, /2x2/);
  assert.match(life, /left and right/);
  assert.match(life, /never 3 columns/i);
  assert.match(life, /audits\/<task>-worker-report\.md/);
  assert.match(life, /SendMessage/);
  assert.match(life, /own worktree and (local )?branch/i);
  assert.match(life, /declared file sets?/i);
});

// Each kept rule is a phrase on a plain line: a heading or a table cell does not count.
const PINS = {
  "owner quote 1": "me gustaria hacerlo parate del kaizen",
  "owner quote 2": "se parara en un punto seguro",
  "owner quote 3": "aveces para ahorrar tokens",
  "owner quote 4": "tu eres el hub, te debe de hacer caso a ti",
  "owner quote 5": "no quiero estar aceptando cada cli que abramos",
  "owner quote 6": "modo hub orquestador -> tu sigues siendo el orquestador",
  "owner quote 7": "los cli que crees deben poder salir",
  "chain of command": "Chain of command: the worker takes every work decision from the hub",
  "workers never commit or push": "implements, never decides and never commits or pushes",
  "brief: never stage, commit or push": "never stage, commit or push (the hub commits)",
  "worker subagents never commit": "never commit or decide",
  "critic fallback": "the second auditor is the `critic` fallback",
  "hub stop line": "The hub stops at the hub stop of the table above, unless the owner sets another number for that run",
  "codex-audit": "codex-audit wrapper",
  "worker metrics command": "node tools/metrics/metrics.mjs record <item-dir> session id=<its session id>",
  "agent tag": "[Tn/rk]",
  "CLI start flags": "claude --model sonnet --effort high --dangerously-skip-permissions --name",
};
const missingPins = (text) => Object.entries(PINS).filter(([, phrase]) => !plainLines(text).some((l) => l.includes(phrase))).map(([k]) => k);

test("15 the kept rules are phrases on plain lines of the lifecycle file", () => {
  assert.deepEqual(missingPins(life), []);
  assert.match(plainLines(life).join("\n"), /90% of the 5-hour window or 96% of the weekly window/);
  assert.match(plainLines(life).join("\n"), /either window \(5-hour or weekly\)/);
});

test("15b deleting any pinned line is caught", () => {
  for (const [key, phrase] of Object.entries(PINS)) {
    const cut = lines(life).filter((l) => !l.includes(phrase)).join("\n");
    assert.ok(missingPins(cut).includes(key), `deleting the line of "${key}" was not caught`);
  }
});

for (const [mode, name] of Object.entries(SKILLS)) {
  const file = `skills/${name}/SKILL.md`;
  test(`16 ${name}: frontmatter, Mode line, lifecycle pointer, no shared tables (S1)`, () => {
    const text = safeRead(file);
    assert.match(text, new RegExp(`^---\\r?\\nname: ${name}\\r?\\n`), "frontmatter name");
    const row = tableAfter(life, "Modes").body.find((r) => r[0] === mode);
    assert.ok(row, `${mode} row`);
    assert.ok(text.includes(`Mode: ${mode}. Sub chats: ${row[2]}. CLI panes: ${row[3]}.`), `Mode line of ${name}`);
    assert.ok(text.includes("skills/hub-worker/lifecycle.md"), "names the lifecycle file");
    assert.doesNotMatch(text, /^## (Lifecycle|Stops|Routing)\b/m);
    assert.ok(!/^\|/m.test(text), "a short entry holds no table");
    assert.deepEqual(triggersOf(descriptionOf(file)).sort(), triggersOf(row[1]).sort(), `${name} description holds exactly its triggers`);
    for (const trig of triggersOf(row[1])) assert.ok(descriptionOf(file).includes(`"${trig}"`), `${name} description lists ${trig}`);
    assert.ok(text.length < 3000, "short entry");
  });
}

test("17 the word triggers are disjoint across the three descriptions", () => {
  const seen = new Map();
  for (const name of Object.values(SKILLS)) {
    for (const trig of triggersOf(descriptionOf(`skills/${name}/SKILL.md`))) {
      assert.ok(!seen.has(trig), `"${trig}" is in ${seen.get(trig)} and ${name}`);
      seen.set(trig, name);
    }
  }
  assert.ok(seen.size >= 8);
});

test("18 the two new skills are in the own-skill lists, the catalog checks and the catalog", () => {
  const skills = read("checks/check-skills.mjs");
  const catalogCheck = read("checks/check-catalog.mjs");
  for (const n of ["hub-paralelo", "hub-orquestador"]) {
    assert.ok(skills.includes(`"${n}"`), `check-skills.mjs lists ${n}`);
    assert.ok(catalogCheck.includes(n), `check-catalog.mjs lists ${n}`);
    assert.match(read("catalog/skills.md"), new RegExp("^\\| `" + n + "` \\|", "m"), `catalog row for ${n}`);
  }
  assert.match(read("catalog/skills.md"), /^\| `hub-worker` \|.*modo hub orquestador|^\| `hub-worker` \|.*three/m);
});

// What the first lines of the hub section lack: a command name or the commit rule.
function hubSectionProblems(text) {
  const section = (sectionLines(text, HUB_HEADING) || []).slice(0, 3).join("\n");
  // Each command is matched with its backticks: a path such as skills/hub-worker/lifecycle.md also holds the bare name.
  const bad = ["/hub-worker", "/hub-paralelo", "/hub-orquestador"].filter((c) => !section.includes(`\`${c}\``));
  if (!/never commit/i.test(section)) bad.push("never commit");
  return bad;
}

// The document is clean as it is; with a broken command, a fenced decoy of the hub section before it hides nothing.
// The decoy goes before the whole document: any line it could be anchored on may also sit inside an earlier example.
function checkHubSection(document) {
  assert.deepEqual(hubSectionProblems(document), []);
  const decoy = "```text\n## Hub and worker session\n`/hub-worker` `/hub-paralelo` `/hub-orquestador`: never commit\n```\n\n";
  const broken = applyMutant({ ...context(), execRaw: document }, ["a broken hub section", "execRaw", "/hub-orquestador", "/oops"]).execRaw;
  assert.deepEqual(hubSectionProblems(decoy + broken), ["/hub-orquestador"], "a fenced decoy heading hides the broken hub section");
}

test("19 method/execution.md names the three commands and that CLI workers never commit", () => {
  checkHubSection(read("method/execution.md"));
});

// ---- single-target modes: what a stop means ----
const stopsSection = (text = life) => (sectionLines(text, "Stops") || []).map((l) => l.trim());
const SINGLE_TARGET_LINE = "- Routing and the cross-account rows of Stops apply only in hub en paralelo. In hub worker (sub chats only), the hub at its stop means open nothing -> handoff -> tell owner. In hub orquestador (CLI panes only), the worker at its stop means open nothing -> handoff -> tell owner.";

test("20 Stops holds the one exact line for the single-target modes", () => {
  assert.equal(stopsSection().filter((l) => l === SINGLE_TARGET_LINE).length, 1);
});

test("21 Routing and the cross-account Stops rows apply only in hub en paralelo", () => {
  assert.match(stopsSection().join("\n"), /Routing and the cross-account rows of Stops apply only in hub en paralelo\./);
  assert.ok(!/Routing decides in hub en paralelo/.test(life), "the scope is stated once, under Stops");
});

test("22 hub worker at the hub stop opens nothing, writes the handoff and tells the owner", () => {
  const m = stopsSection().join("\n").match(/In hub worker \(sub chats only\), the hub at its stop means ([^.]+)\./);
  assert.ok(m, "hub worker sentence");
  assert.equal(m[1], "open nothing -> handoff -> tell owner");
});

test("23 hub orquestador at the worker stop opens nothing, writes the handoff and tells the owner", () => {
  const m = stopsSection().join("\n").match(/In hub orquestador \(CLI panes only\), the worker at its stop means ([^.]+)\./);
  assert.ok(m, "hub orquestador sentence");
  assert.equal(m[1], "open nothing -> handoff -> tell owner");
});

// ---- failure counter, quota per worker kind, notice, start_session, mode switch, start guard, routing, liveness ----
const lifePlain = () => plainLines(life);
const lineStarting = (prefix) => lifePlain().find((l) => l.startsWith(prefix)) || "";

test("24 one failure counter covers verify and audit failures", () => {
  const counter = lifePlain().find((l) => /failure counter/.test(l)) || "";
  assert.match(counter, /counts every failed check of a task, verify or audit, in order/);
  assert.match(counter, /`audit fail` keeps its actions and adds to the same counter/);
  assert.match(counter, /third failed check runs the `verify fail 3` row/);
  const rows = Object.fromEntries(tableAfter(life, "Lifecycle").body);
  assert.equal(rows["audit fail"], "no commit -> correction -> recheck");
});

test("25 the brief has one Quota line per worker kind with its own numbers", () => {
  const cli = lineStarting("Quota (CLI pane):");
  const chat = lineStarting("Quota (sub chat):");
  assert.match(cli, /95% of your own account, either window \(5-hour or weekly\)/);
  assert.match(chat, /hub account/);
  assert.match(chat, /90% of the 5-hour window or 96% of the weekly window/);
  assert.ok(!/95%/.test(chat), "a sub chat never stops at 95%");
  assert.equal(lifePlain().filter((l) => l.startsWith("Quota")).length, 2);
});

const hubStopLines = (text = life) => stopsSection(text).filter((l) => l.startsWith("- At the hub stop"));
const hubStopLine = () => hubStopLines()[0] || "";
function hubStopProblems(line) {
  const bad = [];
  for (const phrase of [
    "At the hub stop the hub opens no more sub chats and asks live sub chats to stop at a safe point and report (`method/runtime.md`, Quota).",
    "In hub en paralelo new eligible tasks still go to CLI panes and live CLI panes keep working until their own stop",
    "the hub keeps only the work needed to audit, commit and hand off",
    "In hub worker the single-target line below applies.",
  ]) if (!line.includes(phrase)) bad.push(`missing: ${phrase.slice(0, 50)}`);
  if (/launch no more workers|ask live workers/.test(line)) bad.push("stops every worker at the hub stop");
  if (/live CLI panes (?:are asked|stop)/.test(line)) bad.push("asks live CLI panes to stop");
  return bad;
}

test("26 at the hub stop only sub chats stop; in hub en paralelo new tasks still go to CLI panes (S12)", () => {
  const real = hubStopLines();
  assert.equal(real.length, 1, "one hub stop line");
  for (const line of real) assert.deepEqual(hubStopProblems(line), []);
  const rows = Object.fromEntries(tableAfter(life, "Routing").body);
  assert.equal(rows["any, hub at stop"], "CLI pane");
  const line = real[0];
  const mutants = [
    ["launch no more workers for every mode", life.replace(line, line.replace("the hub opens no more sub chats and asks live sub chats", "launch no more workers and ask live workers"))],
    ["scoping dropped", life.replace(line, line.replace("In hub en paralelo new eligible tasks still go to CLI panes and live CLI panes keep working until their own stop; ", ""))],
    ["CLI panes asked to stop", life.replace(line, line.replace("keep working until their own stop", "stop at a safe point and report; live CLI panes stop"))],
    ["a second hub stop line", life.replace(line, line + "\n- At the hub stop launch no more workers and ask live workers to stop.")],
  ];
  for (const [name, text] of mutants) {
    assert.notEqual(text, life, `${name}: the mutation must change the text`);
    assert.ok(hubStopLines(text).some((l) => hubStopProblems(l).length > 0), `${name} was not caught by the hub stop test`);
  }
});

test("27 the notice is restored: handoff file, then a one-line notice, and it is the CLI-at-stop trigger", () => {
  assert.ok(lineStarting("Quota (CLI pane):").includes("write the handoff file, then send the hub a one-line notice"));
  assert.ok(lineStarting("Quota (sub chat):").includes("write the handoff file, then send the hub a one-line notice"));
  assert.match(stopsSection().join("\n"), /trigger for `any, CLI at stop` is that notice or the handoff file in the item folder/);
});

test("28 a sub chat starts with start_session settings that create its worktree and branch", () => {
  const line = lifePlain().find((l) => l.includes("`start_session`") && l.includes("`background`")) || "";
  assert.ok(line.includes('`context: "fresh"`'));
  assert.match(line, /`background` text of at least 80 characters/);
  assert.match(line, /`use_worktree: true` only when the task touches repository files/);
  assert.match(line, /a task with no repository files starts with `use_worktree: false` and its brief names the item folder/);
  assert.match(line, /`source_branch` the base branch/);
  assert.match(line, /the hub records the branch from the result/);
  assert.match(line, /For a CLI pane the hub creates them \(`task start` row\)/);
});

test("29 the hub never changes mode on its own", () => {
  assert.ok(!/switch on your own/i.test(life));
  assert.ok(lifePlain().includes("The hub never changes mode on its own; at its stop it follows `## Stops` and tells the owner.") || lifePlain().some((l) => l.includes("The hub never changes mode on its own; at its stop it follows `## Stops` and tells the owner.")));
});

test("30 a mode starts only on an owner order or a named worker session, not on a plain subagent request", () => {
  const guard = "a request for an ordinary worker subagent is not an order";
  const start = "only when the owner orders a hub mode or names a worker session";
  assert.ok(life.includes(guard) && life.includes(start), "lifecycle.md");
  const body = safeRead("skills/hub-worker/SKILL.md").split(/^---\r?\n/m).slice(2).join("");
  assert.ok(body.includes(guard) && body.includes(start), "hub-worker SKILL.md body");
});

test("31 routing cases cover trigger and no-trigger for each mode, and hub worker prompts hold no other mode's trigger", () => {
  const cases = JSON.parse(safeRead("checks/routing-cases.json") || "[]");
  for (const skill of Object.values(SKILLS)) {
    for (const expect of ["trigger", "no-trigger"]) assert.ok(cases.some((c) => c.skill === skill && c.expect === expect), `${skill} ${expect}`);
  }
  for (const c of cases.filter((x) => x.skill === "hub-worker" && x.expect === "trigger")) {
    assert.ok(!/a la par|modo doble|en paralelo|orquestador/i.test(c.prompt), `hub-worker trigger prompt holds another mode's words: ${c.prompt}`);
  }
});

test("32 liveness trigger map has an entry for each mode, shaped like hub-worker's", () => {
  const map = JSON.parse(safeRead("checks/liveness-triggers.json") || "{}");
  for (const skill of Object.values(SKILLS)) {
    const { class: kind, reason, ...fields } = map[`skill:${skill}`] ?? {};
    assert.deepEqual(fields, { trigger: "none", evidence: "scan:skill", maxAgeDays: 7 }, skill);
    // The modes that run only on their own order are idle by design and say why; the everyday mode is neither.
    if (skill === "hub-worker") assert.deepEqual([kind, reason], [undefined, undefined], skill);
    else {
      assert.equal(kind, "idle-by-design", skill);
      assert.match(reason ?? "", /\S/, skill);
    }
  }
});

test("33 the catalog rows say which account each worker kind runs in", () => {
  const rows = Object.fromEntries(read("catalog/skills.md").split(/\r?\n/).filter((l) => l.startsWith("| `hub-")).map((l) => [l.split("|")[1].trim().replace(/`/g, ""), l]));
  assert.match(rows["hub-worker"], /sub chats? in the hub account/);
  assert.match(rows["hub-paralelo"], /sub chats in the hub account and CLI panes in the worker account/);
  assert.match(rows["hub-orquestador"], /CLI panes in the worker account/);
});

test("34 no two hub routing cases share a prompt", () => {
  const cases = JSON.parse(safeRead("checks/routing-cases.json") || "[]").filter((c) => Object.values(SKILLS).includes(c.skill));
  const prompts = cases.map((c) => c.prompt.toLowerCase());
  assert.equal(new Set(prompts).size, prompts.length, "a prompt used for two hub modes routes to a tie");
});

// ---- lint micro-corrections: sentences it must fail and sentences it must pass ----
const insertLine = (line) => applyMutant(context(), ["inserted", "life", "\n## Lifecycle\n", `\n- ${line}\n\n## Lifecycle\n`]);
const MUST_FAIL = [
  "At 90% the worker stops.",
  "At the worker stop in hub en paralelo, open nothing.",
  "In hub en paralelo, when the worker is at its stop, open nothing.",
  "Close the pane prior to the handoff.",
  "Commit now. The audits run later.",
  "At the hub stop launch no more workers and ask live workers to stop.",
  "When usage hits 90%, the worker stops.",
  "The hub stops at 96% of the weekly window.",
];
const MUST_PASS = [
  "At both stops in hub en paralelo, open nothing.",
  "In hub orquestador, do not open a sub chat.",
  "Hub orquestador never opens a sub chat.",
  "In hub worker the hub never opens a CLI pane.",
  "On LOW memory nothing opens.",
  "In hub worker open no CLI panes; in hub orquestador open CLI panes.",
  "The worker stops at the worker stop and the hub at the hub stop, each at a safe point.",
];

test("35 the lint fails each sentence that contradicts the tables", () => {
  for (const line of MUST_FAIL) assert.ok(lint(insertLine(line)).length > 0, `not caught: ${line}`);
});

test("36 the lint passes each correct sentence that uses the same words", () => {
  for (const line of MUST_PASS) assert.deepEqual(lint(insertLine(line)), [], `false positive: ${line}`);
});

test("37 a heading counts only with 0 to 3 spaces of indent", () => {
  for (const pad of ["", " ", "  ", "   "]) {
    const h = (name) => `${pad}## ${name}`;
    const label = JSON.stringify(pad);
    assert.deepEqual(sectionLines(`${h("A")}\nx\n${h("B")}\ny`, "A"), ["x"], `section ${label}`);
    assert.deepEqual(tableAfter(`${h("A")}\n| h |\n| v |`, "A")?.body, [["v"]], `table start ${label}`);
    assert.equal(tableAfter(`## A\n${h("B")}\n| h |`, "A"), null, `table end ${label}`);
    assert.deepEqual(tableProblems(`## Stops\n${h("Notes")}\n| h |`), ["table under ## Notes"], `table heading ${label}`);
    assert.deepEqual(percentProblems(`## A\n${h("Owner words")}\n9%`), [], `percentages ${label}`);
    assert.deepEqual(proseLines(`## A\n${h("Owner words")}\nx`), [], `prose ${label}`);
    assert.deepEqual(plainLines(h("A")), [], `plain lines ${label}`);
  }
  for (const pad of ["    ", "     ", "\t", "  \t"]) {
    const h = (name) => `${pad}## ${name}`;
    const label = JSON.stringify(pad);
    assert.equal(sectionLines(`${h("A")}\nx`, "A"), null, `section start ${label}`);
    assert.deepEqual(sectionLines(`## A\nx\n${h("B")}\ny`, "A"), ["x", h("B"), "y"], `section end ${label}`);
    assert.equal(tableAfter(`${h("A")}\n| h |`, "A"), null, `table start ${label}`);
    assert.deepEqual(tableAfter(`## A\n${h("B")}\n| h |`, "A")?.header, ["h"], `table end ${label}`);
    assert.deepEqual(tableProblems(`## Stops\n${h("Notes")}\n| h |`), [], `table heading ${label}`);
    assert.equal(percentProblems(`## A\n${h("Owner words")}\n9%`).length, 1, `percentages ${label}`);
    assert.deepEqual(proseLines(`## A\n${h("Owner words")}\nx`), ["## Owner words", "x"], `prose ${label}`);
    assert.deepEqual(plainLines(h("A")), ["## A"], `plain lines ${label}`);
  }
});

test("38 an execution.md mutant changes the real hub section, not an earlier example or mention", () => {
  const earlier = "~~~text\n## Hub and worker session\nOnly on the owner's order: never commit, stop at their quota\n~~~\nSee /hub-orquestador.\n\n";
  const ctx = context();
  ctx.execRaw = earlier + ctx.execRaw;
  assert.deepEqual(lint(ctx), [], "the earlier text is clean");
  const missed = MUTANTS.filter((m) => m[1] === "execRaw" && lint(applyMutant(ctx, m)).length === 0).map((m) => m[0]);
  assert.deepEqual(missed, [], "mutants not caught");
  const broken = applyMutant(ctx, ["broken hub section", "execRaw", "/hub-orquestador", "/oops"]);
  assert.deepEqual(hubSectionProblems(broken.execRaw), ["/hub-orquestador"]);
});

const ROLES_LINE = "## Roles and models";
const HUB_LINE = "## Hub and worker session";
const COMMAND_LINE = "Only on the owner's order: `/hub-worker`, `/hub-paralelo` or `/hub-orquestador`; workers never commit.";
for (const [name, example] of [
  ["the Roles line, the hub heading and a command line", [ROLES_LINE, HUB_LINE, COMMAND_LINE]],
  ["the hub heading, a command line and the Roles line", [HUB_LINE, COMMAND_LINE, ROLES_LINE]],
  ["only the Roles line", [ROLES_LINE]],
]) {
  test(`39 the hub section check holds with an earlier backtick example: ${name}`, () => {
    checkHubSection(`\`\`\`\n${example.join("\n")}\n\`\`\`\n\n${read("method/execution.md")}`);
  });
}

test("40 each missing command is reported, also when a path holds its name", () => {
  for (const command of ["/hub-worker", "/hub-paralelo", "/hub-orquestador"]) {
    const { execRaw } = applyMutant(context(), ["a removed command", "execRaw", `\`${command}\``, ""]);
    assert.deepEqual(hubSectionProblems(execRaw), [command], `${command} removed`);
  }
});

test("41 correction round, plain-command validator and read-only board rules are stated", () => {
  assert.match(life, /correction round continues in the session that did the work while that session is open/);
  assert.match(life, /at least 3 minutes after the close, in a new pane or in a worker subagent of the hub/);
  assert.match(life, /one per line and each line run as its own call, with no `bash -c`, quotes, variables or `&&`/);
  const brief = walk(life).filter((e) => e.inBrief).map((e) => e.l).join("\n");
  assert.match(brief, /Board files are read-only for you: write only the files you own, your own report and your handoff file\./);
});
