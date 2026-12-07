// Runs the README "### 1. Core" install step in throwaway folders and checks every effect on the target.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/\\/g, "/");
const STAMP = "20260101-000000";
const STAMP2 = "20260202-000000";
const S = "<!-- kaizen-core:start -->";
const E = "<!-- kaizen-core:end -->";
const BAD_MARKERS = "core markers must be one start line followed by one end line, stopped";

const readme = fs.readFileSync(`${REPO}/README.md`, "utf8").replace(/\r\n/g, "\n");
const open = readme.indexOf("```bash\n", readme.indexOf("### 1. Core")) + 8;
const BLOCK = readme.slice(open, readme.indexOf("\n```", open) + 1);

const scratch = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "kaizen-core-")).replace(/\\/g, "/");
  scratch.push(d);
  return d;
};
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// The repo root, or a temp root holding the repo's CORE.md with LF line endings.
function rootWith(nl) {
  if (nl === "\r\n") return REPO;
  const d = tmp();
  fs.writeFileSync(`${d}/CORE.md`, fs.readFileSync(`${REPO}/CORE.md`, "utf8").replace(/\r\n/g, "\n"));
  return d;
}
// The text the step puts between the markers, in the given line ending.
const coreText = (root, nl) =>
  fs.readFileSync(`${root}/CORE.md`, "utf8").replace(/\r\n/g, "\n").replace(/^KAIZEN_ROOT=[^\n]*/m, () => `KAIZEN_ROOT=${root}`).replace(/\n?$/, "\n").replace(/\n/g, nl);

function setup(content, root = REPO) {
  const target = `${tmp()}/.claude`;
  fs.mkdirSync(target);
  if (content !== undefined) fs.writeFileSync(`${target}/CLAUDE.md`, content);
  return { root, target, file: `${target}/CLAUDE.md` };
}
function run(t, stamp = STAMP) {
  const script = `KAIZEN_ROOT="${t.root}"\nTARGET="${t.target}"\nSTAMP=${stamp}\n${BLOCK}`;
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
  return { out: r.stdout.trim(), err: r.stderr, code: r.status };
}
const baks = (t) => fs.readdirSync(t.target).filter((f) => f.startsWith("CLAUDE.md.bak")).sort();
const bytes = (p) => fs.readFileSync(p);
const lat = (s) => Buffer.from(s, "latin1");

// A run that must stop: exit 1, the given message, target bytes unchanged, no backup made.
function assertStopped(t, orig, message) {
  const r = run(t);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.out, message);
  assert.deepEqual(bytes(t.file), orig);
  assert.deepEqual(baks(t), []);
}

for (const [name, nl] of [["CRLF", "\r\n"], ["LF", "\n"]]) {
  test(`refresh ${name}: only the text between the markers changes, one backup, rerun up to date`, () => {
    const before = `owner top${nl}line 2 with trailing  ${nl}${nl}`;
    const after = `${nl}owner bottom${nl}no final newline`;
    const orig = lat(before + S + nl + "# old core" + nl + "KAIZEN_ROOT=/old/path" + nl + E + after);
    const t = setup(orig);
    const r = run(t);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, "core refreshed");
    assert.deepEqual(bytes(t.file), lat(before + S + nl + coreText(t.root, nl) + E + after));
    assert.deepEqual(baks(t), [`CLAUDE.md.bak-${STAMP}`]);
    assert.deepEqual(bytes(`${t.file}.bak-${STAMP}`), orig);
    const written = bytes(t.file);
    const r2 = run(t, STAMP2);
    assert.equal(r2.code, 0, r2.err);
    assert.equal(r2.out, "core up to date");
    assert.deepEqual(bytes(t.file), written);
    assert.deepEqual(baks(t), [`CLAUDE.md.bak-${STAMP}`]);
  });

  test(`append ${name}: owner text kept, block in the target's line ending, rerun up to date with one backup`, () => {
    for (const root of [rootWith("\r\n"), rootWith("\n")]) {
      for (const tail of [nl, ""]) {
        const owner = lat(`owner text${nl}second line${tail}`);
        const t = setup(owner, root);
        const r = run(t);
        assert.equal(r.code, 0, r.err);
        assert.equal(r.out, "core appended");
        const sep = (tail === "" ? nl : "") + nl;
        assert.deepEqual(bytes(t.file), lat(`owner text${nl}second line${tail}${sep}${S}${nl}${coreText(root, nl)}${E}${nl}`));
        assert.deepEqual(baks(t), [`CLAUDE.md.bak-${STAMP}`]);
        assert.deepEqual(bytes(`${t.file}.bak-${STAMP}`), owner);
        const written = bytes(t.file);
        const r2 = run(t, STAMP2);
        assert.equal(r2.code, 0, r2.err);
        assert.equal(r2.out, "core up to date");
        assert.deepEqual(bytes(t.file), written);
        assert.deepEqual(baks(t), [`CLAUDE.md.bak-${STAMP}`]);
      }
    }
  });
}

test("append: a target with no line ending at all gets LF, rerun up to date", () => {
  const t = setup(lat("owner"));
  const r = run(t);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, "core appended");
  assert.deepEqual(bytes(t.file), lat(`owner\n\n${S}\n${coreText(t.root, "\n")}${E}\n`));
  assert.equal(run(t, STAMP2).out, "core up to date");
  assert.deepEqual(baks(t), [`CLAUDE.md.bak-${STAMP}`]);
});

