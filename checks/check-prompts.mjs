// Prompt lint: byte budgets (with reasoned overrides and a byte delta against a base), retired model ids and history phrases,
// dead repo links, skill section order, and a routing audit of skill descriptions. Read-only, no deps, report mode.
// Usage: node checks/check-prompts.mjs [root] [--base <ref>] [--strict]
//   root     the Kaizen root (else KAIZEN_ROOT, else the parent of this folder); settings live in <root>/checks/prompt-lint.json
//   --base   git ref the DELTA lines compare against (default HEAD when the root is a git work tree)
//   --strict exit 1 when there is any WARN line (the default report mode always exits 0)
// Output: PASS <path> | <check> | <detail>, WARN <path> | <kind> | <detail> (kind: budget, override, model-id, config, history, link,
// section-order, collision, routing, routing-coverage), DELTA <path> <+N|-N> (<base> -> <now>, cap <cap>), NOTE <text>,
// then PROMPTS OK or PROMPTS WARN (<n> findings). Exit: 0 report, 1 --strict with findings, 2 usage error.
// Settings: checks/prompt-lint.json (caps, overrides, collision threshold, section order), checks/routing-cases.json (routing cases).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = 'usage: node checks/check-prompts.mjs [root] [--base <ref>] [--strict]';
function usage(reason) {
  console.error(`${USAGE}\n${reason}`);
  process.exit(2);
}

let rootArg;
let baseArg;
let strict = false;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--strict') strict = true;
  else if (a === '--base') {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('-')) usage('--base needs a ref');
    baseArg = v;
    i++;
  } else if (a.startsWith('-')) usage(`unknown flag ${a}`);
  else if (rootArg === undefined) rootArg = a;
  else usage(`unexpected argument ${a}`);
}
const ROOT = path.resolve(rootArg || process.env.KAIZEN_ROOT || fileURLToPath(new URL('..', import.meta.url)));
const abs = (rel) => path.join(ROOT, rel);

const out = [];
let warns = 0;
const pass = (file, check, detail) => out.push(`PASS ${file} | ${check} | ${detail}`);
const warn = (file, kind, detail) => {
  warns++;
  out.push(`WARN ${file} | ${kind} | ${detail}`);
};

// A JSON file under the root as { value } or { error }.
function readJson(rel) {
  let raw;
  try { raw = fs.readFileSync(abs(rel), 'utf8'); } catch { return { error: 'missing' }; }
  try { return { value: JSON.parse(raw.replace(/^﻿/, '')) }; } catch (e) { return { error: `invalid JSON: ${e.message}` }; }
}

// ---- globs: `*` matches inside one path segment only ----
const escapeRe = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
const segRe = (seg) => new RegExp(`^${seg.split('*').map(escapeRe).join('[^/]*')}$`);
const matchGlob = (glob, rel) => {
  const g = glob.split('/');
  const p = rel.split('/');
  return g.length === p.length && g.every((s, i) => segRe(s).test(p[i]));
};
// Files that match a glob, found by walking the directory listings segment by segment.
function expandGlob(glob) {
  let dirs = [''];
  const segs = glob.split('/');
  segs.forEach((seg, i) => {
    const re = segRe(seg);
    const next = [];
    for (const d of dirs) {
      let entries;
      try { entries = fs.readdirSync(abs(d), { withFileTypes: true }); } catch { continue; }
      for (const e of entries) if (re.test(e.name) && (i === segs.length - 1 ? e.isFile() : e.isDirectory())) next.push(d ? `${d}/${e.name}` : e.name);
    }
    dirs = next;
  });
  return dirs.sort();
}

