import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "check-audit.mjs");
const TEMPLATE = path.join(here, "..", "..", "templates", "audit.md");
const SKILL = path.join(here, "SKILL.md");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "check-audit-"));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const run = (...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { status: r.status, stdout: r.stdout.replace(/\r\n/g, "\n"), stderr: r.stderr };
};

const HEADER = "| Task | State | Validator | Expected | Updated |\n| --- | --- | --- | --- | --- |";
const ROWS = [
  "| A1 Final suite (Done means) | done | `npm test` | `0 failed` | 2026-12-15 |",
  "| A2 Squash to delivery branch (delivery strategy) | pending | `git rev-list --count main..work` | `1` | 2026-12-15 |",
  "| A3 Live run on real data (S2) | in progress | `node e2e/check.js` | 0 unclassified | 2026-12-15 |",
];
const table = (rows, header = HEADER) => [header, ...rows].join("\n");
const audit = ({ updated = "Updated: 2026-12-15 10:00 (created)", plan = "Plan: none (single board)", body = table(ROWS) } = {}) =>
  ["# Final review - Sample", updated, plan, "", body, ""].filter((l) => l !== null).join("\n");
const STATUS = [
  "# Sample", "",
  "| Task | State | Validator | Expected | Detail | Updated |",
  "| --- | --- | --- | --- | --- | --- |",
  "| T1 Build (S1) | done | `npm test` | `0 failed` | S1 | 2026-12-15 |",
  "| Final review (AUDIT.md) | pending | `node check-audit.mjs .` | `AUDIT OK` | AUDIT.md | 2026-12-15 |", "",
].join("\n");
const planDoc = (cells) => [
  "# Plan", "", "## Final review", HEADER,
  ...cells.map((c) => `| ${c} | pending | \`x\` | y | 2026-12-15 |`), "",
].join("\n");

const NAME = "100 - Sample";
function makeItem({ status = STATUS, auditText = audit(), plan = null } = {}) {
  const dir = path.join(fs.mkdtempSync(path.join(tmpRoot, "i-")), NAME);
  fs.mkdirSync(dir);
  if (status !== null) fs.writeFileSync(path.join(dir, "STATUS.md"), status);
  if (auditText !== null) fs.writeFileSync(path.join(dir, "AUDIT.md"), auditText);
  if (plan !== null) fs.writeFileSync(path.join(dir, "plan.md"), plan);
  return dir;
}
const failText = (name, ...reasons) => [`AUDIT FAIL ${name}`, ...reasons.map((r) => `- ${r}`)].join("\n") + "\n";
const expectFail = (r, name, ...reasons) => {
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, failText(name, ...reasons));
};
const itemWith = (rows) => run(makeItem({ auditText: audit({ body: table(rows) }) }));
const FIXED = "| A1 Final suite (Done means) | done | `npm test` | `0 failed` | 2026-12-15 |";

// ---- item (S1) ----
test("item pass case prints AUDIT OK and wrong usage exits 2", () => {
  const plan = planDoc(ROWS.map((r) => r.split("|")[1].trim()));
  const r = run(makeItem({ auditText: audit({ plan: "Plan: plan.md" }), plan }));
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout, `AUDIT OK ${NAME}: 3 rows (1 done)\n`);
  const u = run();
  assert.equal(u.status, 2);
  assert.match(u.stderr, /Usage/);
});

test("item without STATUS.md fails", () => {
  expectFail(run(makeItem({ status: null })), NAME, "no task table (STATUS.md)");
});

test("item without AUDIT.md fails", () => {
  expectFail(run(makeItem({ auditText: null })), NAME, "no audit table (AUDIT.md)");
});

test("item without an Updated line fails", () => {
  expectFail(run(makeItem({ auditText: audit({ updated: null }) })), NAME, "no Updated: line");
});

test("item without a Plan line fails", () => {
  expectFail(run(makeItem({ auditText: audit({ plan: null }) })), NAME, "no Plan: line");
});

test("item with a wrong header fails", () => {
  const body = table(["| A1 Final suite (Done means) | done | `npm test` | 2026-12-15 |"], "| Task | State | Validator | Updated |\n| --- | --- | --- | --- |");
  expectFail(run(makeItem({ auditText: audit({ body }) })), NAME, "header is not Task, State, Validator, Expected, Updated");
});

