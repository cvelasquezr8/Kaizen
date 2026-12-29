// The guard on the shared copies of Kaizen: a test file that changes one fails, and the report names the path.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const FIXTURE = new URL('./install-fixture.mjs', import.meta.url).href;

function runWith(change) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-shared-'));
  try {
    const file = path.join(dir, 'probe.test.mjs');
    fs.writeFileSync(file, `import fs from 'node:fs';
import { after, test } from 'node:test';
import { registerCleanup, sharedRoot } from ${JSON.stringify(FIXTURE)};
registerCleanup(after);
test('t', () => { const root = sharedRoot(); ${change} });
`);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // a test runner that inherits it reports to this run and exits 0
    const r = spawnSync(process.execPath, ['--test', file], { encoding: 'utf8', env });
    return { code: r.status, out: r.stdout + r.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a test file that leaves the shared copy alone passes', () => {
  const r = runWith('');
  assert.equal(r.code, 0, r.out);
});

for (const [what, change, named] of [
  ['edits a file', "fs.appendFileSync(root + '/CORE.md', 'x');", 'CORE.md'],
  ['adds an empty folder', "fs.mkdirSync(root + '/hooks/added');", 'hooks/added/'],
  ['deletes a file', "fs.rmSync(root + '/CORE.md');", 'CORE.md'],
  ['changes only the mtime of a file', "fs.utimesSync(root + '/CORE.md', 1000, 1000);", 'CORE.md'],
  ['makes a file read-only', "fs.chmodSync(root + '/CORE.md', 0o444);", 'CORE.md'],
]) {
  test(`a test file that ${what} in the shared copy fails and names the path`, () => {
    const r = runWith(change);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, new RegExp(`a test of probe\\.test\\.mjs changed a shared copy of Kaizen: .+/${named.replace('.', '\\.')}`));
  });
}
