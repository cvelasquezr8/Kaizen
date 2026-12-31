// Read-only validator for CORE.md. Usage: node checks/check-core.mjs [--strict] [repoDir]
// --strict: every pointer target must exist (pending count must be 0).
// Repo root: argument, else KAIZEN_ROOT, else the parent of this folder.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Private names (company, client, person) live in an untracked local file, one term per line.
const termsFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "private-terms.local.txt");
const PRIVATE_TERMS = fs.existsSync(termsFile)
  ? fs.readFileSync(termsFile, "utf8").split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith("#"))
  : [];
if (!PRIVATE_TERMS.length) {
  if (process.env.KAIZEN_ALLOW_NO_PRIVATE_TERMS === "1") console.log("NOTE no private-terms.local.txt: name scan uses generic patterns only");
  else {
    console.log("FAIL private-terms.local.txt missing or empty (set KAIZEN_ALLOW_NO_PRIVATE_TERMS=1 to run with generic patterns only)");
    console.log("CORE FAIL");
    process.exit(1);
  }
}
const hasPrivate = (s) => PRIVATE_TERMS.some((t) => s.toLowerCase().includes(t));

const args = process.argv.slice(2);
const strict = args.includes("--strict");
const repo = args.find((a) => !a.startsWith("--")) || process.env.KAIZEN_ROOT || path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const raw = fs.readFileSync(path.join(repo, "CORE.md"));
const text = raw.toString("utf8");
let ok = true;
const line = (pass, msg) => { console.log(`${pass ? "PASS" : "FAIL"} ${msg}`); if (!pass) ok = false; };

// 1. size
line(raw.length <= 16000, `1 size: ${raw.length} bytes, ~${Math.round(raw.length / 4)} tokens (limit 16000)`);

// 2. headings
const headings = ["Lanes", "Who decides", "Never", "Planning gate (Item lane)", "Done means", "Safety",
  "Memory and brain", "Code", "Replies", "Learning", "When X, read Y"];
const lines = text.split(/\r?\n/);
const found = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.startsWith("## ")).map(({ l, i }) => ({ h: l.slice(3).trim(), i }));
const exactOnce = headings.every((h) => found.filter((f) => f.h === h).length === 1);
const order = found.map((f) => f.h).join("|") === headings.join("|");
line(exactOnce && order, `2 headings: ${found.length} found, each of 11 exactly once, in order=${order}`);

const section = (name) => {
  const s = found.find((f) => f.h === name);
  if (!s) return [];
  const next = found.find((f) => f.i > s.i);
  return lines.slice(s.i + 1, next ? next.i : lines.length);
};

