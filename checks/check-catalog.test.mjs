// Every Kaizen hook wired in hooks/settings.snippet.json must be known to the catalog checker:
// a catalog/hooks.md row, a `distinctive` entry and a DECISIONS.hooks key. Reads repo files only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const read = (rel) => fs.readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), "utf8");
const snippet = JSON.parse(read("hooks/settings.snippet.json"));
const guardModes = JSON.parse(read("hooks/guards.default.json")).guards;
const checker = read("checks/check-catalog.mjs");
const tableLines = read("catalog/hooks.md").split(/\r?\n/).filter((l) => l.startsWith("|"));
const trim = (l) => l.replace(/^\|\s*/, "").replace(/\s*\|$/, "");
const catalogRows = tableLines.map((l) => trim(l).split(/\s\|\s/).map((c) => c.trim()));

const distinctive = [...(/const distinctive = \[([^\]]*)\]/.exec(checker)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const decisionKeys = [...(/\r?\n  hooks: \{\r?\n([\s\S]*?)\r?\n  \},/.exec(checker)?.[1] ?? "").matchAll(/^\s*"([^"]+)":/gm)].map((m) => m[1]);

// The hook folder of a Kaizen hook command (any script name), or undefined.
const hookDir = (cmd) => /hooks\/([\w-]+)\/[\w.-]+\.mjs/.exec(cmd || "")?.[1];
// The catalog row whose Source names hooks/<dir>.
const rowFor = (rows, dir) => rows.find((r) => new RegExp(`hooks/${dir}(?![\\w-])`).test(r[1] || ""));

const hooks = new Map();
for (const groups of Object.values(snippet.hooks))
  for (const g of groups) for (const h of g.hooks || []) {
    const dir = hookDir(h.command);
    if (dir) hooks.set(dir, h.command);
  }

test("the snippet wires Kaizen hooks", () => assert.ok(hooks.size >= 11, `found ${hooks.size}`));

for (const [n, cmd] of hooks) {
  test(`hook ${n} is known to the catalog and its checker`, () => {
    const row = rowFor(catalogRows, n);
    assert.ok(row, `catalog/hooks.md has no row whose Source names hooks/${n}`);
    assert.ok(distinctive.some((d) => cmd.includes(d)), `distinctive matches no part of: ${cmd}`);
    const name = row[0].replace(/`/g, "");
    assert.ok(decisionKeys.includes(name), `DECISIONS.hooks lacks the row name "${name}"`);
  });
}

test("a hook command with any script name and no catalog row is caught", () => {
  const cmd = 'node "<KAIZEN_HOME>/hooks/new-hook/check.mjs"';
  assert.equal(hookDir(cmd), "new-hook");
  assert.equal(rowFor(catalogRows, "new-hook"), undefined);
  assert.ok(rowFor(catalogRows, "danger-guard"), "control: a real hook has its row");
});

test("catalog/hooks.md rows have the same cell count as the header", () => {
  const cells = (l) => trim(l).replace(/\\\|/g, "").split("|").length;
  const want = cells(tableLines[0]);
  const bad = tableLines.filter((l) => cells(l) !== want).map((l) => `${trim(l).slice(0, 30)} (${cells(l)})`);
  assert.deepEqual(bad, [], `expected ${want} cells; escape pipes inside cells as \\|`);
});

test("a hook shipped in enforce mode is not described as log mode", () => {
  for (const [n, g] of Object.entries(guardModes)) {
    if (g.mode !== "enforce") continue;
    const row = rowFor(catalogRows, n);
    assert.ok(row && !/log mode/i.test(row.join(" ")), `${n} ships in enforce but its row mentions log mode`);
  }
});

// The checker run on a profile the test builds: HOME and USERPROFILE point at a fresh folder, never the real one.
const repo = fileURLToPath(new URL("..", import.meta.url));
const PROFILE = { skills: ".claude/skills", agents: ".claude/agents", settings: ".claude/settings.json", mcp: ".claude.json" };
function runOnProfile(t, { missing = [], settings = "{}", claudeJson = "{}", vars = {}, args = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kaizen-catalog-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".claude"));
  if (!missing.includes("skills")) fs.mkdirSync(path.join(home, PROFILE.skills));
  if (!missing.includes("agents")) fs.mkdirSync(path.join(home, PROFILE.agents));
  if (!missing.includes("settings")) fs.writeFileSync(path.join(home, PROFILE.settings), settings);
  if (!missing.includes("mcp")) fs.writeFileSync(path.join(home, PROFILE.mcp), claudeJson);
  // Variable names are case-insensitive on Windows, so a differently-cased inherited key must go too.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(home|userprofile|kaizen_third_party_json|kaizen_plugins_json|kaizen_catalog_dir|kaizen_root)$/i.test(k)));
  const r = spawnSync(process.execPath, [path.join(repo, "checks", "check-catalog.mjs"), ...args], { encoding: "utf8", env: { ...env, HOME: home, USERPROFILE: home, KAIZEN_ROOT: repo, ...vars } });
  const lines = r.stdout.split(/\r?\n/).filter(Boolean);
  return { r, lines, skips: lines.filter((l) => l.startsWith("SKIP ") && l.endsWith("missing)")) };
}
const finished = (x) => assert.match(x.lines.at(-1), /^CATALOG (OK|FAIL)$/, x.r.stderr);

test("an empty profile skips the four comparisons that read it and finishes normally", (t) => {
  const x = runOnProfile(t, { missing: Object.keys(PROFILE) });
  assert.ok([0, 1].includes(x.r.status), `status ${x.r.status}: ${x.r.stderr}`);
  assert.equal(x.r.stderr, "");
  assert.equal(x.skips.length, 4, x.r.stdout);
  finished(x);
});

for (const [name, rel] of Object.entries(PROFILE)) {
  test(`only ${rel} missing: exactly one SKIP line, naming it`, (t) => {
    const x = runOnProfile(t, { missing: [name] });
    assert.ok([0, 1].includes(x.r.status), `status ${x.r.status}: ${x.r.stderr}`);
    assert.equal(x.r.stderr, "");
    assert.equal(x.skips.length, 1, x.r.stdout);
    assert.ok(x.skips[0].includes(rel.replace(/\//g, path.sep)), x.skips[0]);
    finished(x);
  });
}

test("a settings.json that is not JSON still fails the run, and is not mistaken for a missing file", (t) => {
  const x = runOnProfile(t, { settings: "{ not json" });
  assert.notEqual(x.r.status, 0);
  assert.ok(!x.lines.some((l) => l.startsWith("SKIP plugins")), x.r.stdout);
});

test("a settings.json holding null still fails the run, and is not mistaken for a missing file", (t) => {
  const x = runOnProfile(t, { settings: "null" });
  assert.notEqual(x.r.status, 0);
  assert.ok(!x.lines.some((l) => l.startsWith("SKIP plugins")), x.r.stdout);
});

test("a .claude.json holding null still fails the run, and is not mistaken for a missing file", (t) => {
  const x = runOnProfile(t, { claudeJson: "null" });
  assert.notEqual(x.r.status, 0);
  assert.ok(!x.lines.some((l) => l.startsWith("SKIP mcp")), x.r.stdout);
});

const pluginsLine = (t, enabledPlugins) => runOnProfile(t, { settings: JSON.stringify({ enabledPlugins }) }).lines.find((l) => l.includes(" plugins: ")) ?? "";

test("a plugin switched off needs no catalog row", (t) => {
  const line = pluginsLine(t, { "codex@openai-codex": true, "no-row@test": false });
  assert.equal(line, "PASS plugins: 1 expected, 0 missing, 0 duplicated");
});

// Only an exact false is off: a value of any other shape is not silently skipped.
for (const value of [true, "false", 0, null, {}]) {
  test(`a plugin set to ${JSON.stringify(value)} with no catalog row is named`, (t) => {
    const line = pluginsLine(t, { "codex@openai-codex": true, "no-row@test": value });
    assert.equal(line, "FAIL plugins: 2 expected, 1 missing [no-row@test], 0 duplicated");
  });
}

// Every folder under hooks/ and tools/ needs a row in its catalog file. The fixture root holds those folders, each
// with one file; the catalog read is the repo's own unless a test gives another.
// The root also gets a trigger map with an entry for every component folder, unless `entries` gives the keys.
const triggerId = (folder) => folder.replace(/^(hook|tool)s\//, "$1:");
function folderRoot(t, folders, { entries = folders.filter((f) => !/\/(lib|fixtures)$/.test(f)).map(triggerId) } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kaizen-catalog-root-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const f of folders) {
    fs.mkdirSync(path.join(root, f), { recursive: true });
    fs.writeFileSync(path.join(root, f, "entry.mjs"), "");
  }
  if (fs.existsSync(path.join(root, "tools"))) fs.writeFileSync(path.join(root, "tools", "loose-file.mjs"), "");
  fs.mkdirSync(path.join(root, "checks"));
  fs.writeFileSync(path.join(root, "checks", "liveness-triggers.json"), JSON.stringify(Object.fromEntries(entries.map((id) => [id, {}]))));
  return root;
}
function runOnRoot(t, root, { catalog = path.join(repo, "catalog"), env = root, args = [] } = {}) {
  const x = runOnProfile(t, { missing: Object.keys(PROFILE), vars: { KAIZEN_ROOT: env, KAIZEN_CATALOG_DIR: catalog }, args });
  const lineOf = (rule) => x.lines.find((l) => l.includes(` ${rule}: `)) ?? "";
  return { ...x, line: lineOf("component folders"), entries: lineOf("trigger entries") };
}
const runOnFolders = (t, folders, options) => runOnRoot(t, folderRoot(t, folders), options);
const LISTED = ["hooks/danger-guard", "tools/memcheck", "hooks/lib", "hooks/fixtures", "tools/lib", "tools/fixtures"];

test("folders with a row, and the excluded lib and fixtures folders, pass", (t) => {
  const x = runOnFolders(t, LISTED);
  assert.match(x.line, /^PASS component folders: 2 checked, 0 without a catalog row$/, x.r.stdout);
  assert.equal(x.r.status, 0, x.r.stdout);
});

// tools/codex is a prefix of a listed tool, and tools/danger-guard is listed only in the other catalog file.
for (const folder of ["hooks/unlisted-hook", "tools/unlisted-tool", "tools/codex", "tools/danger-guard"]) {
  test(`${folder} with no row in its catalog file fails the run and is named`, (t) => {
    const x = runOnFolders(t, [...LISTED, folder]);
    assert.equal(x.line, `FAIL component folders: 3 checked, 1 without a catalog row [${folder}]`, x.r.stdout);
    assert.equal(x.r.status, 1);
    assert.equal(x.lines.at(-1), "CATALOG FAIL");
  });
}

const failsNaming = (x, line) => {
  assert.equal(x.line, line, x.r.stdout + x.r.stderr);
  assert.equal(x.r.stderr, "");
  assert.equal(x.r.status, 1);
  assert.equal(x.lines.at(-1), "CATALOG FAIL");
};

// The dot of tools/h.b would match the listed tools/hub; the other names are not valid patterns.
for (const folder of ["tools/h.b", "tools/a(b", "tools/c++", "tools/[x"]) {
  test(`${folder} is matched as a literal name`, (t) => {
    failsNaming(runOnFolders(t, [...LISTED, folder]), `FAIL component folders: 3 checked, 1 without a catalog row [${folder}]`);
  });
}

// A catalog of its own: each file holds a header and the rows given as [Source, How].
function catalogOf(t, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kaizen-catalog-rows-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of ["skills", "plugins", "agents", "mcp", "hooks", "tools"]) {
    const lines = (rows[file] ?? []).map(([source, how], i) => `| row${i} | ${source} | when | ${how} | use | own | why |`);
    fs.writeFileSync(path.join(dir, `${file}.md`), ["| Name | Source | When to use | How | Use | Decision | Why |", "| --- | --- | --- | --- | --- | --- | --- |", ...lines, ""].join("\r\n"));
  }
  return dir;
}
for (const [name, folder, rows] of [
  ["a Source cell of the other catalog file", "tools/elsewhere", { hooks: [["tools/elsewhere", "how"]] }],
  ["a cell other than Source", "tools/mentioned", { tools: [["own", "node tools/mentioned/run.mjs"]] }],
  ["a Source path without the folder prefix", "tools/bare", { tools: [["skills/bare", "how"]] }],
  ["a Source path in another letter case", "tools/casing", { tools: [["tools/Casing", "how"]] }],
]) {
  test(`${name} does not list ${folder}`, (t) => {
    const catalog = catalogOf(t, { ...rows, tools: [["tools/memcheck", "how"], ...(rows.tools ?? [])] });
    failsNaming(runOnFolders(t, ["hooks/lib", "tools/memcheck", folder], { catalog }), `FAIL component folders: 2 checked, 1 without a catalog row [${folder}]`);
  });
}

test("a folder argument with an unlisted tool wins over a KAIZEN_ROOT that has none", (t) => {
  const bad = folderRoot(t, [...LISTED, "tools/unlisted-tool"]);
  failsNaming(runOnRoot(t, bad, { env: folderRoot(t, LISTED), args: [bad] }), "FAIL component folders: 3 checked, 1 without a catalog row [tools/unlisted-tool]");
});

test("a folder argument with every row wins over a KAIZEN_ROOT with an unlisted tool", (t) => {
  const good = folderRoot(t, LISTED);
  const x = runOnRoot(t, good, { env: folderRoot(t, [...LISTED, "tools/unlisted-tool"]), args: [good] });
  assert.equal(x.line, "PASS component folders: 2 checked, 0 without a catalog row", x.r.stdout);
  assert.equal(x.r.status, 0, x.r.stdout);
});

for (const gone of ["hooks", "tools"]) {
  test(`a missing ${gone}/ folder fails the run and is named`, (t) => {
    const root = folderRoot(t, LISTED.filter((f) => !f.startsWith(`${gone}/`)));
    const x = runOnRoot(t, root);
    assert.equal(x.r.stderr, "");
    assert.ok(x.lines.includes(`FAIL component folders: missing folder ${gone}/`), x.r.stdout);
    assert.equal(x.r.status, 1);
    assert.equal(x.lines.at(-1), "CATALOG FAIL");
  });
}

// "junction" needs no special rights on Windows and is ignored elsewhere. Neither target may be looked at:
// one is an empty folder, the other does not exist.
for (const [kind, target] of [["an empty folder", "empty-target"], ["a missing folder", "no-target"]]) {
  test(`a linked folder under tools/ pointing at ${kind} needs its row`, (t) => {
    const root = folderRoot(t, LISTED);
    fs.mkdirSync(path.join(root, "empty-target"));
    fs.symlinkSync(path.join(root, target), path.join(root, "tools", "linked-tool"), "junction");
    failsNaming(runOnRoot(t, root), "FAIL component folders: 3 checked, 1 without a catalog row [tools/linked-tool]");
  });
}

test("a folder with no entries is ignored", (t) => {
  const root = folderRoot(t, LISTED);
  for (const f of ["hooks/old-hook", "tools/old-tool"]) fs.mkdirSync(path.join(root, f));
  const x = runOnRoot(t, root);
  assert.equal(x.line, "PASS component folders: 2 checked, 0 without a catalog row", x.r.stdout);
  assert.equal(x.r.status, 0, x.r.stdout);
});

test("a folder holding only an empty folder still needs its row", (t) => {
  const root = folderRoot(t, LISTED);
  fs.mkdirSync(path.join(root, "tools", "node_modules", "empty"), { recursive: true });
  failsNaming(runOnRoot(t, root), "FAIL component folders: 3 checked, 1 without a catalog row [tools/node_modules]");
});

// Liveness reports a component with no entry in checks/liveness-triggers.json as UNKNOWN, so every component folder
// needs one, under hook:<folder> or tool:<folder>.
const failsEntries = (x, line) => {
  assert.equal(x.entries, line, x.r.stdout + x.r.stderr);
  assert.match(x.line, /^PASS component folders: /, x.r.stdout);
  assert.equal(x.r.stderr, "");
  assert.equal(x.r.status, 1);
  assert.equal(x.lines.at(-1), "CATALOG FAIL");
};

test("folders with a trigger entry pass, and lib and fixtures need none", (t) => {
  const x = runOnFolders(t, LISTED);
  assert.equal(x.entries, "PASS trigger entries: 2 checked, 0 without an entry in checks/liveness-triggers.json", x.r.stdout);
  assert.equal(x.r.status, 0, x.r.stdout);
});

for (const [name, entries, id] of [
  ["a tool folder with a catalog row and no trigger entry", ["hook:danger-guard"], "tool:memcheck"],
  ["a hook folder with a catalog row and no trigger entry", ["tool:memcheck"], "hook:danger-guard"],
  ["a tool folder whose only entry has the hook name", ["hook:danger-guard", "hook:memcheck"], "tool:memcheck"],
]) {
  test(`${name} fails the run and is named`, (t) => {
    const x = runOnRoot(t, folderRoot(t, LISTED, { entries }));
    failsEntries(x, `FAIL trigger entries: 2 checked, 1 without an entry in checks/liveness-triggers.json [${id}]`);
  });
}

test("the trigger map read is the one of the folder argument", (t) => {
  const bad = folderRoot(t, LISTED, { entries: ["hook:danger-guard"] });
  const x = runOnRoot(t, bad, { env: folderRoot(t, LISTED), args: [bad] });
  failsEntries(x, "FAIL trigger entries: 2 checked, 1 without an entry in checks/liveness-triggers.json [tool:memcheck]");
});

for (const [name, damage] of [
  ["missing", (file) => fs.rmSync(file)],
  ["not JSON", (file) => fs.writeFileSync(file, "{ not json")],
]) {
  test(`a ${name} trigger map fails the run and is named`, (t) => {
    const root = folderRoot(t, LISTED);
    damage(path.join(root, "checks", "liveness-triggers.json"));
    const x = runOnRoot(t, root);
    assert.match(x.entries, /^FAIL trigger entries: cannot read checks\/liveness-triggers\.json: /, x.r.stdout + x.r.stderr);
    assert.equal(x.r.stderr, "");
    assert.equal(x.r.status, 1);
    assert.equal(x.lines.at(-1), "CATALOG FAIL");
  });
}

// Valid JSON of another type holds no entries, so it must fail and not be taken as a map with nothing to check.
for (const [type, text] of [["false", "false"], ["zero", "0"], ["an empty string", '""'], ["a number", "42"], ["a string", '"text"'], ["an array", "[]"], ["null", "null"]]) {
  test(`a trigger map holding ${type} fails the run as not an object`, (t) => {
    const root = folderRoot(t, LISTED);
    fs.writeFileSync(path.join(root, "checks", "liveness-triggers.json"), text);
    const x = runOnRoot(t, root);
    failsEntries(x, "FAIL trigger entries: checks/liveness-triggers.json is not an object");
  });
}

for (const [type, value] of [["null", null], ["false", false], ["a number", 42], ["a string", "text"], ["an array", []]]) {
  test(`a component whose trigger entry is ${type} has no entry and is named`, (t) => {
    const root = folderRoot(t, LISTED);
    fs.writeFileSync(path.join(root, "checks", "liveness-triggers.json"), JSON.stringify({ "hook:danger-guard": {}, "tool:memcheck": value }));
    failsEntries(runOnRoot(t, root), "FAIL trigger entries: 2 checked, 1 without an entry in checks/liveness-triggers.json [tool:memcheck]");
  });
}

test("every component folder of this repo has its trigger entry", (t) => {
  const x = runOnProfile(t, { missing: Object.keys(PROFILE) });
  assert.match(x.r.stdout, /^PASS trigger entries: \d+ checked, 0 without an entry in checks\/liveness-triggers\.json\r?$/m);
});

test("the backup tool is in the trigger map and in the README tools line", () => {
  const map = JSON.parse(read("checks/liveness-triggers.json"));
  assert.deepEqual(map["tool:engram-backup"], { trigger: "none", evidence: "scan:run", maxAgeDays: 7, jobs: ["F63"] });
  assert.match(read("README.md").split(/\r?\n/).find((l) => l.startsWith("| `tools/` |")), /`engram-backup`/);
});

test("the scratch-ledger row puts a refused add under exit 2, as its README does", () => {
  const row = read("catalog/tools.md").split(/\r?\n/).find((l) => l.startsWith("| `scratch-ledger` |"));
  assert.match(read("tools/scratch-ledger/README.md"), /`2` usage error or a refused add/);
  assert.match(row, /, 2 usage error or a refused add \|/);
});

test("every folder under hooks/ and tools/ of this repo has its catalog row", (t) => {
  const x = runOnProfile(t, { missing: Object.keys(PROFILE) });
  assert.match(x.r.stdout, /^PASS component folders: \d+ checked, 0 without a catalog row\r?$/m);
  assert.equal(x.r.status, 0, x.r.stdout);
});

// A mod is a skills/ folder with a plugin manifest and no SKILL.md; its hooks module puts it in catalog/hooks.md.
test("every mod has a row in catalog/hooks.md", () => {
  const skills = path.join(repo, "skills");
  const mods = fs.readdirSync(skills).filter((n) => fs.existsSync(path.join(skills, n, ".claude-plugin", "plugin.json")) && !fs.existsSync(path.join(skills, n, "SKILL.md")));
  assert.ok(mods.length >= 2, `found ${mods.length}`);
  assert.deepEqual(mods.filter((n) => !catalogRows.some((r) => new RegExp(`skills/${n}(?![\\w-])`).test(r[1] || ""))), []);
});

test("the danger-guard row names every rule that is enforced as shipped", () => {
  const shipped = Object.entries(guardModes["danger-guard"].rules).filter(([, mode]) => mode === "enforce").map(([rule]) => rule);
  const listed = /set to enforce \(([^)]*)\)/.exec(rowFor(catalogRows, "danger-guard").join(" "))?.[1] ?? "";
  // process-kill is enforced in danger-guard.mjs itself, so guards.default.json does not list it.
  assert.deepEqual((listed.match(/[a-z]+(-[a-z]+)+/g) ?? []).sort(), [...shipped, "process-kill"].sort());
});

// A crash of the quota stop must let the launch go on, so its entry has no onFailure.
test("quota-guard is wired on agent launches, lets a launch go on when it fails, and ships in log mode", () => {
  const groups = snippet.hooks.PreToolUse.filter((g) => g.hooks.some((h) => hookDir(h.command) === "quota-guard"));
  assert.deepEqual(groups, [{ matcher: "Agent|Task", hooks: [{ type: "command", command: 'node "<KAIZEN_HOME>/hooks/quota-guard/quota-guard.mjs"', timeout: 15 }] }]);
  assert.deepEqual(guardModes["quota-guard"], { mode: "log" });
});

// publish-guard ships in enforce, so a new rule of it only logs when it has its own entry.
test("the local-merge rule ships in log mode by its own entry", () => {
  assert.deepEqual(guardModes["publish-guard"], { mode: "enforce", rules: { "local-merge": "log", "suite": "log" } });
});

test("the rows of the guards name the rules that only log", () => {
  assert.match(rowFor(catalogRows, "publish-guard").join(" "), /local-merge/);
  assert.match(rowFor(catalogRows, "commit-guard").join(" "), /`account`/);
  assert.match(rowFor(catalogRows, "publish-guard").join(" "), /`suite`/);
});

const rowNamed = (file, name) => read(`catalog/${file}.md`).split(/\r?\n/).filter((l) => l.startsWith("|")).map((l) => trim(l).split(/\s\|\s/).map((c) => c.trim())).find((r) => r[0] === `\`${name}\``);

for (const [file, name, decision] of [
  ["hooks", "skill-router", "exclude"],
  ["hooks", "prompt-cache-control", "exclude"],
  ["agents", "gentle-ai-worker", "replace"],
  ["agents", "gentle-ai-verify", "replace"],
]) {
  test(`${name} is retired: its row says ${decision} and holds no install step`, () => {
    const row = rowNamed(file, name);
    assert.ok(row, `catalog/${file}.md keeps the row`);
    assert.equal(row[5], decision);
    assert.doesNotMatch(row.join(" "), /installed copy is|brew install|go install|npx |install\.sh/i);
  });
}

test("tools/daily has its own row in catalog/tools.md and its decision in the checker", () => {
  const rows = read("catalog/tools.md").split(/\r?\n/).filter((l) => l.startsWith("|")).map((l) => trim(l).split(/\s\|\s/).map((c) => c.trim()));
  const row = rows.find((r) => r[0] === "`daily`");
  assert.ok(row, "catalog/tools.md has no row named daily");
  assert.match(row[1], /tools\/daily(?![\w-])/);
  assert.equal(row[5], "own");
  const own = /tools: \{.*?mk\("own", "([^"]*)"\)/.exec(checker)?.[1] ?? "";
  assert.ok(own.split(" ").includes("daily"), "the own list of tools lacks daily");
});
