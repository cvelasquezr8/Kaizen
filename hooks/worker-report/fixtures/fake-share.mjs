// A stand-in for the WSL share and for wsl, so that no hook test needs WSL (shared by the judge-tripwire and worker-report tests).
// `\\wsl.localhost\<distro>\p` and `\\wsl$\<distro>\p` are `root\p`: a preload maps them for the hook process, and the fake wsl
// (KAIZEN_GUARD_WSL) maps the Linux folder of `-C` there, runs git and prints the top level back as a Linux path.
// FAKE_SHARE_NAMES ({"<Linux name>": "<folder under root>"}) renames first segments: two Linux folders that differ only in letter case
// cannot both exist on a Windows disk. FAKE_WSL makes the wsl or its git fail in one of the ways below.
import fs from 'node:fs';
import path from 'node:path';

const fwd = (p) => p.replaceAll('\\', '/');
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function fakeShare(dir, distro) {
  const root = fs.realpathSync.native(dir);
  const write = (name, text) => { const f = path.join(root, name); fs.writeFileSync(f, text); return f; };
  const preload = write('share.cjs', `const fs = process.getBuiltinModule('fs');
const root = ${JSON.stringify(root)};
const names = JSON.parse(process.env.FAKE_SHARE_NAMES || '{}');
const back = Object.fromEntries(Object.entries(names).map(([linux, folder]) => [folder, linux]));
const rename = (rest, table) => rest.replace(/^\\\\([^\\\\]+)/, (all, name) => '\\\\' + (Object.hasOwn(table, name) ? table[name] : name));
const SHARE = new RegExp(${JSON.stringify(`^\\\\\\\\(?:\\?\\\\UNC\\\\)?(?:wsl\\.localhost|wsl\\$)\\\\${escape(distro)}(?=\\\\|$)`)}, 'i');
const hit = (p) => (typeof p === 'string' ? SHARE.exec(p.replaceAll('/', '\\\\')) : null);
const map = (p) => { const m = hit(p); return m ? root + rename(p.replaceAll('/', '\\\\').slice(m[0].length), names) : p; };
for (const name of ['existsSync', 'statSync', 'readFileSync']) { const real = fs[name]; fs[name] = (p, ...rest) => real(map(p), ...rest); }
const realpath = fs.realpathSync;
fs.realpathSync = Object.assign((p, ...rest) => { const m = hit(p); return m ? m[0] + rename(realpath(map(p), ...rest).slice(root.length), back) : realpath(p, ...rest); }, { native: realpath.native });
`);
  const log = path.join(root, 'fake-wsl.log');
  const wsl = write('fake-wsl.mjs', `import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const [flag, distro, exec, ...argv] = args;
if (flag !== '-d' || distro !== ${JSON.stringify(distro)} || exec !== '--exec') process.exit(-1); // as wsl answers an unknown distribution
if (process.env.FAKE_WSL === 'no-git') process.exit(1);
if (process.env.FAKE_WSL === 'broken') process.exit(-1);
if (process.env.FAKE_WSL === 'hang') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
if (process.env.FAKE_WSL === 'diff-fails' && argv.includes('diff')) process.exit(128);
if (process.env.FAKE_WSL === 'head-fails' && argv.includes('HEAD') && argv.includes('--verify')) process.exit(-1);
if (process.env.FAKE_WSL === 'head-128' && argv.includes('HEAD') && argv.includes('--verify')) process.exit(128);
const names = JSON.parse(process.env.FAKE_SHARE_NAMES || '{}');
const rename = (p, table) => p.replace(/^\\/([^/\\r\\n]+)/, (all, name) => '/' + (Object.hasOwn(table, name) ? table[name] : name));
if (argv[1] === '-C') argv[2] = ${JSON.stringify(fwd(root))} + rename(argv[2], names);
const r = spawnSync(argv[0], argv.slice(1), { stdio: ['inherit', 'pipe', 'inherit'], maxBuffer: 1 << 26 });
let out = r.stdout ?? Buffer.alloc(0);
if (argv.includes('--show-toplevel')) {
  const top = out.toString('utf8').replace(new RegExp(${JSON.stringify(escape(fwd(root)))}, 'i'), '');
  out = rename(top, Object.fromEntries(Object.entries(names).map(([linux, folder]) => [folder, linux])));
}
fs.writeSync(1, out);
process.exit(r.status ?? 1);
`);
  fs.writeFileSync(log, '');
  return {
    env: { KAIZEN_GUARD_TEST: '1', KAIZEN_GUARD_WSL: wsl, NODE_OPTIONS: `--require "${fwd(preload)}"` },
    reset: () => fs.writeFileSync(log, ''),
    calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
  };
}