// 3. required phrases per section (each phrase encodes one rule; case-sensitive)
const required = {
  Header: ["~/.claude/CLAUDE.md", "Information only", "KAIZEN_ROOT", "relative to the Kaizen repo root",
    "Status: v1 (method docs, templates, roadmap and changelog exist).", "a marked rule binds in full"],
  Lanes: ["Kaizen: Answer", "Kaizen: Change", "Kaizen: Item", "read-only", "Writes no project files", "Memory saves are always allowed",
    "a validator command and an `Expected:` line", "Close with \"Done means\"", "discovery gate", "exact words", "Item-only"],
  "Who decides": ["The owner decides product and business questions", "strongest model at high effort", "latest Opus model", "The orchestrator owns git",
    "Sonnet at high effort", "Workers never commit", "Workers never decide", "never authored the work",
    "beat any installed skill", "Map that skill's steps onto these roles", "on your own", "never wait for the owner to name a skill"],
  Never: ["Never merge into a shared target branch", "without the owner's explicit order", "Never offer either",
    "Never push, and never commit outside an approved plan's local work-unit commits on the feature branch", "Never add Co-Authored-By or any AI attribution", "Conventional Commits",
    "Never clone, commit or push in a new project before the owner says which GitHub account to use", "per folder",
    "never change the global identity", "Never read, print or commit secrets", "Never put internal ids",
    "fixture names", "log and error messages", "commit messages", "Never create files, folders or scaffolding outside the approved work",
    "Never reformat untouched code", "Never install a skill, plugin or tool before checking", "Never trust an owner answer"],
  "Planning gate (Item lane)": ["Clean goal", "verbatim", "`VERIFIED`", "`OWNER-SAID`", "`ASSUMED`", "`GAP`", "Gap register",
    "A plan with open blocking gaps is not approved", "only findings the finding verifier confirms", "The score is advice", "(90/100 expected)", "every hard gate of the plan lint passes", "every confirmed cutting finding is fixed", "one recheck by a blind model that did not write the plan finds those fixes in place. (in part)", "Teach-back", "rounds of numbered questions", "recommended answer",
    "never renamed, translated or deleted", "becomes `dropped` with its reason", "A `done` row without a validator is not done",
    "paired final-review (audit) table"],
  "Done means": ["validator ran and passed", "Auditors reported by risk tier", "one blind `critic`", "three one-lens agents when the diff touches `hooks/`", "`risk high, three-agent panel`", "the task stays \"pending validation\", never approved",
    "only CONFIRMED ones reopen the task", "REFUTED findings are listed with their reason", "UNPROVEN findings do not block",
    "N reported, M unique, K confirmed", "One correction batch, then one recheck", "one more correction is allowed",
    "the task stays `partial` with the open finding named", "the task table is updated and shown to the owner"],
  Safety: ["Confirm destructive, irreversible or outward actions first", "least destructive", "kill only orphan processes",
    "do not start the work", "heaviest processes", "one test suite at a time", "Never poll", "watchdog",
    "announces a session change", "90% of the 5-hour usage quota", "96% of the weekly quota", "exact resume point"],
  "Memory and brain": ["Engram", "always in sync", "One memory project per workspace", "refresh the mirror at every task transition",
    "Write a session summary before saying done", "in the same turn", "state in one line where it stopped before acting",
    "log the next step and save memory", "Docs first, code second", "works the same without a brain", "technical doc",
    "business-logic doc", "domain axes"],
  Code: ["CRLF line endings", "`*.sh`", "`.husky/*`", "Smallest complete change", "Never cut validation, error handling or security",
    "Zero lint warnings on the changed lines", "do not fix them unasked", "English identifiers and comments",
    "what was skipped or not checked, and any risk"],
  Replies: ["Answer first", "Chat in the owner's language", "Artifacts (code, docs, commits) in English",
    "specs quote the owner verbatim, in the owner's language", "One question at a time, then wait", "Verify before agreeing",
    "show the evidence", "Show the task table at every task transition"],
  Learning: ["No new lesson goes into this file", "becomes a skill first", "it becomes a script", "a hook runs it",
    "a probe on the same task with the same model", "`lessons/`", "The improvement loop runs only on a signal",
    "an owner correction", "a CONFIRMED finding",
    "One that must be a skill, script or hook goes, with the owner's OK, into the store of this machine (`tools/project`), never into a repository.",
    "inside one project also something that repeats there, for that project only"],
};
const bodies = { Header: lines.slice(0, found[0] ? found[0].i : lines.length) };
for (const h of headings) bodies[h] = section(h);
const missing = [];
for (const [name, phrases] of Object.entries(required)) {
  const body = (bodies[name] || []).join("\n");
  for (const p of phrases) if (!body.includes(p)) missing.push(`${name}: "${p}"`);
}
const neverBullets = section("Never").filter((l) => l.startsWith("- "));
const noNegation = neverBullets.filter((b) => !/\b(never|do not|no|unless|without|only)\b/i.test(b));
line(missing.length === 0 && neverBullets.length === 10 && noNegation.length === 0,
  `3 required phrases: ${Object.values(required).flat().length} checked, ${missing.length} missing; never bullets=${neverBullets.length} (want 10), without negation=${noNegation.length}`);
for (const m of missing) console.log(`  missing ${m}`);
for (const b of noNegation) console.log(`  no negative word: ${b.slice(0, 70)}`);

// 4. pointer table, exact canonical rows
const canonical = [
  ["Unsure which lane fits", "`method/lanes.md`"],
  ["Starting an Item, research, claim tags, gaps, teach-back", "`method/discovery.md`"],
  ["Writing a task table, validators, receiving owner evidence, closing an item, notes-repo hygiene", "`method/planning.md`"],
  ["Roles and models, TDD, code details (lint, CRLF exceptions, comments), relaying a blocking choice", "`method/execution.md`"],
  ["Closing a task, auditors, finding verifier, corrections", "`method/judges.md`"],
  ["An owner correction, a CONFIRMED finding, improving the method", "`method/improve-loop.md`"],
  ["Memory, item folder or brain, gaps", "`method/brain.md`"],
  ["Git, branches, commits, merge rules, secrets, destructive actions", "`method/safety.md`"],
  ["Free-RAM checks, quota, handoff, Windows and macOS", "`method/runtime.md`"],
  ["Writing technical or business docs", "`method/docs.md`"],
  ["A task matches a skill, plugin, agent, MCP server, hook or tool: use it on your own, never wait for the owner to name it; how to get it (guidance)", "`catalog/*.md`"],
  ["Templates for goal, brief, gaps, task table, audit", "`templates/`"],
  ["Future plans", "`ROADMAP.md`"],
  ["Why the method changed", "`CHANGELOG.md`"],
  ["Rules that apply only to this project", "`.kaizen/overrides.md` in the project root, when it exists (it survives core refresh and reinstall)"],
  ["The plan judge: rubric, scoring, approval bar, when it is skipped", "`method/plan-judge.md`"],
  ["Setting a risk flag, the challenge step", "`method/risk.md`"],
  ["Writing a worker brief", "`method/worker-brief.md`"],
  ["Recording, placing or retiring a lesson", "`method/lessons.md`"],
  ["Writing, running or scoring a hidden judge", "`method/hidden-judge.md`"],
  ["Watching a background worker", "`method/watchdog.md`"],
];
const tbl = section("When X, read Y").filter((l) => l.startsWith("|"));
const rows = tbl.slice(2).map((l) => l.split("|").map((c) => c.trim()).slice(1, -1));
const badRows = canonical.map((c, i) => (rows[i] && rows[i][0] === c[0] && rows[i][1] === c[1] ? null : i + 1)).filter(Boolean);
line(tbl.length > 1 && tbl[0].replace(/\s/g, "") === "|When|Read|" && rows.length === 21 && badRows.length === 0,
  `4 pointer table: ${rows.length} rows, mismatching rows [${badRows.join(",")}] against the canonical list`);
