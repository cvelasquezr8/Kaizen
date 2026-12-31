// Read-only validator for the Kaizen catalog. No dependencies.
// Usage: node checks/check-catalog.mjs [<repo root>]
// The argument wins over KAIZEN_ROOT, which overrides the default repo root (the parent of this folder).
// KAIZEN_CATALOG_DIR overrides the catalog folder (used for mutation tests on a copy).
// KAIZEN_THIRD_PARTY_JSON (optional) points at an external third-party skills list; unset skips that comparison.
// When it is set, that file and the companion plugins list (KAIZEN_PLUGINS_JSON, default <list dir>/../config/claude/plugins.json) must load.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const home = os.homedir();
const root = process.argv[2] || process.env.KAIZEN_ROOT || path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const dir = process.env.KAIZEN_CATALOG_DIR || path.join(root, "catalog");
const thirdPartyJson = process.env.KAIZEN_THIRD_PARTY_JSON;
const pluginsJson = process.env.KAIZEN_PLUGINS_JSON || (thirdPartyJson ? path.join(path.dirname(thirdPartyJson), "..", "config", "claude", "plugins.json") : "");
const files = ["skills", "plugins", "agents", "mcp", "hooks", "tools"];
const read = (p) => fs.readFileSync(p, "utf8");
// A fresh profile lacks some of these paths: a missing one (ENOENT only) skips the comparisons that read it; any other error still fails.
// A missing path gives undefined (never a parsed value, JSON null included), so callers test `!== undefined`.
const orSkip = (p, what, load) => {
  try { return load(p); } catch (e) { if (e.code !== "ENOENT") throw e; console.log(`SKIP ${what} (${p} missing)`); return undefined; }
};
let failed = false;
const report = (ok, msg) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${msg}`);
  if (!ok) failed = true;
};

// Owner decision map: every name -> expected decision, per file.
const mk = (decision, names) => Object.fromEntries(names.split(/\s+/).filter(Boolean).map((n) => [n, decision]));
const DECISIONS = {
  skills: {
    ...mk("own", "grilling writing-plans executing-plans table-tasks table-audit requesting-code-review verification-before-completion systematic-debugging simplify chained-pr judgment-day writing-for-agents backend-check frontend-check"),
    ...mk("exclude", "grill-me finishing-a-development-branch security-audit using-git-worktrees web-design-reviewer learned go-testing"),
    ...mk("own-new", "tdd discovery docs hub-worker hub-paralelo hub-orquestador task-rollover decision-challenge coordinador"),
    ...mk("replace", "test-driven-development brainstorming"),
    ...mk("untouched", "synced"),
    ...mk("keep", "api-security-best-practices cron-scheduling error-handling-patterns error-pattern-safety frontend-design javascript-testing-patterns job-queues nestjs-best-practices nestjs-code-review nestjs-expert nestjs-testing nestjs-typeorm-integration nestjs-websocket nextjs-best-practices nodejs-backend-patterns postman postman-api-readiness prisma-cli prisma-client-api prisma-mongodb-upgrade prisma-upgrade-v7 react-hook-form-zod react-performance shadcn tailwind-design-system tanstack-query-best-practices typescript-advanced-types vercel-composition-patterns vercel-react-best-practices web-design-guidelines"),
  },
  plugins: {
    ...mk("keep", "ponytail@ponytail codex@openai-codex"),
    ...mk("exclude", "ecc@ecc egm@egm claude-code-setup@claude-plugins-official"),
  },
  agents: {
    ...mk("own", "local-docs-explorer web-researcher worker validator critic finding-verifier review-validator qa-runner"),
    ...mk("replace", "gentle-ai-worker gentle-ai-verify qa-runner-haiku"),
    ...mk("exclude", "gentle-ai-explore jd-judge-a jd-judge-b jd-fix-agent review-risk review-readability review-reliability review-resilience review-refuter"),
  },
  mcp: {
    ...mk("keep", "engram chrome-qa context7 graphify"),
    ...mk("replace", "codegraph"),
  },
  hooks: {
    "rtk hook claude": "keep",
    "skill-router": "exclude",
    "item-context": "keep",
    "prompt-cache-control": "exclude",
    "gentle-ai review stop-hook": "replace",
    "ecc GateGuard": "exclude",
    "gentle-ai skill-registry refresh": "exclude",
    "codegraph prompt-hook": "exclude",
    "gentle-ai telemetry runtime": "exclude",
    "memcheck hook": "own-new",
    "memcheck release hook": "own-new",
    "task-close check": "own-new",
    "watchdog auto-start": "own-new",
    "danger-guard": "own-new",
    "sensitive-path-guard": "own-new",
    "commit-guard": "own-new",
    "install-gate": "own-new",
    "codex-guard": "own-new",
    "publish-guard": "own-new",
    "surface-guard": "own-new",
    "quota-guard": "own-new",
    "judge-tripwire": "own-new",
    "worker-report": "own-new",
    "instructions-log": "own-new",
    "precompact-nudge": "own-new",
    "daily-start": "own-new",
    "project-hooks": "own-new",
    "edit-collision": "own-new",
    "item-tasks": "own-new",
  },
  tools: { ...mk("keep", "memcheck watchdog item-context"), ...mk("own", "finding-verifier codex-audit memory-fallback doctor install metrics audit-packet session-archive plan-lint surprise-audit compliance factory-report run-validator hub judge risk-tier scratch-ledger skill-scan engram-backup suite approve-work hub-viewer usage codex-account waves function-tests daily project brain-impact"), ...mk("own-new", "skill-eval"), "db read-only helper": "keep" },
};

// Parse the first contiguous table of a file: cells split on " | " after trimming outer pipes.
const rowsOf = (name) => {
  const lines = read(`${dir}/${name}.md`).split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith("|"));
  const rows = [];
  for (let i = start; i >= 0 && i < lines.length && lines[i].startsWith("|"); i++)
    rows.push(lines[i].replace(/^\|\s*/, "").replace(/\s*\|$/, "").split(/\s\|\s/).map((c) => c.trim()));
  return rows.filter((c) => c[0] !== "Name" && !/^-+$/.test(c[0]));
};
const first = (r) => r[0].replace(/`/g, "");
const table = Object.fromEntries(files.map((f) => [f, rowsOf(f)]));
const count = (f, key) => table[f].filter((r) => first(r) === key).length;

