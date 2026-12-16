// Read-only validator of final-review (audit) tables. No dependencies.
// Usage: node check-audit.mjs <item-dir>   |   node check-audit.mjs --plan <feature-doc.md>
// Exit: 0 pass or skip, 1 findings, 2 wrong usage.
import fs from "node:fs";
import path from "node:path";

const USAGE = "Usage: node check-audit.mjs <item-dir> | node check-audit.mjs --plan <feature-doc.md>";
const BOARD_HEADER = ["Task", "State", "Validator", "Expected", "Updated"];
const STATES = ["done", "in progress", "pending", "question", "blocked", "dropped"];
// The state word ends the cell or is followed by a separator: "done", "done (ran)", "blocked: waiting", "dropped - reason".
const STATE_RE = /^(in progress|done|pending|question|blocked|dropped)(?:$|:|\s+[(\-\u2013\u2014:])/;
const stateWord = (cell) => cell.toLowerCase().match(STATE_RE)?.[1];
const validDate = (s) => {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
};
// First word of the Task cell after leading markers ("new", a symbol or emoji with no letter or digit).
const taskId = (cell) => cell.split(/\s+/).find((w) => w && w.toLowerCase() !== "new" && /[\p{L}\p{N}]/u.test(w)) || "(empty)";

const splitCells = (line) =>
  line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
const isSeparator = (t) => t.startsWith("|") && t.includes("-") && /^[|\s:-]+$/.test(t);

// Tables outside fenced code blocks, each with the text of the last heading above it.
function parseTables(text) {
  const lines = text.split(/\r?\n/);
  const tables = [];
  let heading = "";
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const f = t.match(/^(`{3,}|~{3,})(.*)$/);
    if (f && !fence) { fence = { ch: f[1][0], len: f[1].length }; continue; }
    if (fence) {
      if (f && f[1][0] === fence.ch && f[1].length >= fence.len && !f[2].trim()) fence = null;
      continue;
    }
    const h = t.match(/^#{1,6}\s+(.*?)\s*#*$/);
    if (h) { heading = h[1]; continue; }
    if (t.startsWith("|") && i + 1 < lines.length && isSeparator(lines[i + 1].trim())) {
      const header = splitCells(t);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].trim().startsWith("|"); i++) rows.push(splitCells(lines[i]));
      i--;
      tables.push({ heading, header, rows });
    }
  }
  return tables;
}

const read = (f) => fs.readFileSync(f, "utf8").replace(/\r\n/g, "\n");
const finalReview = (tables) => tables.find((t) => /^final review\b/i.test(t.heading));
const colIndex = (header) => Object.fromEntries(header.map((c, i) => [c.toLowerCase(), i]));

// Row rules shared by both modes; every reason starts with the Task id.
function checkRows(rows, header, { plan }) {
  const ix = colIndex(header);
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    const cell = (k) => (ix[k] === undefined ? "" : r[ix[k]] ?? "");
    const task = cell("task");
    const id = taskId(task);
    if (seen.has(id)) out.push(`${id}: duplicate Task id`);
    seen.add(id);
    const state = cell("state").toLowerCase();
    const word = stateWord(state);
    if (!word) { out.push(`${id}: state "${cell("state")}" is not one of ${STATES.join(", ")}`); continue; }
    if (word === "dropped") {
      if (!/[\p{L}\p{N}]/u.test(state.slice(word.length))) out.push(`${id}: dropped needs a reason`);
      continue;
    }
    if (!/`[^`]*\S[^`]*`/.test(cell("validator"))) out.push(`${id}: validator has no backticked command`);
    if (!cell("expected")) out.push(`${id}: Expected is empty`);
    if (ix.updated !== undefined && !validDate(cell("updated"))) out.push(`${id}: Updated is not YYYY-MM-DD`);
    const hasSource = /\([^()]*\S[^()]*\)\s*$/.test(task) || (plan && /\bS\d+\b|Done means/.test(cell("detail")));
    if (!hasSource) out.push(`${id}: Task cell does not end with (<source>)`);
  }
  return out;
}

function checkItem(dir) {
  const reasons = [];
  const statusFile = path.join(dir, "STATUS.md");
  const auditFile = path.join(dir, "AUDIT.md");
  const hasStatus = fs.existsSync(statusFile);
  if (!hasStatus) reasons.push("no task table (STATUS.md)");
  if (!fs.existsSync(auditFile)) reasons.push("no audit table (AUDIT.md)");
  let rows = [];
  if (fs.existsSync(auditFile)) {
    const text = read(auditFile);
    if (!/^Updated:[ \t]*\S/m.test(text)) reasons.push("no Updated: line");
    const planValue = text.match(/^Plan:[ \t]*(\S.*)$/m)?.[1].replace(/`/g, "").replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1 $2");
    if (!planValue) reasons.push("no Plan: line");
    const board = parseTables(text)[0];
    const headerOk = board && JSON.stringify(board.header) === JSON.stringify(BOARD_HEADER);
    if (!headerOk) reasons.push(`header is not ${BOARD_HEADER.join(", ")}`);
    rows = board?.rows ?? [];
    if (board && !rows.length) reasons.push("no rows");
    const mdEnd = planValue && !/^none\b/i.test(planValue) ? planValue.search(/\.md(?![\w.-])/i) : -1;
    if (planValue && !/^none\b/i.test(planValue) && mdEnd < 0) reasons.push("Plan: must be none or a .md path");
    if (mdEnd >= 0) {
      // A path with spaces is tried whole first, then as the last word before ".md".
      const prefix = planValue.slice(0, mdEnd + 3);
      const planPath = prefix.split(/\s+/).pop().replace(/^[(<"']+/, "");
      const planFile = [prefix, planPath].map((p) => path.resolve(dir, p)).find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
      if (!planFile) reasons.push(`plan file not found: ${planPath}`);
      else {
        const fr = finalReview(parseTables(read(planFile)));
        if (!fr) reasons.push(`plan file has no Final review table: ${planPath}`);
        else {
          const want = fr.rows.map((r) => r[colIndex(fr.header).task ?? 0]);
          const have = rows.map((r) => r[0]);
          if (want.length !== have.length || want.some((c, i) => c !== have[i])) {
            const missing = want.filter((c) => !have.includes(c)).map(taskId);
            const extra = have.filter((c) => !want.includes(c)).map(taskId);
            reasons.push("board Task cells differ from the plan Final review" +
              (missing.length || extra.length ? ` (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})` : " (same cells, different order)"));
          }
        }
      }
    }
    if (headerOk) reasons.push(...checkRows(rows, board.header, { plan: false }));
  }
  if (hasStatus && !parseTables(read(statusFile)).some((t) => t.rows.some((r) => (r[0] ?? "").includes("AUDIT.md")))) {
    reasons.push("no pointer row in STATUS.md");
  }
  return { reasons, rows, ok: (n) => `AUDIT OK ${n}: ${rows.length} rows (${rows.filter((r) => stateWord(r[1] ?? "") === "done").length} done)` };
}

function checkPlan(file) {
  const tables = parseTables(read(file));
  if (!tables.some((t) => /^tasks\b/i.test(t.heading))) return { skip: true, reasons: [], rows: [] };
  const fr = finalReview(tables);
  if (!fr) return { reasons: ["no final review table"], rows: [] };
  const have = fr.header.map((c) => c.toLowerCase());
  const lacking = ["Task", "State", "Validator", "Expected"].filter((c) => !have.includes(c.toLowerCase()));
  const reasons = lacking.length ? [`Final review header lacks ${lacking.join(", ")}`] : fr.rows.length ? checkRows(fr.rows, fr.header, { plan: true }) : ["no rows"];
  return { reasons, rows: fr.rows, ok: (n) => `AUDIT OK ${n}: ${fr.rows.length} rows` };
}

const args = process.argv.slice(2);
const planMode = args[0] === "--plan";
const target = planMode ? args[1] : args[0];
if (!target || args.length !== (planMode ? 2 : 1) || (!planMode && target.startsWith("--"))) {
  console.error(USAGE);
  process.exit(2);
}
const exists = planMode ? fs.existsSync(target) && fs.statSync(target).isFile() : fs.existsSync(target) && fs.statSync(target).isDirectory();
if (!exists) {
  console.error(`${planMode ? "File" : "Folder"} not found: ${target}\n${USAGE}`);
  process.exit(2);
}
const name = path.basename(path.resolve(target));
const result = planMode ? checkPlan(target) : checkItem(target);
if (result.skip) console.log(`AUDIT SKIP ${name}: no task table`);
else if (result.reasons.length) {
  console.log([`AUDIT FAIL ${name}`, ...result.reasons.map((r) => `- ${r}`)].join("\n"));
  process.exit(1);
} else console.log(result.ok(name));