test("item with zero rows fails", () => {
  expectFail(itemWith([]), NAME, "no rows");
});

test("item without a pointer row in STATUS.md fails", () => {
  const status = STATUS.split("\n").filter((l) => !l.includes("AUDIT.md")).join("\n");
  expectFail(run(makeItem({ status })), NAME, "no pointer row in STATUS.md");
});

test("item whose board Task cells drift from the plan fails", () => {
  const cells = ROWS.map((r) => r.split("|")[1].trim());
  const plan = planDoc([cells[0], cells[1], "A4 Publish (owner rule)"]);
  const r = run(makeItem({ auditText: audit({ plan: "Plan: plan.md" }), plan }));
  expectFail(r, NAME, "board Task cells differ from the plan Final review (missing: A4; extra: A3)");
});

test("item naming a plan file that does not exist fails", () => {
  expectFail(run(makeItem({ auditText: audit({ plan: "Plan: gone.md" }) })), NAME, "plan file not found: gone.md");
});

test("item with Plan: none skips the plan comparison", () => {
  const r = run(makeItem({ auditText: audit({ plan: "Plan: none (plan.md is not compared)" }), plan: planDoc(["Z9 Other (R1)"]) }));
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout, `AUDIT OK ${NAME}: 3 rows (1 done)\n`);
});

// ---- row (S2) ----
test("row pass case accepts every state and prints the done count", () => {
  const rows = [
    FIXED,
    "| A2 Second (S1) | in progress | `node a.js` | `ok` | 2026-12-15 |",
    "| A3 Third (R1) | pending | `node b.js` | `ok` | 2026-12-15 |",
    "| A4 Fourth (R2) | question | `node c.js` | `ok` | 2026-12-15 |",
    "| A5 Fifth (R3) | blocked | `node d.js` | `ok` | 2026-12-15 |",
    "| A6 Sixth | dropped - superseded by A2 | | | |",
  ];
  const r = itemWith(rows);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout, `AUDIT OK ${NAME}: 6 rows (1 done)\n`);
});

test("row with a state outside the list fails", () => {
  const rows = [FIXED, "| A2 Second (S1) | finished | `node a.js` | `ok` | 2026-12-15 |"];
  expectFail(itemWith(rows), NAME, 'A2: state "finished" is not one of done, in progress, pending, question, blocked, dropped');
});

test("row dropped without a reason fails", () => {
  expectFail(itemWith([FIXED, "| A2 Second | dropped | | | |"]), NAME, "A2: dropped needs a reason");
});

test("row dropped with a reason is exempt from the other rules", () => {
  const r = itemWith([FIXED, "| A2 Second | dropped (replaced by A1) | no command | | not a date |"]);
  assert.equal(r.status, 0, r.stdout);
});

test("row whose validator holds no backticked command fails", () => {
  const rows = [FIXED, "| A2 Second (S1) | pending | run the tests | `ok` | 2026-12-15 |"];
  expectFail(itemWith(rows), NAME, "A2: validator has no backticked command");
});

test("row with an empty Expected fails", () => {
  const rows = [FIXED, "| A2 Second (S1) | pending | `node a.js` | | 2026-12-15 |"];
  expectFail(itemWith(rows), NAME, "A2: Expected is empty");
});

test("row with a bad Updated date fails", () => {
  const rows = [FIXED, "| A2 Second (S1) | pending | `node a.js` | `ok` | 15/12/2026 |"];
  expectFail(itemWith(rows), NAME, "A2: Updated is not YYYY-MM-DD");
});

test("row whose Task cell has no source fails", () => {
  const rows = [FIXED, "| A2 Second | pending | `node a.js` | `ok` | 2026-12-15 |"];
  expectFail(itemWith(rows), NAME, "A2: Task cell does not end with (<source>)");
});

test("row with a duplicate Task id fails", () => {
  const rows = [FIXED, "| A1 Again (S1) | pending | `node a.js` | `ok` | 2026-12-15 |"];
  expectFail(itemWith(rows), NAME, "A1: duplicate Task id");
});

