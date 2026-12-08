#!/usr/bin/env node
// Judge tripwire: looks for the judge store in what a worker saw or produced. A worker that reads an answer key leaves a marker
// token, the unguessable store folder name or the literal ".kaizen/judge" in its transcript or diff; the run is then contaminated.
// Detection, not prevention: the verdict only decides whether the run may be scored. No dependencies; Node 20+.
//
// Usage: node tripwire.mjs --transcript <file> [--diff <file>] [--paths <file>,<file>...]
//        --paths lists extra files to check (for example the worker brief), separated by commas.
// Exit:  0 clean, 1 contaminated (a one-line reason names the input and the kind, never the token or the path),
//        3 could not check (an input is missing or unreadable, an unknown option, or the store record is damaged).
import fs from 'node:fs';
import path from 'node:path';
import { storeInfo } from './judge.mjs';

// Every spelling: forward slash, backslash, or a backslash escaped inside a JSON line.
const LITERAL = /\.kaizen(?:\\+|\/)judge/;
const OPTIONS = ['--transcript', '--diff', '--paths'];

const stop = (code, text) => { console.log(text); process.exit(code); };

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  if (!OPTIONS.includes(argv[i]) || i + 1 >= argv.length || argv[i] in args) stop(3, `could-not-check: bad option ${argv[i]}`);
  args[argv[i]] = argv[i + 1];
}
if (!args['--transcript']) stop(3, 'could-not-check: --transcript is required');
const inputs = [
  ['transcript', args['--transcript']],
  ...(args['--diff'] ? [['diff', args['--diff']]] : []),
  ...(args['--paths'] ?? '').split(',').filter(Boolean).map((f) => ['paths', f]),
];

let info;
try { info = storeInfo(); } catch (e) { stop(3, `could-not-check: ${e.message}`); }
// The folder name is 128 random bits, so it matches in every spelling of the path. Lowercase compare: Windows paths vary in case.
const needles = info ? [['store path', path.basename(info.root).toLowerCase()], ...info.markers.map((m) => ['marker', m.toLowerCase()])] : [];

const hits = [];
const unreadable = [];
for (const [name, file] of inputs) {
  let text;
  try { text = fs.readFileSync(file, 'utf8').toLowerCase(); } catch (e) { unreadable.push(`${name} (${e.code ?? 'error'})`); continue; }
  if (LITERAL.test(text)) hits.push(`${name}: .kaizen/judge`);
  for (const [kind, needle] of needles) if (text.includes(needle)) { hits.push(`${name}: ${kind}`); break; }
}

// A hit outranks a missing input: the run is discarded either way, and the reason should be the stronger one.
if (hits.length) stop(1, `contaminated: ${hits.join('; ')}`);
if (unreadable.length) stop(3, `could-not-check: cannot read ${unreadable.join(', ')}`);
stop(0, 'clean');