function expectOne(label, f, keys) {
  const missing = keys.filter((k) => count(f, k) === 0);
  const dup = keys.filter((k) => count(f, k) > 1);
  report(!missing.length && !dup.length, `${label}: ${keys.length} expected, ${missing.length} missing${missing.length ? " [" + missing.join(", ") + "]" : ""}, ${dup.length} duplicated${dup.length ? " [" + dup.join(", ") + "]" : ""}`);
}

// Shape: 7 columns everywhere
const badShape = [];
for (const f of files) for (const r of table[f]) if (r.length !== 7) badShape.push(`${f}:${first(r)}(${r.length})`);
report(!badShape.length, `table shape: every row has 7 cells${badShape.length ? " bad: " + badShape.join(", ") : ""}`);

// 1. skills on disk
const skillsDir = path.join(home, ".claude", "skills");
const skillEntries = orSkip(skillsDir, "skills", (p) => fs.readdirSync(p));
const skillNames = (skillEntries ?? []).filter((d) => {
  try { return fs.statSync(path.join(skillsDir, d)).isDirectory() && fs.existsSync(path.join(skillsDir, d, "SKILL.md")); } catch { return false; }
});
if (skillEntries !== undefined) expectOne("skills", "skills", [...new Set([...skillNames, "learned", "synced", "tdd", "discovery", "docs"])]);

// 2. plugins
const settings = orSkip(path.join(home, ".claude", "settings.json"), "plugins and hooks", (p) => JSON.parse(read(p)));
if (settings !== undefined) expectOne("plugins", "plugins", Object.entries(settings.enabledPlugins || {}).filter(([, on]) => on !== false).map(([name]) => name));

// 3. agents
const agentFiles = orSkip(path.join(home, ".claude", "agents"), "agents", (p) => fs.readdirSync(p));
if (agentFiles !== undefined) expectOne("agents", "agents", agentFiles.filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)));

// 4. mcp
const claudeJson = orSkip(path.join(home, ".claude.json"), "mcp", (p) => JSON.parse(read(p)));
if (claudeJson !== undefined) expectOne("mcp", "mcp", [...new Set([...Object.keys(claudeJson.mcpServers || {}), "codegraph", "graphify"])]);

// (b) extra rows: names not in the owner decision map
const extra = [];
for (const f of files) for (const r of table[f]) if (!(first(r) in DECISIONS[f])) extra.push(`${f}:${first(r)}`);
const mapMissing = [];
for (const f of files) for (const n of Object.keys(DECISIONS[f])) if (count(f, n) !== 1) mapMissing.push(`${f}:${n}`);
report(!extra.length && !mapMissing.length, `row set: ${extra.length} extra rows${extra.length ? " [" + extra.join(", ") + "]" : ""}, ${mapMissing.length} map names not exactly once${mapMissing.length ? " [" + mapMissing.join(", ") + "]" : ""}`);