test("missing or empty target takes the line ending of CORE.md", () => {
  for (const root of [rootWith("\r\n"), rootWith("\n")]) {
    const nl = root === REPO ? "\r\n" : "\n";
    const missing = setup(undefined, root);
    const r = run(missing);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, "core appended");
    assert.deepEqual(bytes(missing.file), lat(`${S}${nl}${coreText(root, nl)}${E}${nl}`));
    assert.deepEqual(baks(missing), []);
    const r2 = run(missing, STAMP2);
    assert.equal(r2.out, "core up to date");
    assert.deepEqual(baks(missing), []);

    const empty = setup("", root);
    assert.equal(run(empty).out, "core appended");
    assert.deepEqual(bytes(empty.file), lat(`${S}${nl}${coreText(root, nl)}${E}${nl}`));
    assert.deepEqual(baks(empty), [`CLAUDE.md.bak-${STAMP}`]);
    assert.equal(run(empty, STAMP2).out, "core up to date");
    assert.deepEqual(baks(empty), [`CLAUDE.md.bak-${STAMP}`]);
  }
});

test("rerun on a first install writes nothing and makes no backup", () => {
  const t = setup(undefined);
  assert.equal(run(t).code, 0);
  const first = bytes(t.file);
  const r = run(t, STAMP2);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, "core up to date");
  assert.deepEqual(bytes(t.file), first);
  assert.deepEqual(baks(t), []);
});

test("a marker quoted inside a line is plain text: owner text is kept", () => {
  for (const nl of ["\r\n", "\n"]) {
    const before = `see "${S}" in the docs${nl}more owner text${nl}`;
    const after = `and ${E} quoted too${nl}last owner line${nl}`;
    const orig = lat(before + S + nl + "# old core" + nl + E + nl + after);
    const t = setup(orig);
    const r = run(t);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, "core refreshed");
    assert.deepEqual(bytes(t.file), lat(before + S + nl + coreText(t.root, nl) + E + nl + after));
    assert.deepEqual(baks(t), [`CLAUDE.md.bak-${STAMP}`]);
  }
});

test("a file with only quoted markers gets the block appended", () => {
  const orig = lat(`quote ${S} and ${E} here\n`);
  const t = setup(orig);
  const r = run(t);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, "core appended");
  assert.deepEqual(bytes(t.file), lat(`quote ${S} and ${E} here\n\n${S}\n${coreText(t.root, "\n")}${E}\n`));
});

test("two blocks: exit 1, no write, no backup", () => {
  const block = `${S}\r\n# core\r\n${E}\r\n`;
  const orig = lat(`top\r\n${block}middle\r\n${block}`);
  assertStopped(setup(orig), orig, BAD_MARKERS);
});

test("a lone start marker: exit 1, no write, no backup", () => {
  const orig = lat(`top\r\n${S}\r\nno end\r\n`);
  assertStopped(setup(orig), orig, BAD_MARKERS);
});

test("a lone end marker: exit 1, no write, no backup", () => {
  const orig = lat(`top\r\n${E}\r\nno start\r\n`);
  assertStopped(setup(orig), orig, BAD_MARKERS);
});

test("end marker before start marker: exit 1, no write, no backup", () => {
  const orig = lat(`top\n${E}\nmiddle\n${S}\nbottom\n`);
  assertStopped(setup(orig), orig, BAD_MARKERS);
});

test("bytes outside the block are kept, including 0xFF, on refresh and append", () => {
  const before = Buffer.concat([lat("owner \xFF \xE9 top\r\n"), Buffer.from("café ✓\r\n", "utf8")]);
  const after = Buffer.concat([lat("\xFF bottom \x80\r\n"), Buffer.from([0xc3, 0x28, 0x0d, 0x0a])]);
  const refresh = Buffer.concat([before, lat(`${S}\r\n# old\r\n${E}\r\n`), after]);
  const t = setup(refresh);
  const r = run(t);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, "core refreshed");
  assert.deepEqual(bytes(t.file), Buffer.concat([before, lat(`${S}\r\n${coreText(t.root, "\r\n")}${E}\r\n`), after]));
  assert.deepEqual(bytes(`${t.file}.bak-${STAMP}`), refresh);

  const owner = Buffer.concat([before, after]);
  const a = setup(owner);
  assert.equal(run(a).out, "core appended");
  assert.deepEqual(bytes(a.file), Buffer.concat([owner, lat(`\r\n${S}\r\n${coreText(a.root, "\r\n")}${E}\r\n`)]));
  assert.equal(run(a, STAMP2).out, "core up to date");
  assert.deepEqual(baks(a), [`CLAUDE.md.bak-${STAMP}`]);
});

test("backup collision: exit 1, target and backup untouched", () => {
  for (const orig of [lat(`owner\r\n${S}\r\n# old\r\n${E}\r\n`), lat("owner only\r\n")]) {
    const t = setup(orig);
    const sentinel = lat("do not overwrite");
    fs.writeFileSync(`${t.file}.bak-${STAMP}`, sentinel);
    const r = run(t);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.out, `backup ${t.file}.bak-${STAMP} already exists, stopped`);
    assert.deepEqual(bytes(t.file), orig);
    assert.deepEqual(bytes(`${t.file}.bak-${STAMP}`), sentinel);
    assert.deepEqual(baks(t), [`CLAUDE.md.bak-${STAMP}`]);
  }
});
