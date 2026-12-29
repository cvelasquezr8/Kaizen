// The line of the session start about an installed copy that is behind: files the installer ships changed between the commit
// in the manifest of this profile and the local main of the Kaizen checkout. null when there is nothing to say; a comparison
// that cannot be made is a line too. See README.md in this folder.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guardHome } from '../lib/guard-core.mjs';

const SHIPPED = ['CORE.md', 'skills', 'agents', 'hooks', 'tools']; // what tools/install/install.mjs copies out of a checkout
const MAIN = 'refs/heads/main';
const GIT_LIMIT_MS = 400; // for one call, and never more than what is left of the budget of the hook
const GIT_LEAST_MS = 50; // with less than this a call is not started
// A git hook sets these: with them git would read another repository than the checkout.
const ELSEWHERE = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'];
const NOT_COMPARABLE = 'git cannot compare the commit of its manifest with main';

// Its message is one of the fixed reasons of the line: no program output reaches the session.
class CannotCompare extends Error {}

const slashes = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');

// The commit the copy was installed from, or null when this profile has no installed copy.
function installedCommit(kaizenHome) {
  let version;
  try {
    version = JSON.parse(fs.readFileSync(path.join(kaizenHome, 'manifest.json'), 'utf8'))?.version;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new CannotCompare('its manifest cannot be read');
  }
  // Only a commit id goes to git: any other text could be read as an option or a branch.
  if (typeof version !== 'string' || !/^[0-9a-f]{4,64}$/.test(version)) throw new CannotCompare('its manifest has no commit id');
  return version;
}

// `limit` answers the milliseconds the next call may take.
function git(checkout, limit, args) {
  const timeout = limit();
  if (timeout < GIT_LEAST_MS) throw new CannotCompare('git took too long');
  const env = { ...process.env };
  for (const key of ELSEWHERE) delete env[key];
  let r;
  try {
    // Windows looks for `git` in the current folder of the child first: the checkout, never the folder of the session.
    r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', checkout, ...args], { cwd: checkout, encoding: 'utf8', env, timeout, windowsHide: true });
  } catch (error) { r = { error }; }
  if (!r.error) return r;
  throw new CannotCompare(r.error.code === 'ENOENT' ? 'git is not found' : r.error.code === 'ETIMEDOUT' ? 'git took too long' : 'git did not run');
}

// Why the commits could not be counted: what is wrong with the checkout, else with the commit.
function whyNot(checkout, limit) {
  const main = git(checkout, limit, ['rev-parse', '--verify', '--quiet', `${MAIN}^{commit}`]);
  if (main.status === 0) return NOT_COMPARABLE;
  return main.status === 1 ? 'the checkout has no main branch' : 'git cannot read the checkout';
}

// How many commits of main that the copy lacks touch a shipped file; 0 when the shipped files are the same.
function commitsBehind(checkout, commit, limit) {
  let folder = false;
  try { folder = fs.statSync(checkout).isDirectory(); } catch { /* said below */ }
  if (!folder) throw new CannotCompare('the checkout is missing');
  // The count goes first: outside a repository `git diff` would compare two files of these names instead of failing.
  const range = git(checkout, limit, ['rev-list', '--count', `${commit}..${MAIN}`, '--', ...SHIPPED]);
  if (range.status !== 0) throw new CannotCompare(whyNot(checkout, limit));
  if (!/^\d+\s*$/.test(range.stdout)) throw new CannotCompare('git cannot count the commits');
  const count = Number(range.stdout);
  if (!count) return 0;
  // Commits that cancel out leave the files as the copy has them.
  const diff = git(checkout, limit, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', commit, MAIN, '--', ...SHIPPED]);
  if (diff.status !== 0 && diff.status !== 1) throw new CannotCompare(NOT_COMPARABLE);
  return diff.status ? count : 0;
}

// `left` answers the milliseconds left of the budget of the caller.
export function behindLine(checkout, { kaizenHome = guardHome(), home = os.homedir(), limitMs = GIT_LIMIT_MS, left = () => Infinity } = {}) {
  const root = slashes(checkout);
  const limit = () => Math.floor(Math.min(limitMs, left()));
  try {
    const commit = installedCommit(kaizenHome);
    const count = commit === null ? 0 : commitsBehind(checkout, commit, limit);
    if (!count) return null;
    const profile = path.dirname(path.resolve(kaizenHome));
    const target = path.relative(path.join(home, '.claude'), profile) === '' ? '' : ` --target "${slashes(profile)}"`;
    return `Kaizen, installed copy is ${count} commits behind: node "${root}/tools/install/install.mjs" --yes${target}`;
  } catch (e) {
    return `Kaizen, could not compare the installed copy with ${root}: ${e instanceof CannotCompare ? e.message : 'unexpected error'}`;
  }
}
