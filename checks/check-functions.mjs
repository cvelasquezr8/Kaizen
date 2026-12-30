// Read-only check that checks/functions.json, the contract of the functions, agrees with the liveness map. No dependencies.
// Usage: node checks/check-functions.mjs [--root <dir>] [--same <file>]   (root default: the parent of this folder)
// Prints one FAIL line per gap, then `FUNCTIONS OK <functions>` or `FUNCTIONS FAIL <gaps>`. With --same it also compares
// state, components and support with <file> and prints `SAME <functions>`, or one DIFF line each and `SAME FAIL <differences>`.
// Exit: 0 no gap and no difference, 1 any gap or difference, 2 usage error.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const usage = () => { console.error('usage: node checks/check-functions.mjs [--root <dir>] [--same <file>]'); process.exit(2); };

let rootArg;
let sameArg;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  const value = args[i + 1];
  if (!value || value.startsWith('--')) usage();
  if (args[i] === '--root') rootArg = value;
  else if (args[i] === '--same') sameArg = value;
  else usage();
}

const ROOT = path.resolve(rootArg ?? fileURLToPath(new URL('..', import.meta.url)));
const CONTRACT = 'checks/functions.json';
const MAP = 'checks/liveness-triggers.json';
const IDS = Array.from({ length: 71 }, (_, i) => `F${String(i + 1).padStart(2, '0')}`);
const KINDS = ['H', 'B', 'C', 'P', 'X'];
const STATES = ['acts', 'records', 'extend', 'build', 'waits', 'covered'];
const NEED_COMPONENTS = ['acts', 'records'];
const TEXTS = ['name', 'area', 'kind', 'state', 'due', 'quiet', 'proof', 'forcedBy'];

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isContract = (v) => isObject(v) && isObject(v.functions) && isObject(v.support);

const gaps = [];
const gap = (subject, field, problem) => gaps.push(`FAIL ${subject} ${field}: ${problem} (edit ${CONTRACT})`);

// The parsed file, or null after one gap that names it.
function load(file, name, fits) {
  let problem;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (fits(data)) return data;
    problem = 'wrong shape';
  } catch (e) {
    if (e instanceof SyntaxError) problem = 'not JSON';
    else problem = e.code === 'ENOENT' ? 'missing' : `cannot be read (${e.code})`;
  }
  gaps.push(`FAIL ${name}: ${problem}`);
  return null;
}

// A name or value taken from a file may hold line breaks; each gap and difference stays one line.
const print = (found) => { for (const line of found) console.log(line.replace(/[\r\n]+/g, ' ')); };

// JSON.parse keeps only the last block of a repeated id, so the ids are counted in the text of the contract.
function checkRepeats(text) {
  // Every string is matched, so a quoted id inside a text is never read as a key; a key is decoded, as "F\u00320" is F20.
  const strings = [...text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?/g)];
  const ids = strings.filter(([, , colon]) => colon).map(([, key]) => JSON.parse(key)).filter((key) => /^F\d\d$/.test(key));
  for (const id of new Set(ids)) if (ids.indexOf(id) !== ids.lastIndexOf(id)) gap(id, 'functions', 'written twice');
}

// Without a usable map (null) the checks that need it are skipped; its own line already fails the run.
function checkContract({ functions, support }, map) {
  for (const id of Object.keys(functions)) if (!IDS.includes(id)) gap(id, 'functions', 'id outside F01 to F71');
  for (const id of IDS) if (!Object.hasOwn(functions, id)) gap(id, 'functions', 'missing from the contract');

  const usedBy = new Map();
  for (const [id, entry] of Object.entries(functions)) {
    if (!isObject(entry)) { gap(id, 'functions', 'not an object'); continue; }
    for (const field of TEXTS) if (!isText(entry[field])) gap(id, field, 'missing or empty');
    if (isText(entry.kind) && !KINDS.includes(entry.kind)) gap(id, 'kind', `unknown "${entry.kind}"`);
    if (isText(entry.state) && !STATES.includes(entry.state)) gap(id, 'state', `unknown "${entry.state}"`);
    if (!Number.isInteger(entry.wave) || entry.wave < 1) gap(id, 'wave', 'not a whole number above 0');

    const list = entry.components;
    const components = Array.isArray(list) ? list.filter(isText) : [];
    if (!Array.isArray(list) || components.length !== list.length) gap(id, 'components', 'not a list of component ids');
    else if (!list.length && NEED_COMPONENTS.includes(entry.state)) gap(id, 'components', `empty, but the state is ${entry.state}`);
    for (const component of new Set(components)) {
      if (components.indexOf(component) !== components.lastIndexOf(component)) gap(id, 'components', `${component} is named twice`);
      if (map && !Object.hasOwn(map, component)) gap(id, 'components', `${component} is not in ${MAP}`);
      usedBy.set(component, [...(usedBy.get(component) ?? []), id]);
    }
  }

  for (const [component, reason] of Object.entries(support)) {
    if (!isText(reason)) gap(component, 'support', 'has no reason');
    if (map && !Object.hasOwn(map, component)) gap(component, 'support', `not in ${MAP}`);
    if (usedBy.has(component)) gap(component, 'support', `also a component of ${usedBy.get(component).join(', ')}`);
  }
  for (const component of Object.keys(map ?? {})) {
    if (!usedBy.has(component) && !Object.hasOwn(support, component)) gap(component, 'components', 'in no function and not in support');
  }
}

// What the contract (here) and the --same file (there) say differently, one line each.
function differences(here, there) {
  const found = [];
  const differ = (subject, field, problem) => found.push(`DIFF ${subject} ${field}: ${problem} (edit ${CONTRACT})`);
  const keys = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const onOneSide = (subject, field, a, b) => {
    if (Object.hasOwn(a, subject) && Object.hasOwn(b, subject)) return false;
    differ(subject, field, `only in the ${Object.hasOwn(a, subject) ? 'contract' : '--same file'}`);
    return true;
  };
  // The order of components counts: the first hook: or mod: one is what a function is about.
  const shown = (v) => JSON.stringify(v);

  for (const id of keys(here.functions, there.functions)) {
    if (onOneSide(id, 'functions', here.functions, there.functions)) continue;
    for (const field of ['state', 'components']) {
      const [mine, theirs] = [shown(here.functions[id]?.[field]), shown(there.functions[id]?.[field])];
      if (mine !== theirs) differ(id, field, `${mine} here, ${theirs} in the --same file`);
    }
  }
  for (const component of keys(here.support, there.support)) {
    if (onOneSide(component, 'support', here.support, there.support)) continue;
    if (here.support[component] !== there.support[component]) differ(component, 'support', 'reason differs');
  }
  return found;
}

const contract = load(path.join(ROOT, CONTRACT), CONTRACT, isContract);
const map = load(path.join(ROOT, MAP), MAP, isObject);
const other = sameArg === undefined ? null : load(path.resolve(sameArg), sameArg, isContract);
if (contract) {
  checkRepeats(fs.readFileSync(path.join(ROOT, CONTRACT), 'utf8'));
  checkContract(contract, map);
}

print(gaps);
console.log(gaps.length ? `FUNCTIONS FAIL ${gaps.length}` : `FUNCTIONS OK ${Object.keys(contract.functions).length}`);
let different = [];
if (contract && other) {
  different = differences(contract, other);
  print(different);
  console.log(different.length ? `SAME FAIL ${different.length}` : `SAME ${Object.keys(contract.functions).length}`);
}
process.exitCode = gaps.length || different.length ? 1 : 0;
