// Helpers shared by the installer test files (install*.test.mjs). Not a test file.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..').replace(/\\/g, '/');
export const S = '<!-- kaizen-core:start -->';
export const E = '<!-- kaizen-core:end -->';
export const BAD = 'core markers must be one start line followed by one end line, stopped';

const scratch = [];
export const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-install-')).replace(/\\/g, '/');
  scratch.push(d);
  return d;
};

export const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
export const read = (p) => fs.readFileSync(p, 'utf8');
export const write = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
export const json = (p) => JSON.parse(read(p));

// A copy of the Kaizen folders the installer reads, with the script under test inside it (it finds its root from its own path).
// An install into a `.claude` folder ends by running the clone's doctor, which costs more than the install itself, so the
// root holds a stub that passes; a test that depends on what the doctor finds asks for the real one.
export function fakeRoot({ doctor = 'stub' } = {}) {
  const root = tmp();
  for (const d of ['skills', 'agents', 'hooks', 'tools']) fs.cpSync(`${REPO}/${d}`, `${root}/${d}`, { recursive: true });
  fs.copyFileSync(`${REPO}/CORE.md`, `${root}/CORE.md`);
  fs.mkdirSync(`${root}/checks`);
  if (doctor === 'real') {
    // The doctor loads the liveness check by path from the clone; a root without it would fail the doctor.
    for (const f of ['doctor.mjs', 'liveness.mjs', 'liveness-scan.mjs', 'liveness-triggers.json', 'start-context.mjs', 'schedule.mjs', 'schedule.json']) fs.copyFileSync(`${REPO}/checks/${f}`, `${root}/checks/${f}`);
  } else write(`${root}/checks/doctor.mjs`, "console.log('doctor stub: nothing checked');\n");
  return root;
}
// A home folder with the target `<home>/.claude`; the target folder is not created.
export function profile() {
  const home = tmp();
  return { home, target: `${home}/.claude` };
}
// Black box: the copied script as a child process.
export function cli(root, args) {
  const r = spawnSync(process.execPath, [`${root}/tools/install/install.mjs`, ...args], { encoding: 'utf8', cwd: root });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
// The same script in this process with a chosen clock, so two steps of one test never share a backup stamp. The installed copy
// of this file may only load files by literal name, so each test file passes its own loader in.
export function makeStep(load) {
  const modules = new Map();
  return async function step(root, args, second = 0) {
    if (!modules.has(root)) modules.set(root, await load(pathToFileURL(`${root}/tools/install/install.mjs`).href));
    const r = modules.get(root).execute(args, new Date(2026, 0, 1, 0, 0, second));
    return { code: r.code, out: r.out.join('\n'), err: r.err ?? '' };
  };
}
export const stamp = (second) => `20260101-0000${String(second).padStart(2, '0')}`;

// Every file (content hash, and mtime on request) and folder under dir.
export function snap(dir, mtime = false) {
  const out = {};
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = `${d}/${e.name}`;
      if (e.isSymbolicLink()) out[`${rel}${e.name}`] = 'link';
      else if (e.isDirectory()) { out[`${rel}${e.name}/`] = ''; walk(p, `${rel}${e.name}/`); }
      else out[`${rel}${e.name}`] = sha(fs.readFileSync(p)) + (mtime ? `:${fs.statSync(p).mtimeMs}` : '');
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}
export const without = (o, prefix) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith(prefix)));

