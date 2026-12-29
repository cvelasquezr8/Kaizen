// Runs checks/check-hooks.mjs on the repo and on scratch hook folders; the repo is never written.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');
const CHECK = `${REPO}/checks/check-hooks.mjs`;
const scratch = [];
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const GUARD = "import { runGuard } from '../lib/guard-core.mjs';\nrunGuard({ name: 'demo-guard', rules: [] });\n";
const GUARD_TEST = "import { test } from 'node:test';\ntest('forced failure exits 1', () => { process.env.KAIZEN_GUARD_FORCE_FAIL = '1'; });\n";
const ADVISORY = '#!/usr/bin/env node\n// class: advisory - fails open on purpose: it only reminds, a crash must not stop work.\nconsole.log("hi");\n';
const entry = (name, extra = {}) => ({ matcher: 'Bash', hooks: [{ type: 'command', command: `node "<KAIZEN_HOME>/hooks/${name}/${name}.mjs"`, timeout: 5, ...extra }] });
const snippet = (...groups) => `${JSON.stringify({ hooks: { PreToolUse: groups } }, null, 2)}\n`;

// A scratch root with one guard and one advisory hook that pass; a test then breaks one thing.
function root(change = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-hooks-')).replace(/\\/g, '/');
  scratch.push(dir);
  write(`${dir}/hooks/lib/guard-core.mjs`, 'export const runGuard = () => {};\n');
  write(`${dir}/hooks/demo-guard/demo-guard.mjs`, GUARD);
  write(`${dir}/hooks/demo-guard/demo-guard.test.mjs`, GUARD_TEST);
  write(`${dir}/hooks/demo-note/demo-note.mjs`, ADVISORY);
  write(`${dir}/hooks/settings.snippet.json`, snippet(entry('demo-guard', { onFailure: 'block' }), entry('demo-note')));
  change(dir);
  return dir;
}
const run = (dir) => {
  const r = spawnSync(process.execPath, [CHECK, ...(dir ? [dir] : [])], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test('the repo passes: HOOKS OK and exit 0', () => {
  const r = run();
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^HOOKS OK$/m);
  for (const name of ['danger-guard', 'sensitive-path-guard', 'commit-guard']) assert.match(r.out, new RegExp(`^PASS ${name} \\|`, 'm'));
});

test('the root comes from the argument or from KAIZEN_ROOT', () => {
  const dir = root((d) => fs.rmSync(`${d}/hooks/demo-guard/demo-guard.test.mjs`));
  assert.equal(run(dir).code, 1);
  const r = spawnSync(process.execPath, [CHECK], { encoding: 'utf8', env: { ...process.env, KAIZEN_ROOT: dir } });
  assert.equal(r.status, 1);
  assert.equal(run(root()).code, 0);
});

test('a guard without a test file fails with exit 1', () => {
  const r = run(root((d) => fs.rmSync(`${d}/hooks/demo-guard/demo-guard.test.mjs`)));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL demo-guard \| has a test file/m);
  assert.match(r.out, /^HOOKS FAIL/m);
});

test('a guard whose snippet entry lacks onFailure block fails, also when it is not in the snippet at all', () => {
  for (const extra of [{}, { onFailure: 'continue' }, { onFailure: 'Block' }]) {
    const r = run(root((d) => write(`${d}/hooks/settings.snippet.json`, snippet(entry('demo-guard', extra), entry('demo-note')))));
    assert.equal(r.code, 1, JSON.stringify(extra));
    assert.match(r.out, /^FAIL demo-guard \| snippet entry has onFailure "block"/m);
  }
  const none = run(root((d) => write(`${d}/hooks/settings.snippet.json`, snippet(entry('demo-note')))));
  assert.equal(none.code, 1);
  assert.match(none.out, /^FAIL demo-guard \| snippet entry has onFailure "block"/m);
});

test('a guard imported as a namespace still needs onFailure block in the snippet', () => {
  const ns = "import * as core from '../lib/guard-core.mjs';\ncore.runGuard({ name: 'demo-note', rules: [] });\n";
  const r = run(root((d) => write(`${d}/hooks/demo-note/demo-note.mjs`, ns))) ;
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL demo-note \| snippet entry has onFailure "block"/m);
});

test('a guard whose test has no forced-failure case fails', () => {
  const r = run(root((d) => write(`${d}/hooks/demo-guard/demo-guard.test.mjs`, "import { test } from 'node:test';\ntest('x', () => {});\n")));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL demo-guard \| test has a forced-failure case/m);
});