let pending = 0;
const exists = (i) => {
  const t = canonical[i][1].replace(/`/g, "");
  if (t.startsWith(".kaizen/overrides.md")) return true; // optional per-project file: nothing to install
  if (t === "catalog/*.md") { const d = path.join(repo, "catalog"); return fs.existsSync(d) && fs.readdirSync(d).some((f) => f.endsWith(".md")); }
  if (t === "templates/") { const d = path.join(repo, "templates"); return fs.existsSync(d) && fs.readdirSync(d).length > 0; }
  return fs.existsSync(path.join(repo, t));
};
canonical.forEach((c, i) => {
  const e = exists(i);
  if (!e) pending++;
  console.log(`  ${e ? "exists " : "pending"} ${c[1].replace(/`/g, "")}`);
});
console.log(`  pending count: ${pending} of 21 (${strict ? "strict: must be 0" : "allowed now"})`);
if (strict) line(pending === 0, `4b strict pointer targets: ${pending} pending`);

// 5. CRLF only
const s = raw.toString("latin1");
const lf = (s.match(/\n/g) || []).length, crlf = (s.match(/\r\n/g) || []).length, cr = (s.match(/\r/g) || []).length;
line(lf > 0 && lf === crlf && cr === crlf, `5 CRLF only: ${crlf} CRLF, ${lf - crlf} bare LF, ${cr - crlf} bare CR`);

// 6. scope scan
const problems = [];
if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(text)) problems.push("email");
if (/[A-Z]:[\\/]/.test(text)) problems.push("drive-letter path");
if (/(^|[\s"'`(])\/(Users|home)\//.test(text)) problems.push("/Users/ or /home/ path");
if (/(?<![A-Za-z0-9])sk-[A-Za-z0-9]{6,}/.test(text)) problems.push("secret sk-");
if (/ghp_[A-Za-z0-9]/.test(text)) problems.push("secret ghp_");
if (/AKIA[0-9A-Z]{6,}/.test(text)) problems.push("secret AKIA");
if (text.includes("-----BEGIN")) problems.push("secret -----BEGIN");
if (hasPrivate(text)) problems.push("private term");
if (/[^\x00-\x7f]/.test(text)) problems.push("non-ASCII");
line(problems.length === 0, `6 scope scan: ${problems.length ? problems.join(", ") : "clean"}`);

// 7. catalog consistency: names with decision exclude or replace must not appear
const norm = (x) => x.toLowerCase().replace(/[-_\s]+/g, " ").trim();
const bad = new Set();
const cdir = path.join(repo, "catalog");
for (const f of fs.readdirSync(cdir).filter((x) => x.endsWith(".md"))) {
  for (const l of fs.readFileSync(path.join(cdir, f), "utf8").split(/\r?\n/)) {
    if (!l.startsWith("|") || /^\|\s*-/.test(l)) continue;
    const c = l.split(/(?<!\\)\|/).map((x) => x.trim());
    const decision = c[c.length - 3]; // layout: "", Name, Source, When, How, Use, Decision, Why, ""
    if (c[1] === "Name" || !/^(exclude|replace)$/.test(decision)) continue;
    bad.add(c[1].replace(/`/g, ""));
  }
}
const ticks = new Set([...text.matchAll(/`([^`]+)`/g)].map((m) => norm(m[1])));
const ntext = norm(text);
const named = [];
for (const name of bad) {
  const bases = name.includes("@") ? [name, name.split("@")[0]] : [name];
  for (const b of bases) {
    const n = norm(b);
    const specific = /[-:@\s]/.test(b);
    const re = new RegExp(`(?<![a-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`);
    // plain-word bases (for example the word "learned") count only as backticked tokens
    if (ticks.has(n) || (specific && re.test(ntext))) { named.push(name); break; }
  }
}
line(named.length === 0, `7 catalog consistency: ${bad.size} excluded/replaced names checked, named in CORE: ${named.length ? named.join(", ") : "none"}`);

// 8. every section body is non-empty
const empty = headings.filter((h) => bodies[h].filter((l) => l.trim()).length < 2);
line(empty.length === 0, `8 sections non-empty: ${headings.length - empty.length}/${headings.length}${empty.length ? ", empty: " + empty.join(", ") : ""}`);

console.log(ok ? "CORE OK" : "CORE FAIL");
process.exit(ok ? 0 : 1);
