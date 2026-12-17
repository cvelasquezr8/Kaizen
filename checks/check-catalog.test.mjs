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
function runOnProfile(t, { missing = [], settings = "{}", claudeJson = "{}" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kaizen-catalog-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".claude"));
  if (!missing.includes("skills")) fs.mkdirSync(path.join(home, PROFILE.skills));
  if (!missing.includes("agents")) fs.mkdirSync(path.join(home, PROFILE.agents));
  if (!missing.includes("settings")) fs.writeFileSync(path.join(home, PROFILE.settings), settings);
  if (!missing.includes("mcp")) fs.writeFileSync(path.join(home, PROFILE.mcp), claudeJson);
  // Variable names are case-insensitive on Windows, so a differently-cased inherited key must go too.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(home|userprofile|kaizen_third_party_json|kaizen_plugins_json|kaizen_catalog_dir|kaizen_root)$/i.test(k)));
  const r = spawnSync(process.execPath, [path.join(repo, "checks", "check-catalog.mjs")], { encoding: "utf8", env: { ...env, HOME: home, USERPROFILE: home, KAIZEN_ROOT: repo } });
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