test('an advisory hook needs a class: advisory header line with a reason', () => {
  const bare = run(root((d) => write(`${d}/hooks/demo-note/demo-note.mjs`, 'console.log("hi");\n')));
  assert.equal(bare.code, 1, bare.out);
  assert.match(bare.out, /^FAIL demo-note \| advisory header/m);
  for (const header of ['// class: advisory', '// class: advisory -', '// class: advisory:   ']) {
    const r = run(root((d) => write(`${d}/hooks/demo-note/demo-note.mjs`, `${header}\nconsole.log("hi");\n`)));
    assert.equal(r.code, 1, header);
    assert.match(r.out, /^FAIL demo-note \| advisory header/m, header);
  }
  // A header further down than the first lines of the file is not a header.
  const late = run(root((d) => write(`${d}/hooks/demo-note/demo-note.mjs`, `${'// filler\n'.repeat(60)}// class: advisory - late reason\n`)));
  assert.equal(late.code, 1);
});

test('an advisory hook may import guardHome from the guard core without becoming a guard', () => {
  const note = `#!/usr/bin/env node\n// class: advisory - fails open on purpose: it only logs.\nimport { guardHome } from '../lib/guard-core.mjs';\nconsole.log(guardHome);\n`;
  const r = run(root((d) => write(`${d}/hooks/demo-note/demo-note.mjs`, note)));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^PASS demo-note \| advisory header/m);
  assert.doesNotMatch(r.out, /demo-note \| has a test file/);
});

test('a hook folder with no script is reported', () => {
  const r = run(root((d) => fs.mkdirSync(`${d}/hooks/empty-hook`)));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL empty-hook \| has a script/m);
});

test('an unreadable snippet exits 3, and nothing else is judged', () => {
  for (const change of [(d) => write(`${d}/hooks/settings.snippet.json`, '{ not json'), (d) => fs.rmSync(`${d}/hooks/settings.snippet.json`), (d) => write(`${d}/hooks/settings.snippet.json`, '[]')]) {
    const r = run(root(change));
    assert.equal(r.code, 3, r.out + r.err);
    assert.match(r.out + r.err, /snippet/);
    assert.doesNotMatch(r.out, /^HOOKS OK$/m);
  }
});

test('a guard-core script with the advisory line is fail-open: it needs its test, the forced failure and a snippet entry with no onFailure', () => {
  const header = '// class: advisory - it only saves quota, so a crash must not stop work.\n';
  const failOpen = (change = () => {}, extra = {}) => run(root((d) => {
    write(`${d}/hooks/demo-guard/demo-guard.mjs`, `${header}${GUARD}`);
    write(`${d}/hooks/settings.snippet.json`, snippet(entry('demo-guard', extra), entry('demo-note')));
    change(d);
  }));
  const ok = failOpen();
  assert.equal(ok.code, 0, ok.out);
  for (const check of ['has a test file', 'snippet entry has no onFailure', 'test has a forced-failure case']) assert.match(ok.out, new RegExp(`^PASS demo-guard \\| ${check}`, 'm'), check);

  const failing = (r, check, label) => {
    assert.equal(r.code, 1, `${label}: ${r.out}`);
    assert.match(r.out, new RegExp(`^FAIL demo-guard \\| ${check}`, 'm'), label);
  };
  for (const onFailure of ['block', 'continue']) failing(failOpen(undefined, { onFailure }), 'snippet entry has no onFailure', onFailure);
  failing(failOpen((d) => write(`${d}/hooks/settings.snippet.json`, snippet(entry('demo-note')))), 'snippet entry has no onFailure', 'not in the snippet');
  failing(failOpen((d) => fs.rmSync(`${d}/hooks/demo-guard/demo-guard.test.mjs`)), 'has a test file', 'no test file');
  failing(failOpen((d) => write(`${d}/hooks/demo-guard/demo-guard.test.mjs`, "import { test } from 'node:test';\ntest('x', () => {});\n")), 'test has a forced-failure case', 'no forced failure');
  // without the line in its first lines, a guard-core script is a guard and must block on failure
  failing(failOpen((d) => write(`${d}/hooks/demo-guard/demo-guard.mjs`, `${'// filler\n'.repeat(60)}${header}${GUARD}`)), 'snippet entry has onFailure "block"', 'late line');
});