// ---- plan (S3) ----
const planFile = (text) => {
  const f = path.join(fs.mkdtempSync(path.join(tmpRoot, "p-")), "feature.md");
  fs.writeFileSync(f, text);
  return f;
};
const TASKS = ["## Tasks", "| Task | State | Validator | Expected | Detail | Updated |", "| --- | --- | --- | --- | --- | --- |",
  "| T1 Build | pending | `npm test` | `0 failed` | S1 | 2026-12-15 |", ""].join("\n");

test("plan without a Tasks table is skipped", () => {
  const r = run("--plan", planFile("# Plan\n\n## Tasks\nnone yet\n"));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "AUDIT SKIP feature.md: no task table\n");
});

test("plan with Tasks and no Final review fails", () => {
  expectFail(run("--plan", planFile(`# Plan\n\n${TASKS}`)), "feature.md", "no final review table");
});

test("plan whose Final review header lacks Expected fails", () => {
  const fr = "## Final review\n| Task | State | Validator | Detail |\n| --- | --- | --- | --- |\n| A1 Suite (Done means) | pending | `npm test` | S1 |\n";
  expectFail(run("--plan", planFile(`${TASKS}\n${fr}`)), "feature.md", "Final review header lacks Expected");
});

test("plan accepts S# or Done means in Detail as the source", () => {
  const head = "## Final review\n| Task | State | Validator | Expected | Detail |\n| --- | --- | --- | --- | --- |\n";
  const ok = `${head}| A1 Suite | pending | \`npm test\` | \`0 failed\` | S1; depends on T1 |\n| A2 Audit | pending | \`ls audits\` | \`ok\` | Done means |\n`;
  const good = run("--plan", planFile(`${TASKS}\n${ok}`));
  assert.equal(good.status, 0, good.stdout);
  assert.equal(good.stdout, "AUDIT OK feature.md: 2 rows\n");
  const bad = `${head}| A1 Suite | pending | \`npm test\` | \`0 failed\` | depends on T1 |\n`;
  expectFail(run("--plan", planFile(`${TASKS}\n${bad}`)), "feature.md", "A1: Task cell does not end with (<source>)");
});

test("plan pass case with an Updated column", () => {
  const fr = `## Final review\n${table(ROWS.slice(0, 2))}\n`;
  const r = run("--plan", planFile(`${TASKS}\n${fr}`));
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout, "AUDIT OK feature.md: 2 rows\n");
});

// ---- template (S4) and docs (S5) ----
test("template rows pass the row rules", () => {
  const lines = fs.readFileSync(TEMPLATE, "utf8").split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith("| Task |"));
  assert.ok(start >= 0, "template has a Task table");
  let end = start;
  while (end < lines.length && lines[end].startsWith("|")) end++;
  const r = run(makeItem({ auditText: audit({ body: lines.slice(start, end).join("\n") }) }));
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^AUDIT OK 100 - Sample: 7 rows \(0 done\)$/m);
});

test("docs SKILL.md names the check script and its pass line", () => {
  const text = fs.readFileSync(SKILL, "utf8");
  assert.match(text, /check-audit\.mjs/);
  assert.match(text, /AUDIT OK/);
});

// ---- correction batch ----
const taskCells = ROWS.map((r) => r.split("|")[1].trim());

test("item pointer row needs AUDIT.md in the Task cell, not in another cell", () => {
  const status = STATUS.replace("| Final review (AUDIT.md) |", "| Final review |");
  assert.ok(status.includes("| AUDIT.md |"), "fixture keeps AUDIT.md in a Detail cell");
  expectFail(run(makeItem({ status })), NAME, "no pointer row in STATUS.md");
});

test("item Plan line with prose and backticks around the path still compares", () => {
  const plan = planDoc([taskCells[0], taskCells[1], "A4 Publish (owner rule)"]);
  const r = run(makeItem({ auditText: audit({ plan: "Plan: see `plan.md` (source)" }), plan }));
  expectFail(r, NAME, "board Task cells differ from the plan Final review (missing: A4; extra: A3)");
});

test("item Plan line that is neither none nor a .md path fails", () => {
  expectFail(run(makeItem({ auditText: audit({ plan: "Plan: TBD" }) })), NAME, "Plan: must be none or a .md path");
});