// ---- settings ----
const LINT_REL = 'checks/prompt-lint.json';
let settings = null;
{
  const r = readJson(LINT_REL);
  if (r.error) warn(LINT_REL, 'config', r.error);
  else if (!r.value || typeof r.value !== 'object' || Array.isArray(r.value)) warn(LINT_REL, 'config', 'the file must hold a JSON object');
  else settings = r.value;
}
const capsOk = Array.isArray(settings?.caps) && settings.caps.every((c) => typeof c?.glob === 'string' && Number.isInteger(c.cap) && c.cap > 0);
if (settings && !capsOk) warn(LINT_REL, 'config', 'caps must be a list of { glob, cap } with a positive integer cap');
const thresholdOk = typeof settings?.collisionThreshold === 'number' && settings.collisionThreshold >= 0 && settings.collisionThreshold <= 1;
if (settings && !thresholdOk) warn(LINT_REL, 'config', 'collisionThreshold must be a number from 0 to 1');
const orderOk = Array.isArray(settings?.sectionOrder) && settings.sectionOrder.every((h) => typeof h === 'string');
if (settings && !orderOk) warn(LINT_REL, 'config', 'sectionOrder must be a list of headings');
const caps = capsOk ? settings.caps : [];
const overrides = settings?.overrides && typeof settings.overrides === 'object' && !Array.isArray(settings.overrides) ? settings.overrides : {};

// Prompt files: every file that matches a cap glob, the first matching glob decides its cap.
const promptFiles = new Map();
for (const c of caps) for (const rel of expandGlob(c.glob)) if (!promptFiles.has(rel)) promptFiles.set(rel, c.cap);

// The cap of one file after its override: { cap, note } plus an `issue` when the override is not usable.
function resolveCap(rel, globCap) {
  const o = overrides[rel];
  if (o === undefined) return { cap: globCap, note: '' };
  const reason = typeof o?.reason === 'string' ? o.reason.trim().replace(/\s+/g, ' ') : '';
  if (!reason) return { cap: globCap, note: '', issue: 'empty reason' };
  if (!Number.isInteger(o.cap) || o.cap <= 0) return { cap: globCap, note: '', issue: 'invalid cap' };
  return { cap: o.cap, note: `, override: ${reason}` };
}

// ---- budget ----
if (capsOk) {
  for (const rel of Object.keys(overrides)) if (!fs.existsSync(abs(rel))) warn(rel, 'override', 'stale: file missing');
  for (const [rel, globCap] of promptFiles) {
    const { cap, note, issue } = resolveCap(rel, globCap);
    if (issue) warn(rel, 'override', issue);
    const n = fs.readFileSync(abs(rel)).length;
    if (n <= cap) pass(rel, 'budget', `${n}/${cap} B, headroom ${cap - n}${note}`);
    else warn(rel, 'budget', `${n}/${cap} B, over by ${n - cap}${note}`);
  }
}