// Everything Kaizen owns, as `<target rel path>` -> source file.
export function ownedFiles(root) {
  const m = {};
  const walk = (d, rel, to) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${d}/${e.name}`, `${rel}${e.name}/`, to);
      else m[`${to}${rel}${e.name}`] = `${d}/${e.name}`;
    }
  };
  for (const n of fs.readdirSync(`${root}/skills`)) walk(`${root}/skills/${n}`, '', `skills/${n}/`);
  walk(`${root}/agents`, '', 'agents/');
  walk(`${root}/hooks`, '', 'kaizen/hooks/');
  walk(`${root}/tools`, '', 'kaizen/tools/');
  m['kaizen/guards.json'] = `${root}/hooks/guards.default.json`;
  return m;
}
export const SKILL = (n) => `---\r\nname: ${n}\r\ndescription: owner skill ${n}\r\n---\r\nbody\r\n`;
export const SETTINGS = { theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } };
export const settingsText = (o) => `${JSON.stringify(o, null, 2)}\n`;

// Copying Kaizen costs more than most tests do. A test that never writes, deletes or renames anything under its root, and runs
// no git there, takes the one copy of its doctor kind; registerCleanup fails the file when a shared copy changed.
const shared = new Map();
// Content alone misses a file written again as it was, or made read-only, so each path also carries its mode and each file
// its mtime. A folder's mtime moves whenever an entry comes or goes, which the entries themselves already show.
const sharedSnap = (root) => Object.fromEntries(Object.entries(snap(root)).map(([k, content]) => {
  const stat = fs.lstatSync(`${root}/${k}`);
  return [k, `${content}:${stat.mode}${stat.isDirectory() ? '' : `:${stat.mtimeMs}`}`];
}));
export function sharedRoot({ doctor = 'stub' } = {}) {
  if (!shared.has(doctor)) {
    const root = fakeRoot({ doctor });
    shared.set(doctor, { root, before: sharedSnap(root) });
  }
  return shared.get(doctor).root;
}
// Every path of a shared copy that was added, removed or changed since the copy was made.
const sharedChanges = () => [...shared.values()].flatMap(({ root, before }) => {
  const now = sharedSnap(root);
  return [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((k) => before[k] !== now[k]).map((k) => `${root}/${k}`);
});
// Each test file passes its own `after`: the shared copies are checked and every scratch folder of the file is removed.
export function registerCleanup(after) {
  after(() => {
    const changed = sharedChanges();
    scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
    // The report names this file for a failing hook, so the message carries the name of the test file that ran.
    assert.deepEqual(changed, [], `a test of ${path.basename(process.argv[1])} changed a shared copy of Kaizen: ${changed.join(', ')}`);
  });
}

export const yes = (target) => ['--target', target, '--yes'];
export const manifestOf = (target) => json(`${target}/kaizen/manifest.json`);
export const snippetHooks = (target) => {
  const home = path.resolve(target, 'kaizen').replace(/\\/g, '/');
  const sn = JSON.parse(read(`${REPO}/hooks/settings.snippet.json`).split('<KAIZEN_HOME>').join(home));
  return Object.entries(sn.hooks).flatMap(([event, gs]) => gs.map((group) => ({ event, group, command: group.hooks[0].command })));
};

// Makes `home` the home of this process: the installer uses a recorded overlay by itself only for a target directly in it.
export function atHome(home) {
  process.env.USERPROFILE = home;
  process.env.HOME = home;
}

export const OWNER = 'owner rules line\r\nsecond line\r\n';
// A fake private overlay folder: never a real one.
export function overlay(extra = {}) {
  const dir = tmp();
  const files = { 'owner-rules.md': OWNER, 'RTK.md': 'rtk\r\n', 'output-styles/terse.md': 'terse style\r\n', 'output-styles/deep/more.md': 'more style\r\n', ...extra };
  for (const [rel, text] of Object.entries(files)) if (text !== null) write(`${dir}/${rel}`, text);
  return dir;
}
export const withOverlay = (target, dir) => ['--target', target, '--overlay', dir, '--yes'];
export const uninstallYes = (target) => ['--target', target, '--uninstall', '--yes'];
export const fragment = (o) => ({ 'settings.json': JSON.stringify(o) });
export const settingsOf = (target) => json(`${target}/settings.json`);

export const OTHER = { matcher: 'Edit', hooks: [{ type: 'command', command: 'echo other', timeout: 3 }, { type: 'command', command: 'node "/srv/clone/hooks/memcheck-hook/other.mjs"' }, { type: 'command', command: 'node "/srv/clone/hooks/unknown-hook/unknown-hook.mjs"' }] };
export const tailOf = (command) => /hooks[\\/]([^\\/]+)[\\/]\1\.mjs"/.exec(command)?.[1];
export const commandsOf = (s) => Object.values(s.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
