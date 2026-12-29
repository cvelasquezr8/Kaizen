// Read-only lint of the Kaizen hooks. No dependencies. Prints one PASS or FAIL line per check, then HOOKS OK or HOOKS FAIL.
// Usage: node checks/check-hooks.mjs [root]   (root: the repo root; wins over KAIZEN_ROOT; default: the parent of this folder)
// Every folder under hooks/ except lib/ is one hook, `<name>/<name>.mjs`:
// - a guard (its script imports runGuard from lib/guard-core.mjs) needs `<name>.test.mjs`, a snippet entry with `onFailure: "block"` in
//   hooks/settings.snippet.json (without it a crashing guard lets the call through), and a forced-failure case in its test
//   (KAIZEN_GUARD_FORCE_FAIL);
// - any other hook is advisory by design (it fails open) and must say so in one of the first lines of its script:
//   `// class: advisory - <reason>`. A script that runs on the guard core and says so is fail-open too: it needs the test
//   file and the forced-failure case of a guard, and its snippet entry must have no onFailure.
// Exit: 0 all checks pass, 1 any FAIL, 3 the snippet could not be read (nothing else is judged).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(process.argv[2] ?? process.env.KAIZEN_ROOT ?? fileURLToPath(new URL('..', import.meta.url)));
const HOOKS = path.join(ROOT, 'hooks');
const HEADER_LINES = 20;
const ADVISORY = /^\s*\/\/\s*class:\s*advisory\s*[-:,]\s*\S/;
const GUARD_IMPORT = /^\s*import\s[^;\n]*\brunGuard\b[^;\n]*guard-core\.mjs|^\s*import\s+\*\s+as\s+(\w+)\s+from\s+['"][^'"\n]*guard-core\.mjs['"][^]*\b\1\.runGuard\(/m;
const isFile = (f) => fs.statSync(f, { throwIfNoEntry: false })?.isFile() === true;
const read = (f) => fs.readFileSync(f, 'utf8').replace(/^﻿/, '');

let snippet;
try {
  snippet = JSON.parse(read(path.join(HOOKS, 'settings.snippet.json')));
  if (snippet === null || typeof snippet !== 'object' || Array.isArray(snippet.hooks) || typeof snippet.hooks !== 'object' || snippet.hooks === null) throw new Error('no hooks object');
} catch {
  console.log('UNKNOWN hooks/settings.snippet.json | the snippet cannot be read or has no hooks object');
  process.exit(3);
}
const entries = Object.values(snippet.hooks).flat().flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : []));

let failed = false;
const failures = new Set();
const report = (hook, ok, check, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${hook} | ${check}${detail ? ` | ${detail}` : ''}`);
  if (!ok) { failed = true; failures.add(hook); }
};

const names = fs.readdirSync(HOOKS, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'lib').map((e) => e.name).sort();
for (const name of names) {
  const script = path.join(HOOKS, name, `${name}.mjs`);
  if (!isFile(script)) { report(name, false, 'has a script', `${name}/${name}.mjs is missing`); continue; }
  const text = read(script);
  const advisory = text.split(/\r?\n/).slice(0, HEADER_LINES).some((l) => ADVISORY.test(l));

  if (GUARD_IMPORT.test(text)) {
    const testFile = path.join(HOOKS, name, `${name}.test.mjs`);
    report(name, isFile(testFile), 'has a test file', `${name}.test.mjs`);
    const wired = entries.filter((h) => String(h?.command).replace(/\\/g, '/').includes(`/hooks/${name}/${name}.mjs`));
    const [wanted, said] = advisory ? [undefined, 'snippet entry has no onFailure'] : ['block', 'snippet entry has onFailure "block"'];
    report(name, wired.length > 0 && wired.every((h) => h.onFailure === wanted), said, wired.length ? '' : 'not in the snippet');
    report(name, isFile(testFile) && read(testFile).includes('KAIZEN_GUARD_FORCE_FAIL'), 'test has a forced-failure case', 'KAIZEN_GUARD_FORCE_FAIL');
  } else {
    report(name, advisory, 'advisory header', `a line "// class: advisory - <reason>" in the first ${HEADER_LINES} lines`);
  }
}

console.log(`hooks checked: ${names.length}`);
console.log(failed ? `HOOKS FAIL (${[...failures].join(', ')})` : 'HOOKS OK');
process.exit(failed ? 1 : 0);