test("item pairing finds the plan Task column by header name", () => {
  const plan = ["# Plan", "", "## Final review", "| State | Task | Validator | Expected | Updated |", "| --- | --- | --- | --- | --- |",
    ...taskCells.map((c) => `| pending | ${c} | \`x\` | y | 2026-12-15 |`), ""].join("\n");
  const r = run(makeItem({ auditText: audit({ plan: "Plan: plan.md" }), plan }));
  assert.equal(r.status, 0, r.stdout);
});

test("row ids skip a leading new marker", () => {
  const rows = [FIXED, "| new A2 Second (S1) | pending | `node a.js` | `ok` | 2026-12-15 |", "| new A3 Third (S1) | pending | `node b.js` | `ok` | 2026-12-15 |"];
  const r = itemWith(rows);
  assert.equal(r.status, 0, r.stdout);
});

test("row ids skip a leading symbol marker", () => {
  const mark = "\u{1F195}";
  const rows = [FIXED, `| ${mark} A4 Fourth (S1) | pending | \`node a.js\` | \`ok\` | 2026-12-15 |`, `| ${mark} A5 Fifth (S1) | pending | \`node b.js\` | \`ok\` | 2026-12-15 |`];
  const r = itemWith(rows);
  assert.equal(r.status, 0, r.stdout);
});

test("row with a new marker still collides with the same id", () => {
  const rows = [FIXED, "| new A1 Again (S1) | pending | `node a.js` | `ok` | 2026-12-15 |"];
  expectFail(itemWith(rows), NAME, "A1: duplicate Task id");
});

test("row state must end the cell or be followed by a separator", () => {
  const bad = ["pending validation", "done-ish", "done, not run"];
  const rows = [FIXED, ...bad.map((s, i) => `| A${i + 2} Row (S1) | ${s} | \`node a.js\` | \`ok\` | 2026-12-15 |`)];
  const states = "done, in progress, pending, question, blocked, dropped";
  expectFail(itemWith(rows), NAME, ...bad.map((s, i) => `A${i + 2}: state "${s}" is not one of ${states}`));
  const good = ["done (ran)", "blocked: waiting", "pending - later", "in progress \u2014 now"];
  const ok = itemWith([FIXED, ...good.map((s, i) => `| A${i + 2} Row (S1) | ${s} | \`node a.js\` | \`ok\` | 2026-12-15 |`)]);
  assert.equal(ok.status, 0, ok.stdout);
});

test("row Updated must be a real calendar date", () => {
  const rows = [FIXED, "| A2 Second (S1) | pending | `node a.js` | `ok` | 2026-13-45 |", "| A3 Third (S1) | pending | `node b.js` | `ok` | 2026-02-30 |"];
  expectFail(itemWith(rows), NAME, "A2: Updated is not YYYY-MM-DD", "A3: Updated is not YYYY-MM-DD");
});

test("plan Final review with a header and no rows fails", () => {
  const fr = "## Final review\n| Task | State | Validator | Expected |\n| --- | --- | --- | --- |\n";
  expectFail(run("--plan", planFile(`${TASKS}\n${fr}`)), "feature.md", "no rows");
});

test("plan headings may carry a suffix such as Tasks (wave 1)", () => {
  expectFail(run("--plan", planFile(TASKS.replace("## Tasks", "## Tasks (wave 1)"))), "feature.md", "no final review table");
});

test("plan Final review (delivery) heading is found", () => {
  const fr = `## Final review (delivery)\n${table(ROWS.slice(0, 2))}\n`;
  const r = run("--plan", planFile(`${TASKS}\n${fr}`));
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout, "AUDIT OK feature.md: 2 rows\n");
});

test("plan fence closes only on the same character and at least the same length", () => {
  const fake = "## Final review\n| Task | State | Validator | Expected |\n| --- | --- | --- | --- |\n| X1 Fake | pending | none | |\n";
  const text = `${TASKS}\n## Example\n\`\`\`\`\n\`\`\`\n${fake}\`\`\`\`\n\n## Final review\n${table(ROWS.slice(0, 2))}\n`;
  const r = run("--plan", planFile(text));
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout, "AUDIT OK feature.md: 2 rows\n");
});
