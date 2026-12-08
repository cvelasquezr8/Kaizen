// Runs the README "### 4. Agents" install step in throwaway folders and checks every effect on the target.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/\\/g, "/");
const STAMP = "20260101-000000";
const OK = "agents installed";
const RETIRED = ["gentle-ai-explore.md", "qa-runner-haiku.md"];

const readme = fs.readFileSync(`${REPO}/README.md`, "utf8").replace(/\r\n/g, "\n");
const open = readme.indexOf("```bash\n", readme.indexOf("### 4. Agents")) + 8;
const BLOCK = readme.slice(open, readme.indexOf("\n```", open) + 1);

const AGENTS = fs.readdirSync(`${REPO}/agents`).filter((f) => f.endsWith(".md")).sort();
const kaizen = (n) => fs.readFileSync(`${REPO}/agents/${n}`);
const bytes = (p) => fs.readFileSync(p);
const lat = (s) => Buffer.from(s, "latin1");

const scratch = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "kaizen-agents-")).replace(/\\/g, "/");
  scratch.push(d);
  return d;
};
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// A target whose agents folder holds the given files (name -> Buffer).
function setup(files = {}) {
  const target = `${tmp()}/.claude`;
  fs.mkdirSync(`${target}/agents`, { recursive: true });
  for (const [n, b] of Object.entries(files)) fs.writeFileSync(`${target}/agents/${n}`, b);
  return { target, agents: `${target}/agents`, bak: `${target}/agents.bak-${STAMP}` };
}
function run(t, block = BLOCK) {
  const script = `KAIZEN_ROOT="${REPO}"\nTARGET="${t.target}"\nSTAMP=${STAMP}\n${block}`;
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
  return { out: r.stdout.trim(), err: r.stderr, code: r.status };
}
const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const noBackup = (t) => assert.deepEqual(list(t.target).filter((f) => f.startsWith("agents.bak")), []);
const assertInstalled = (t) => {
  for (const n of AGENTS) assert.deepEqual(bytes(`${t.agents}/${n}`), kaizen(n));
};

test("empty target: every Kaizen agent copied byte-identical, no backup", () => {
  const t = setup();
  const r = run(t);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, OK);
  assert.deepEqual(list(t.agents), AGENTS);
  assertInstalled(t);
  noBackup(t);
});

test("a missing target folder is created", () => {
  const t = setup();
  fs.rmSync(t.target, { recursive: true });
  const r = run(t);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, OK);
  assertInstalled(t);
  noBackup(t);
});

test("same-name file with identical bytes: left in place, no backup", () => {
  const n = AGENTS[0];
  const t = setup({ [n]: kaizen(n) });
  const r = run(t);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, OK);
  assertInstalled(t);
  noBackup(t);
});

test("same-name file with different bytes: moved to the backup, Kaizen copy installed", () => {
  const n = AGENTS[0];
  const mine = lat("my own version \xFF\r\n");
  const t = setup({ [n]: mine });
  const r = run(t);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, OK);
  assert.deepEqual(list(t.bak), [n]);
  assert.deepEqual(bytes(`${t.bak}/${n}`), mine);
  assertInstalled(t);
});

test("retired agents are moved to the backup, other user agents untouched", () => {
  const files = { "my-agent.md": lat("mine\r\n"), "gentle-ai-explore.md": lat("old explore \xE9"), "qa-runner-haiku.md": lat("old qa\n") };
  const t = setup(files);
  const r = run(t);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, OK);
  assert.deepEqual(list(t.bak), RETIRED);
  for (const n of RETIRED) {
    assert.deepEqual(bytes(`${t.bak}/${n}`), files[n]);
    assert.equal(fs.existsSync(`${t.agents}/${n}`), false);
  }
  assert.deepEqual(bytes(`${t.agents}/my-agent.md`), files["my-agent.md"]);
  assert.deepEqual(list(t.agents), [...AGENTS, "my-agent.md"].sort());
  assertInstalled(t);
});

test("backup collision: exit 1, message names the file, target and backup untouched", () => {
  const n = AGENTS[0];
  const mine = lat("my version\r\n");
  const sentinel = lat("do not overwrite");
  const t = setup({ [n]: mine });
  fs.mkdirSync(t.bak);
  fs.writeFileSync(`${t.bak}/${n}`, sentinel);
  const r = run(t);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.out, `backup of ${n} failed, stopped`);
  assert.deepEqual(bytes(`${t.agents}/${n}`), mine);
  assert.deepEqual(list(t.bak), [n]);
  assert.deepEqual(bytes(`${t.bak}/${n}`), sentinel);
});

test("retire collision: exit 1, message names the file, target and backup untouched", () => {
  const n = RETIRED[0];
  const mine = lat("old explore");
  const sentinel = lat("do not overwrite");
  const t = setup({ [n]: mine });
  fs.mkdirSync(t.bak);
  fs.writeFileSync(`${t.bak}/${n}`, sentinel);
  const r = run(t);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.out, `retire of ${n} failed, stopped`);
  assert.deepEqual(bytes(`${t.agents}/${n}`), mine);
  assert.deepEqual(bytes(`${t.bak}/${n}`), sentinel);
});

test("rerun after an install: no backup made, files unchanged", () => {
  const t = setup();
  assert.equal(run(t).code, 0);
  const r = run(t);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, OK);
  assert.deepEqual(list(t.agents), AGENTS);
  assertInstalled(t);
  noBackup(t);
});