// 5 (a). each real hook command must be matched by a hooks.md table row (Name or How cell)
const distinctive = ["rtk hook claude", "router.mjs", "review stop-hook", "telemetry runtime", "skill-registry refresh", "codegraph", "item-context", "memcheck-hook.mjs", "watchdog-auto-start.mjs", "task-close-check.mjs", "danger-guard.mjs", "sensitive-path-guard.mjs", "commit-guard.mjs", "install-gate.mjs", "codex-guard.mjs", "publish-guard.mjs", "surface-guard.mjs", "quota-guard.mjs", "judge-tripwire.mjs", "instructions-log.mjs", "precompact-nudge.mjs", "worker-report.mjs", "memcheck-release.mjs", "daily-start.mjs", "project-hooks.mjs"];
const cmds = [];
for (const [ev, groups] of Object.entries(settings?.hooks || {}))
  for (const g of groups) for (const h of g.hooks || []) cmds.push({ ev, cmd: h.command || "" });
const unknown = [];
const absent = [];
for (const { ev, cmd } of cmds) {
  const key = distinctive.find((d) => cmd.includes(d));
  if (!key) { unknown.push(`${ev}: ${cmd.slice(0, 40)}`); continue; }
  const hit = table.hooks.some((r) => r[0].toLowerCase().includes(key.toLowerCase()) || (r[3] || "").toLowerCase().includes(key.toLowerCase()));
  if (!hit) absent.push(key);
}
if (settings !== undefined) report(!unknown.length && !absent.length, `hooks: ${cmds.length} commands, ${unknown.length} without a known name${unknown.length ? " [" + unknown.join("; ") + "]" : ""}, ${absent.length} not in a hooks.md row${absent.length ? " [" + absent.join(", ") + "]" : ""}`);

// 6 (c). keep rows need Source, When to use and How
const keepBad = [];
let keepTotal = 0;
for (const f of files)
  for (const r of table[f])
    if (r[5] === "keep") {
      keepTotal++;
      if (!r[1] || !r[2] || !r[3]) keepBad.push(`${f}:${first(r)}`);
    }
report(!keepBad.length, `keep rows: ${keepTotal} checked, ${keepBad.length} with empty Source, When to use or How${keepBad.length ? " [" + keepBad.join(", ") + "]" : ""}`);

// (d) decisions equal the owner map
const decBad = [];
for (const f of files) for (const r of table[f]) {
  const want = DECISIONS[f][first(r)];
  if (want && r[5] !== want) decBad.push(`${f}:${first(r)} is ${r[5]}, expected ${want}`);
}
report(!decBad.length, `decisions: every row matches the owner map${decBad.length ? " mismatches: " + decBad.join("; ") : ""}`);

// (e) same item in two files -> same decision
const seen = {};
for (const f of files) for (const r of table[f]) (seen[first(r)] ||= []).push({ f, d: r[5] });
const cross = Object.entries(seen).filter(([, v]) => v.length > 1);
const crossBad = cross.filter(([, v]) => new Set(v.map((x) => x.d)).size > 1).map(([n, v]) => `${n}: ${v.map((x) => x.f + "=" + x.d).join(", ")}`);
report(!crossBad.length, `cross-file: ${cross.length} items in two files, ${crossBad.length} with different decisions${crossBad.length ? " [" + crossBad.join("; ") + "]" : ""}`);

// (f) Source says own but the item is third-party. Optional: unset KAIZEN_THIRD_PARTY_JSON skips it; a set but unusable path fails.
const loadList = (p, label) => {
  try {
    const v = JSON.parse(read(p));
    if (!Array.isArray(v) || !v.length) throw new Error("not a non-empty JSON array");
    return v;
  } catch (e) {
    report(false, `third-party list: cannot use ${label} "${p}": ${e.message}`);
    return null;
  }
};
if (thirdPartyJson === undefined) console.log("SKIP third-party comparison (set KAIZEN_THIRD_PARTY_JSON)");
else {
  const skillsList = loadList(thirdPartyJson, "KAIZEN_THIRD_PARTY_JSON");
  const pluginsList = loadList(pluginsJson, "plugins list (KAIZEN_PLUGINS_JSON)");
  if (skillsList && pluginsList) {
    const third = new Set();
    for (const e of skillsList) third.add(e.name);
    for (const e of pluginsList) third.add(e.name);
    for (const d of skillEntries ?? []) {
      const pj = path.join(skillsDir, d, ".claude-plugin", "plugin.json");
      if (fs.existsSync(pj)) { try { if (JSON.parse(read(pj)).repository) third.add(d); } catch {} }
  }
  // Only the skill folder can say a copy is vendored; catalog text alone is not enough.
  const vendoredSkill = (name) => {
    const file = path.join(dir, "..", "skills", name, "SKILL.md");
    return fs.existsSync(file) && /^vendored:/m.test(/^---\r?\n([\s\S]*?)\r?\n---/.exec(read(file))?.[1] ?? "");
  };
  const ownBad = [];
  for (const f of files) for (const r of table[f]) {
    if (!/^own\b/.test(r[1]) || (f === "skills" && vendoredSkill(first(r)))) continue; // a vendored copy names its upstream on purpose
    const base = first(r).split("@")[0];
    if (third.has(base)) ownBad.push(`${f}:${first(r)} is third-party`);
    else if (/https:\/\/github\.com/.test(r[1])) ownBad.push(`${f}:${first(r)} own source holds a GitHub link`);
  }
  report(!ownBad.length, `own vs third-party: ${third.size} third-party names known, ${ownBad.length} conflicts${ownBad.length ? " [" + ownBad.join("; ") + "]" : ""}`);
  }
}