// ---- delta: bytes now against the base ref, by git blob id ----
// Every git call sets the fsmonitor override itself, so a repo or system config with core.fsmonitor=true never starts a daemon.
const GIT_ENV = { ...process.env, GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'" };
const git = (args, encoding = 'utf8') => spawnSync('git', ['-C', ROOT, ...args], { encoding, env: GIT_ENV, maxBuffer: 1 << 28 });
const blobSha = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const toLf = (buf) => Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');

// The base size in disk bytes: a blob is stored with LF endings, so a CRLF working copy compares with the blob size plus one byte per line.
function baseBytes(old, cur) {
  if (!cur || !cur.includes('\r\n')) return old.size;
  const blob = git(['cat-file', 'blob', old.sha], 'buffer').stdout;
  if (blob.includes(13)) return old.size;
  return old.size + blob.reduce((n, b) => n + (b === 10 ? 1 : 0), 0);
}

{
  const inside = git(['rev-parse', '--is-inside-work-tree']);
  const isGit = inside.status === 0 && inside.stdout.trim() === 'true';
  const rev = isGit ? git(['rev-parse', '--verify', '--quiet', `${baseArg ?? 'HEAD'}^{commit}`]) : null;
  if (baseArg !== undefined && rev?.status !== 0) usage(`unknown ref ${baseArg}`);
  if (!isGit) out.push('NOTE delta skipped: no git');
  else if (rev.status !== 0) out.push('NOTE delta skipped: no commits');
  else if (capsOk) {
    const tree = new Map();
    for (const rec of git(['ls-tree', '-r', '-l', '-z', rev.stdout.trim()]).stdout.split('\0')) {
      const m = /^\d+ blob ([0-9a-f]+) +(\d+)\t(.*)$/s.exec(rec);
      if (m) tree.set(m[3], { sha: m[1], size: Number(m[2]) });
    }
    const rels = new Set(promptFiles.keys());
    for (const rel of tree.keys()) if (caps.some((c) => matchGlob(c.glob, rel))) rels.add(rel);
    for (const rel of [...rels].sort()) {
      const cur = promptFiles.has(rel) ? fs.readFileSync(abs(rel)) : null;
      const old = tree.get(rel);
      if (cur && old && (blobSha(cur) === old.sha || blobSha(toLf(cur)) === old.sha)) continue;
      const before = old ? baseBytes(old, cur) : 0;
      const now = cur ? cur.length : 0;
      const globCap = promptFiles.get(rel) ?? caps.find((c) => matchGlob(c.glob, rel)).cap;
      const d = now - before;
      out.push(`DELTA ${rel} ${d < 0 ? '-' : '+'}${Math.abs(d)} (${before} -> ${now}, cap ${resolveCap(rel, globCap).cap})`);
    }
  }
}

// ---- scanned markdown: every .md under the root except history folders and the root changelog ----
const SKIP_DIRS = new Set(['.git', 'node_modules', 'changelog', 'evidence', 'lessons']);
const mdFiles = [];
(function walk(rel) {
  let entries;
  try { entries = fs.readdirSync(abs(rel), { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(r); }
    else if (e.isFile() && e.name.endsWith('.md') && r !== 'CHANGELOG.md') mdFiles.push(r);
  }
})('');
mdFiles.sort();
const texts = new Map();
const textOf = (rel) => {
  if (!texts.has(rel)) texts.set(rel, fs.readFileSync(abs(rel), 'utf8'));
  return texts.get(rel);
};
const linesOf = (rel) => textOf(rel).split(/\r?\n/);

// Frontmatter keys at column 0. A value is plain, "double" or 'single' quoted, or a > or | block of indented lines joined with spaces.
function frontmatter(text) {
  const lines = text.split(/\r?\n/);
  const fm = {};
  if (lines[0]?.trim() !== '---') return fm;
  for (let i = 1; i < lines.length && lines[i].trim() !== '---'; i++) {
    const m = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let v = m[2].trim();
    if (/^[>|](?:[1-9][+-]?|[+-][1-9]?)?$/.test(v)) {
      const parts = [];
      while (i + 1 < lines.length && lines[i + 1].trim() !== '---' && (lines[i + 1] === '' || /^\s/.test(lines[i + 1]))) parts.push(lines[++i].trim());
      v = parts.filter(Boolean).join(' ');
    } else if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(["\\])/g, '$1');
    else if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1).replace(/''/g, "'");
    fm[m[1]] = v;
  }
  return fm;
}

// ---- model ids: the current ids are the price keys of the metrics config ----
const METRICS_REL = 'tools/metrics/config.json';
{
  const r = readJson(METRICS_REL);
  const prices = r.value?.prices;
  let current = null;
  if (r.error) warn(METRICS_REL, 'config', r.error);
  else if (!prices || typeof prices !== 'object' || Array.isArray(prices) || !Object.keys(prices).length) warn(METRICS_REL, 'config', 'prices must be an object with at least one model id');
  else current = Object.keys(prices);
  if (current) {
    // Prose versions per family: claude-opus-5-5 makes "Opus 5.5" and "Opus 5" current.
    const versions = new Map();
    for (const id of current) {
      const m = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(id);
      if (!m) continue;
      if (!versions.has(m[1])) versions.set(m[1], new Set());
      versions.get(m[1]).add(m[2]);
      if (m[3] !== undefined) versions.get(m[1]).add(`${m[2]}.${m[3]}`);
    }
    const FAMILY_FIRST = /\bclaude-(?:opus|sonnet|haiku|fable)-\d[\w.-]*/g;
    const VERSION_FIRST = /\bclaude-\d+(?:[.-]\d+)?-(?:opus|sonnet|haiku|fable)\b/g;
    const INSTANT = /\bclaude-instant\b/g;
    const PROSE = /\b(Opus|Sonnet|Haiku|Fable)\s+(\d+(?:\.\d+)?)\b/gi;
    for (const rel of mdFiles) {
      const seen = new Set();
      const flag = (n, token) => {
        if (seen.has(token)) return;
        seen.add(token);
        warn(rel, 'model-id', `L${n}: ${token}`);
      };
      linesOf(rel).forEach((line, i) => {
        for (const m of line.matchAll(FAMILY_FIRST)) if (!current.includes(m[0].replace(/[.-]+$/, ''))) flag(i + 1, m[0].replace(/[.-]+$/, ''));
        for (const m of line.matchAll(VERSION_FIRST)) flag(i + 1, m[0]);
        for (const m of line.matchAll(INSTANT)) flag(i + 1, m[0]);
        for (const m of line.matchAll(PROSE)) if (!versions.get(m[1].toLowerCase())?.has(m[2])) flag(i + 1, m[0]);
      });
    }
    const allowed = new Set(['opus', 'sonnet', 'haiku', 'fable', 'inherit', ...current]);
    for (const rel of mdFiles.filter((p) => /^agents\/[^/]+\.md$/.test(p))) {
      const model = frontmatter(textOf(rel)).model;
      if (model !== undefined && !allowed.has(model)) warn(rel, 'model-id', `model: ${model}`);
    }
  }
}

// ---- history phrases: skills and agents describe what is, not what was ----
{
  const HISTORY = /\b(?:previously|formerly|used to|no longer|was renamed|renamed from|deprecated|in the past|now uses)\b/gi;
  for (const rel of mdFiles.filter((p) => /^skills\/[^/]+\/SKILL\.md$/.test(p) || /^agents\/[^/]+\.md$/.test(p))) {
    linesOf(rel).forEach((line, i) => { for (const m of line.matchAll(HISTORY)) warn(rel, 'history', `L${i + 1}: ${m[0]}`); });
  }
}

// ---- dead links: repo paths and relative markdown links in the scanned markdown ----
{
  const ROOTED = /(?<![\w.\/~-]|\]\()((?:method|templates|catalog|evidence|lessons|skills|agents|hooks|tools|checks)\/[\w.*\/<>{}$-]*)/g;
  const MD_LINK = /\]\(([^)\s]+)\)/g;
  const PLACEHOLDER = /[<{*$]|\.\.\.|NNN/;
  // Paths named verbatim in .gitignore (exact path, no globs) never exist in a clean copy, so they are not dead links; a later !path line re-includes one.
  const ignored = new Set();
  try {
    for (const l of fs.readFileSync(abs('.gitignore'), 'utf8').split(/\r?\n/)) {
      const p = l.trim().replace(/^(!?)\//, '$1');
      if (!p || p.startsWith('#')) continue;
      if (p.startsWith('!')) ignored.delete(p.slice(1));
      else ignored.add(p);
    }
  } catch { /* no .gitignore */ }
  for (const rel of mdFiles) {
    const text = textOf(rel);
    const seen = new Set();
    const check = (target, resolved) => {
      if (seen.has(resolved)) return;
      seen.add(resolved);
      if (!fs.existsSync(resolved) && !ignored.has(path.relative(ROOT, resolved).split(path.sep).join('/'))) warn(rel, 'link', target);
    };
    for (const m of text.matchAll(ROOTED)) {
      if (PLACEHOLDER.test(m[1])) continue; // tested before the trailing dots are stripped, so "hooks/..." stays a placeholder
      const target = m[1].replace(/[.,;:)]+$/, '');
      check(target, abs(target));
    }
    for (const m of text.matchAll(MD_LINK)) {
      if (/^(?:https?:|mailto:|#)/.test(m[1]) || PLACEHOLDER.test(m[1])) continue;
      const target = m[1].replace(/#.*$/, '');
      if (target) check(target, path.resolve(path.dirname(abs(rel)), target));
    }
  }
}

// ---- skills: the folders under skills/ that hold a SKILL.md (mods without one are skipped everywhere) ----
// Stop words copied from tools/skill-scan/skill-scan.mjs, which cannot be imported (it loads hooks/lib at start).
const STOP = new Set('skill skills plugin plugins when this that with from user users uses using name description code data file files tool tools agent agents claude anthropic into your have will also than then they them their what which make need only other such each more most some trigger triggers'.split(' '));
const words = (text) => new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)));
const skills = [];
try {
  for (const e of fs.readdirSync(abs('skills'), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = `skills/${e.name}/SKILL.md`;
    if (!e.isDirectory() || !fs.existsSync(abs(rel))) continue;
    const fm = frontmatter(textOf(rel));
    const description = fm.description ?? '';
    skills.push({ name: e.name, rel, descWords: words(description), routeWords: words(`${fm.name || e.name} ${description}`.replace(/-/g, ' ')) });
  }
} catch { /* no skills folder */ }

// ---- collisions: descriptions that share too many content words ----
if (thresholdOk) {
  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const [a, b] = [skills[i].descWords, skills[j].descWords];
      const shared = [...a].filter((w) => b.has(w)).length;
      const union = a.size + b.size - shared;
      if (union && shared / union >= settings.collisionThreshold) warn(`skills/${skills[i].name} + skills/${skills[j].name}`, 'collision', `jaccard ${(shared / union).toFixed(2)}`);
    }
  }
}

// ---- routing: should / should-not trigger prompts against a lexical router ----
{
  const ROUTING_REL = 'checks/routing-cases.json';
  const r = readJson(ROUTING_REL);
  if (r.error === 'missing' && !skills.length) { /* nothing to route */ }
  else if (r.error) warn(ROUTING_REL, 'config', r.error);
  else if (!Array.isArray(r.value)) warn(ROUTING_REL, 'config', 'the file must hold a list of { prompt, skill, expect }');
  else {
    const route = (prompt) => {
      const pw = words(prompt);
      const scores = skills.map((s) => ({ name: s.name, score: [...pw].filter((w) => s.routeWords.has(w)).length }));
      const max = Math.max(0, ...scores.map((s) => s.score));
      const top = scores.filter((s) => s.score === max);
      return { skill: max === 0 || top.length > 1 ? null : top[0].name, label: max === 0 ? 'none' : top.length > 1 ? 'tie' : top[0].name };
    };
    const covered = new Map(skills.map((s) => [s.name, new Set()]));
    r.value.forEach((c, i) => {
      if (!c || typeof c.prompt !== 'string' || !c.prompt.trim() || typeof c.skill !== 'string' || !['trigger', 'no-trigger'].includes(c.expect)) return warn(ROUTING_REL, 'routing', `case ${i + 1} is invalid`);
      const label = `"${c.prompt.slice(0, 60)}"`;
      if (!covered.has(c.skill)) return warn(ROUTING_REL, 'routing', `${label} names a skill without SKILL.md: ${c.skill}`);
      covered.get(c.skill).add(c.expect);
      const top = route(c.prompt);
      if (c.expect === 'trigger' && top.skill !== c.skill) warn(ROUTING_REL, 'routing', `${label} expected ${c.skill}, got ${top.label}`);
      if (c.expect === 'no-trigger' && top.skill === c.skill) warn(ROUTING_REL, 'routing', `${label} expected not ${c.skill}, got ${top.label}`);
    });
    for (const [name, kinds] of covered) {
      const missing = ['trigger', 'no-trigger'].filter((k) => !kinds.has(k));
      if (missing.length) warn(`skills/${name}`, 'routing-coverage', `missing ${missing.join(', ')}`);
    }
  }
}

// ---- section order: the canonical headings of a skill keep their relative order, other headings are ignored ----
if (orderOk && settings) {
  for (const sk of skills) {
    let fence = null; // the opening run; only a run of the same character at least as long closes it
    const found = [];
    for (const line of linesOf(sk.rel)) {
      const run = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (run && !fence) fence = run;
      else if (run && run[0] === fence[0] && run.length >= fence.length) fence = null;
      const m = !fence && /^## (.+?)\s*$/.exec(line);
      if (m && settings.sectionOrder.includes(m[1])) found.push(m[1]);
    }
    const index = found.map((h) => settings.sectionOrder.indexOf(h));
    if (index.some((n, i) => i > 0 && n < index[i - 1])) warn(sk.rel, 'section-order', found.join(' > '));
  }
}

// ---- report ----
out.push(warns ? `PROMPTS WARN (${warns} findings)` : 'PROMPTS OK');
console.log(out.join('\n'));
process.exit(strict && warns ? 1 : 0);
