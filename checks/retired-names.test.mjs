// A retired skill or tool name must not come back into the tree: the folders were removed, so any word-match is a stale caller.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');
const NAMES = ['cognitive-doc-design', 'plan-feature', 'skill-creator', 'skill-improver', 'skill-registry', 'work-unit-commits', 'tools/worktree', 'skills/handoff', 'skills/ponytail'];
// History stays as written; this file names the strings it searches for.
const SKIP = [':!changelog', ':!evidence', ':!lessons', ':!CHANGELOG.md', ':!checks/retired-names.test.mjs'];
// Exact file and text: the gentle-ai CLI hook `skill-registry refresh` is not the retired skill.
const ALLOWED = [
  { file: 'checks/check-catalog.mjs', text: 'gentle-ai skill-registry refresh' },
  { file: 'checks/check-catalog.mjs', text: '"skill-registry refresh"' },
  { file: 'catalog/hooks.md', text: '`gentle-ai skill-registry refresh`' },
];

test('no retired skill or tool name remains outside history', () => {
  const args = ['-C', REPO, 'grep', '-n', '-w', '-F', ...NAMES.flatMap((n) => ['-e', n]), '--', '.', ...SKIP];
  const r = spawnSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'" } });
  assert.ok(r.status === 0 || r.status === 1, `git grep failed: ${r.stderr}`);
  const hits = r.stdout.split(/\r?\n/).filter(Boolean).filter((l) => {
    const [file, , ...rest] = l.split(':');
    const text = rest.join(':');
    return !ALLOWED.some((a) => a.file === file && text.includes(a.text));
  });
  assert.deepEqual(hits.map((l) => l.slice(0, 160)), []);
});
