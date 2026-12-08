#!/usr/bin/env node
// Read-only check of a Kaizen install. Prints one line per item: `OK|BROKEN|UNKNOWN|MISSING <item>: <detail>`.
// Items (core, skills, agents, hooks, tools) are OK or BROKEN. Adapters (Engram, Codex, rtk, skill-router, MCP servers,
// ponytail) are OK or MISSING with the fallback that applies, never BROKEN. UNKNOWN: the item could not be read or parsed.
//
// Usage: node checks/doctor.mjs [--home <dir>] [--kaizen <dir>]   (default: the home folder and the repo root)
// Exit:  1 any item BROKEN, else 3 any item UNKNOWN, else 0. 2 for a usage error. Nothing is ever written.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBin } from '../tools/codex-audit/codex-audit.mjs';

const START = '<!-- kaizen-core:start -->';
const END = '<!-- kaizen-core:end -->';
const TOOLS = ['memcheck', 'watchdog', 'codex-audit', 'memory-fallback'];
const MAX_LISTED = 8;

function parseArgs(argv) {
  const o = { home: os.homedir(), kaizen: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    if ((name !== '--home' && name !== '--kaizen') || argv[i + 1] === undefined) return null;
    o[name.slice(2)] = path.resolve(argv[i + 1]);
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));
if (!args) {
  console.error('usage: node checks/doctor.mjs [--home <dir>] [--kaizen <dir>]');
  process.exit(2);
}
const { home, kaizen } = args;
const claude = path.join(home, '.claude');

const results = [];
// fn returns [status, detail]; any error it throws (a file that cannot be read) makes the item UNKNOWN.
function check(item, fn) {
  let r;
  try { r = fn(); } catch (e) { r = ['UNKNOWN', `cannot check: ${e.message}`]; }
  results.push({ status: r[0], item, detail: String(r[1]).replace(/\s+/g, ' ') });
}

// Text of a file, or null when it does not exist. Any other error (a folder, no permission) throws.
function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
// {} when the file is missing, {error} when it cannot be read or parsed, else {data}.
function loadJson(file) {
  let text;
  try { text = readText(file); } catch (e) { return { error: e.message }; }
  if (text === null) return {};
  try { return { data: JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text) }; } catch (e) { return { error: `invalid JSON in ${file}: ${e.message}` }; }
}

const listed = (names) => names.slice(0, MAX_LISTED).join('; ') + (names.length > MAX_LISTED ? `; and ${names.length - MAX_LISTED} more` : '');
const lines = (text) => text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
const sameFile = (a, b) => fs.readFileSync(a).equals(fs.readFileSync(b));
const samePath = (a, b) => {
  const n = (p) => path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};
const files = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? files(dir, `${rel}${e.name}/`) : [`${rel}${e.name}`])).sort();
const names = (dir, kind) => fs.readdirSync(dir, { withFileTypes: true }).filter((e) => (kind === 'dir' ? e.isDirectory() : e.isFile() && e.name.endsWith('.md'))).map((e) => e.name).sort();

check('core', () => {
  const core = readText(path.join(kaizen, 'CORE.md'));
  if (core === null) return ['UNKNOWN', `CORE.md not found in ${kaizen}`];
  const text = readText(path.join(claude, 'CLAUDE.md'));
  if (text === null) return ['BROKEN', 'CLAUDE.md is missing; run the Core install step'];
  const all = text.split(/\r?\n/);
  const at = (m) => all.flatMap((l, i) => (l === m ? [i] : []));
  const [s, e] = [at(START), at(END)];
  if (s.length !== 1 || e.length !== 1 || e[0] < s[0]) return ['BROKEN', 'core markers must be one start line followed by one end line'];
  const got = all.slice(s[0] + 1, e[0]);
  const want = lines(core);
  const rootAt = (l) => l.findIndex((x) => x.startsWith('KAIZEN_ROOT='));
  const mask = (l) => l.map((x, i) => (i === rootAt(l) ? 'KAIZEN_ROOT=' : x));
  const [g, w] = [mask(got), mask(want)];
  const diff = g.findIndex((x, i) => x !== w[i]);
  if (g.length !== w.length || diff >= 0) return ['BROKEN', `core block is stale (first difference at block line ${(diff >= 0 ? diff : Math.min(g.length, w.length)) + 1}); run the Core install step`];
  const root = got[rootAt(got)].slice('KAIZEN_ROOT='.length);
  if (!samePath(root, kaizen)) return ['BROKEN', `KAIZEN_ROOT is ${root}, expected ${kaizen}`];
  return ['OK', 'core block is current'];
});