// (g) own and own-new rows: either unpublished (current, planned, availability) or published (Kaizen path plus installed copy)
const provBad = [];
for (const f of files) for (const r of table[f]) {
  if (!/^own\b/.test(r[1])) continue;
  const s = r[1];
  const avail = r[5] === "own-new" ? /to create/.test(s) : /not published yet/.test(s);
  const unpublished = /current:/.test(s) && /planned:/.test(s) && avail;
  const published = /published: Kaizen /.test(s) && /installed copy: (~\/|none yet)/.test(s) && !/not published yet|to create/.test(s);
  if (!unpublished && !published) provBad.push(`${f}:${first(r)}`);
}
report(!provBad.length, `own provenance: ${provBad.length} own rows with neither unpublished nor published provenance${provBad.length ? " [" + provBad.join(", ") + "]" : ""}`);

// (h) every published Kaizen skill row has its folder with a SKILL.md
const pubBad = [];
let pubCount = 0;
for (const f of files) for (const r of table[f]) {
  const m = r[1].match(/published: Kaizen skills\/([A-Za-z0-9._-]+)/);
  if (!m) continue;
  pubCount++;
  if (!fs.existsSync(path.join(dir, "..", "skills", m[1], "SKILL.md"))) pubBad.push(`${f}:${first(r)} -> skills/${m[1]}/SKILL.md`);
}
report(!pubBad.length, `published rows: ${pubCount} checked, ${pubBad.length} without skills/<name>/SKILL.md${pubBad.length ? " [" + pubBad.join("; ") + "]" : ""}`);

// (i) every folder under hooks/ and tools/ has a row in its catalog file, found by the Source cell,
// and an entry in the liveness trigger map (hook:<folder> or tool:<folder>), without which liveness reports it UNKNOWN.
// A link counts as a folder and is never followed; a folder with no entries is ignored.
const NOT_COMPONENTS = ["lib", "fixtures"]; // shared code and test data
const TRIGGERS = "checks/liveness-triggers.json";
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
let triggers; // stays undefined when the map cannot be used, after the failure is reported
try {
  const map = JSON.parse(read(path.join(root, TRIGGERS)));
  if (isObject(map)) triggers = map;
  else report(false, `trigger entries: ${TRIGGERS} is not an object`);
} catch (e) { report(false, `trigger entries: cannot read ${TRIGGERS}: ${e.message}`); }
const unlisted = [];
const untriggered = [];
let folderCount = 0;
for (const f of ["hooks", "tools"]) {
  if (!fs.existsSync(path.join(root, f))) { report(false, `component folders: missing folder ${f}/`); continue; }
  for (const e of fs.readdirSync(path.join(root, f), { withFileTypes: true })) {
    if (!(e.isDirectory() || e.isSymbolicLink()) || NOT_COMPONENTS.includes(e.name)) continue;
    if (e.isDirectory() && !fs.readdirSync(path.join(root, f, e.name)).length) continue;
    folderCount++;
    const source = new RegExp(`${f}/${e.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);
    if (!table[f].some((r) => source.test(r[1] || ""))) unlisted.push(`${f}/${e.name}`);
    const id = `${f.slice(0, -1)}:${e.name}`;
    // An entry that is not an object is no entry. An incomplete object, {} included, passes: liveness reports it.
    if (triggers && !isObject(triggers[id])) untriggered.push(id);
  }
}
report(!unlisted.length, `component folders: ${folderCount} checked, ${unlisted.length} without a catalog row${unlisted.length ? " [" + unlisted.join(", ") + "]" : ""}`);
if (triggers) report(!untriggered.length, `trigger entries: ${folderCount} checked, ${untriggered.length} without an entry in ${TRIGGERS}${untriggered.length ? " [" + untriggered.join(", ") + "]" : ""}`);

// CRLF only
const lf = files.filter((f) => /(^|[^\r])\n/.test(read(`${dir}/${f}.md`)));
report(!lf.length, `CRLF: ${files.length - lf.length}/${files.length} files without bare LF${lf.length ? " bad: " + lf.join(", ") : ""}`);

console.log(failed ? "CATALOG FAIL" : "CATALOG OK");
process.exit(failed ? 1 : 0);
