// Kaizen brain-agnostic check: every brain mention has a brain-less path, method/brain.md keeps the Docs first layout and the brain stays optional. Read-only, no deps.
// Usage: node checks/check-brain-agnostic.mjs [root]   (else KAIZEN_ROOT, else the parent of this folder)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.argv[2] || process.env.KAIZEN_ROOT || path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const couldNot = (what) => { console.log(`BRAIN-AGNOSTIC COULD NOT CHECK (${what})`); process.exit(2); };
try {
  if (!fs.statSync(ROOT).isDirectory()) throw new Error('not a folder');
  fs.readdirSync(ROOT);
} catch (e) {
  couldNot(`${ROOT}: ${e.code || e.message}`);
}

const rel = (abs) => path.relative(ROOT, abs).split(path.sep).join('/');
const mdIn = (d) => {
  const dir = path.join(ROOT, d);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.md')).map((n) => path.join(dir, n)) : [];
};
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.md') ? [path.join(d, e.name)] : [])) : []);
const files = [path.join(ROOT, 'CORE.md'), ...mdIn('method'), ...mdIn('templates'), ...walk(path.join(ROOT, 'skills'))]
  .filter((p) => fs.existsSync(p))
  .map(rel)
  .sort();
if (!files.length) couldNot(`no scanned files under ${ROOT}`);

// "item folder" in any case; "Docs first" only as the section name.
const hasPath = (s) => /item folder/i.test(s) || s.includes('Docs first');
const problems = [];
let mentions = 0, badMentions = 0;
const mentionFiles = new Set();
const fail = (text) => problems.push(`FAIL ${text}`);
const read = (f) => {
  try { return fs.readFileSync(path.join(ROOT, f), 'utf8').split(/\r?\n/); } catch (e) { return couldNot(`${f}: ${e.code || e.message}`); }
};
const texts = new Map(files.map((f) => [f, read(f)]));

// Rule A (every mention has a brain-less path) and the Rule C line scan.
for (const f of files) {
  let heading = '';
  texts.get(f).forEach((raw, i) => {
    const line = raw.trim();
    if (line.includes('first task of the first Item')) fail(`${f}:${i + 1} brain made mandatory`);
    if (/^#{1,6}\s/.test(line)) { heading = line; return; }
    const left = line.replace(/[\w./-]*brain\.md/g, '').replace(/Memory and brain/g, '');
    if (!/\bbrains?\b/i.test(left)) return;
    mentions++;
    mentionFiles.add(f);
    if (hasPath(line) || hasPath(heading)) return;
    badMentions++;
    fail(`${f}:${i + 1} ${line.slice(0, 120)}`);
  });
}

// Rules B and C on method/brain.md.
const BRAIN = 'method/brain.md';
if (!texts.has(BRAIN)) fail(`${BRAIN}: missing (Docs first layout and optional brain cannot be checked)`);
else {
  const lines = texts.get(BRAIN);
  const section = (name) => {
    const s = lines.findIndex((l) => l.trim() === `## ${name}`);
    if (s < 0) return null;
    const e = lines.findIndex((l, i) => i > s && l.startsWith('## '));
    return lines.slice(s + 1, e < 0 ? lines.length : e);
  };
  const docs = section('Docs first');
  if (!docs) fail(`${BRAIN}: no "## Docs first" section`);
  else {
    const text = docs.join('\n');
    for (const entry of ['brief.md', 'teach-back.md', 'inbox/', 'gaps.md', 'docs/index.md', 'docs/<axis-1>/<axis-2>/technical.md', 'docs/<axis-1>/<axis-2>/business.md']) {
      if (!text.includes(entry)) fail(`${BRAIN}: Docs first lacks ${entry}`);
    }
    if (!docs.some((l) => l.includes('Change') && l.includes('notes repo'))) fail(`${BRAIN}: Docs first lacks the Change line`);
  }
  const all = lines.join('\n');
  if (!all.includes('links the item folder')) fail(`${BRAIN}: lacks "links the item folder"`);
  if (!all.includes('the owner asks for')) fail(`${BRAIN}: lacks "the owner asks for"`);
  const graph = section('Graph queries');
  if (!graph || !graph.join('\n').includes('without a brain')) fail(`${BRAIN}: Graph queries lacks "without a brain"`);
}

if (problems.length) console.log(problems.join('\n'));
console.log(problems.length === 0
  ? `BRAIN-AGNOSTIC OK (${mentions} mentions in ${mentionFiles.size} files, each with a brain-less path; layout and optional brain present)`
  : `BRAIN-AGNOSTIC FAIL (${problems.length} problems; ${badMentions} of ${mentions} mentions without a brain-less path)`);
process.exit(problems.length === 0 ? 0 : 1);