check('skills', () => {
  const src = path.join(kaizen, 'skills');
  const bad = [];
  const all = names(src, 'dir');
  for (const n of all) {
    const dest = path.join(claude, 'skills', n);
    if (!fs.existsSync(dest)) { bad.push(`${n} (missing)`); continue; }
    const [a, b] = [files(path.join(src, n)), files(dest)];
    for (const f of a) {
      if (!b.includes(f)) bad.push(`${n}/${f} (missing)`);
      else if (!sameFile(path.join(src, n, f), path.join(dest, f))) bad.push(`${n}/${f} (differs)`);
    }
    for (const f of b.filter((x) => !a.includes(x))) bad.push(`${n}/${f} (extra)`);
  }
  return bad.length ? ['BROKEN', `differs from Kaizen: ${listed(bad)}; run the Skills install step`] : ['OK', `${all.length} skills match Kaizen`];
});

check('agents', () => {
  const src = path.join(kaizen, 'agents');
  const all = names(src, 'file');
  const bad = all.flatMap((n) => {
    const dest = path.join(claude, 'agents', n);
    if (!fs.existsSync(dest)) return [`${n} (missing)`];
    return sameFile(path.join(src, n), dest) ? [] : [`${n} (differs)`];
  });
  return bad.length ? ['BROKEN', `differs from Kaizen: ${listed(bad)}; run the Agents install step`] : ['OK', `${all.length} agents installed`];
});

// Settings are read once; hooks and ponytail both use them.
const settings = loadJson(path.join(claude, 'settings.json'));
const scriptsOf = (command) => [...String(command).matchAll(/([^\\/"'\s]+\.mjs)/g)].map((m) => m[1]);

check('hooks', () => {
  if (settings.error) return ['UNKNOWN', `cannot read settings.json: ${settings.error}`];
  if (!settings.data) return ['BROKEN', 'settings.json is missing; run the Hooks install step'];
  const snippet = loadJson(path.join(kaizen, 'hooks', 'settings.snippet.json'));
  if (!snippet.data) return ['UNKNOWN', `cannot read hooks/settings.snippet.json: ${snippet.error ?? 'missing'}`];
  const missing = [];
  let total = 0;
  for (const [event, groups] of Object.entries(snippet.data.hooks ?? {})) {
    const have = (settings.data.hooks?.[event] ?? []).flatMap((g) => (g.hooks ?? []).flatMap((h) => scriptsOf(h.command)));
    for (const script of groups.flatMap((g) => g.hooks.flatMap((h) => scriptsOf(h.command).slice(-1)))) {
      total++;
      if (!have.includes(script)) missing.push(`${event}: ${script}`);
    }
  }
  return missing.length ? ['BROKEN', `hooks not in settings.json: ${listed(missing)}; run the Hooks install step`] : ['OK', `${total} Kaizen hooks are in settings.json`];
});

check('tools', () => {
  const missing = TOOLS.filter((n) => !fs.existsSync(path.join(kaizen, 'tools', n, `${n}.mjs`))).map((n) => `tools/${n}`);
  return missing.length ? ['BROKEN', `missing from the Kaizen clone: ${missing.join(', ')}`] : ['OK', `${TOOLS.length} tools present`];
});

// ---- adapters: OK when present, MISSING with the fallback when absent ----
function adapter(item, present, fallback, detail = 'present') {
  check(item, () => (present() ? ['OK', detail] : ['MISSING', fallback]));
}

const claudeJson = loadJson(path.join(home, '.claude.json'));
for (const [item, fallback] of [
  ['engram', 'fallback: tools/memory-fallback (file-based memory, same project and topic keys)'],
  ['context7', 'optional; library docs come from the web research agent'],
  ['chrome-qa', 'optional; browser QA is skipped'],
]) {
  check(item, () => {
    if (claudeJson.error) return ['UNKNOWN', `cannot read .claude.json: ${claudeJson.error}`];
    return Object.hasOwn(claudeJson.data?.mcpServers ?? {}, item) ? ['OK', 'MCP server configured'] : ['MISSING', fallback];
  });
}
adapter('codex', () => resolveBin('codex'), 'fallback: the validator agent runs the second audit');
adapter('rtk', () => resolveBin('rtk'), 'fallback: none needed, command output is just not condensed');
adapter('skill-router', () => fs.existsSync(path.join(claude, 'skill-router', 'router.mjs')), 'fallback: the catalog plus the skill descriptions');
check('ponytail', () => {
  if (settings.error) return ['UNKNOWN', `cannot read settings.json: ${settings.error}`];
  return settings.data?.enabledPlugins?.['ponytail@ponytail'] === true ? ['OK', 'plugin enabled'] : ['MISSING', "fallback: the core's smallest-change rule"];
});

for (const r of results) console.log(`${r.status} ${r.item}: ${r.detail}`);
process.exitCode = results.some((r) => r.status === 'BROKEN') ? 1 : results.some((r) => r.status === 'UNKNOWN') ? 3 : 0;
