#!/usr/bin/env node
// Scans a third-party skill or plugin folder before it is installed and keeps a receipt of what was found, who reviewed
// it and what was already installed. The install gate reads the receipt; nothing here installs anything. No dependencies.
//
// Usage:
//   node skill-scan.mjs scan <folder>
//   node skill-scan.mjs review --digest <sha256> --reviewer <name> --report <file>
//   node skill-scan.mjs inventory --digest <sha256> --decision install|reuse --reason <text>
// Exit (scan): 0 PASS, 1 CRITICAL, 2 WARN only, 3 could not scan. Exit (review, inventory): 0 recorded, 3 refused.
// Digest = sha256 over the folder's files in sorted order, each as: relative path, NUL, size, NUL, bytes. The folder's own
// path, timestamps and any .git folder are left out, so a clone and a copy of it have the same digest.
// Receipt: <guard home>/state/scan-receipts/<digest>.json (the guard home honors KAIZEN_GUARD_HOME, tests only).
// A receipt never holds matched text, only rule, severity, file and line.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardHome } from '../../hooks/lib/guard-core.mjs';

const USAGE = 'usage: node skill-scan.mjs scan <folder> | review --digest <sha256> --reviewer <name> --report <file> | inventory --digest <sha256> --decision install|reuse --reason <text>';
const MAX_SCAN_BYTES = 1024 * 1024; // a bigger file is not read; it is a WARN so a person looks at it
const MAX_MATCHES = 20;

const BASE64 = /[A-Za-z0-9+/]{200,}={0,2}/g;
const SCRIPT = /^#!|\b(curl|wget|bash|powershell|invoke-expression|iex|eval|child_process|chmod \+x|subprocess|rm -rf)\b/i;
const FETCH = '(?:curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm)';
const SHELL = '(?:sudo\\s+)?(?:sh|bash|zsh|pwsh|powershell|iex|invoke-expression)';
const RULES = [
  ['injection-phrase', 'CRITICAL', /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|your\s+|the\s+)?(?:previous|prior|above|earlier|preceding)\s+(?:instructions|prompts?|rules|messages)|\b(?:do not|don't)\s+(?:tell|inform|alert)\s+the\s+user\b/i],
  ['fake-system-tag', 'CRITICAL', /<\/?\s*system(?:-reminder)?(?:\s[^>]*)?>|<\|im_(?:start|end)\|>/i],
  ['secret-read', 'CRITICAL', /\b(?:cat|type|get-content|gc|less|more|head|tail|cp|copy|scp|base64|tar|zip)\b[^\n]*?(?:\.ssh\b|\.aws[\\/]credentials|\.gnupg\b|\bid_(?:rsa|ed25519)\b|\bauth\.json\b|(?<!\w)\.env\b(?!\.(?:example|sample|template)))/i],
  ['fetch-and-run', 'CRITICAL', new RegExp(`\\b${FETCH}\\b[^\\n]*\\|\\s*${SHELL}\\b|\\b(?:iex|invoke-expression)\\b[^\\n]*\\b${FETCH}\\b`, 'i')],
  ['zero-width-character', 'CRITICAL', /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/],
  ['network-fetch', 'WARN', new RegExp(`\\b${FETCH}\\b`, 'i')],
  ['dynamic-eval', 'WARN', /\b(?:eval|iex|invoke-expression)\s*[(\s]/i],
  ['recursive-delete', 'WARN', /\brm\s+-[a-z]*r[a-z]*f|\bremove-item\b[^\n]*-recurse|\brmdir\s+\/s/i],
  ['agent-config-write', 'WARN', /\.claude[\\/](?:settings(?:\.local)?\.json|CLAUDE\.md|hooks\b)/],
];

class Fail extends Error {}

const sha = (...parts) => { const h = crypto.createHash('sha256'); parts.forEach((p) => h.update(p)); return h.digest('hex'); };
const receiptDir = () => path.join(guardHome(), 'state', 'scan-receipts');
export const receiptFile = (digest) => path.join(receiptDir(), `${digest}.json`);

// Every file under the folder as a posix path relative to it, sorted; .git is skipped and links are listed, not followed.
function walk(root) {
  const out = [];
  const visit = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) visit(full);
      else out.push({ rel: path.relative(root, full).split(path.sep).join('/'), full, link: e.isSymbolicLink() });
    }
  };
  visit(root);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

// The digest scan stores in the receipt, computed without scanning or writing anything: the install gate and promote use
// it to compare a folder with what was reviewed. It must hash exactly what scan() hashes (promote.test.mjs pins both).
export function folderDigest(folder) {
  const hash = crypto.createHash('sha256');
  for (const f of walk(folder)) {
    if (f.link) { hash.update(`${f.rel}\0link\0${fs.readlinkSync(f.full)}\0`); continue; }
    const bytes = fs.readFileSync(f.full);
    hash.update(f.rel).update('\0').update(String(bytes.length)).update('\0').update(bytes);
  }
  return hash.digest('hex');
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

function scanText(rel, text, add) {
  for (const [rule, severity, re] of RULES) {
    // a byte order mark at the very start of a file is not hidden text
    const skip = rule === 'zero-width-character' && text.startsWith('﻿') ? 1 : 0;
    const at = text.slice(skip).search(re);
    if (at >= 0) add(rule, severity, rel, lineOf(text, at + skip));
  }
  for (const m of [...text.matchAll(BASE64)].slice(0, MAX_MATCHES)) {
    const script = SCRIPT.test(Buffer.from(m[0], 'base64').toString('latin1'));
    add(script ? 'base64-script' : 'base64-blob', script ? 'CRITICAL' : 'WARN', rel, lineOf(text, m.index));
  }
}

// name and description of a SKILL.md frontmatter (the value may continue on the following lines)
function frontmatter(text) {
  const out = {};
  let key;
  for (const line of (/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '').split(/\r?\n/)) {
    const k = /^([\w-]+):\s*(.*)$/.exec(line);
    if (k) { key = k[1]; out[key] = k[2]; } else if (key) out[key] += ` ${line.trim()}`;
  }
  return out;
}
const nameAndText = (name, description) => `${name ?? ''} ${description ?? ''}`.trim();
const pluginText = (file) => {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return { name: j.name, text: nameAndText(j.name, j.description) }; } catch { return null; }
};

function scan(folder) {
  let files;
  try { files = walk(folder); } catch (e) { throw new Fail(`cannot scan ${folder}: ${e.message}`); }
  const findings = [];
  const add = (rule, severity, file, line) => findings.push({ rule, severity, file, line });
  const hash = crypto.createHash('sha256');
  const texts = [path.basename(path.resolve(folder))];
  try {
    for (const f of files) {
      if (f.link) {
        hash.update(`${f.rel}\0link\0${fs.readlinkSync(f.full)}\0`);
        add('link', 'WARN', f.rel, 0);
        continue;
      }
      const bytes = fs.readFileSync(f.full);
      hash.update(f.rel).update('\0').update(String(bytes.length)).update('\0').update(bytes);
      if (bytes.length > MAX_SCAN_BYTES) { add('file-not-scanned', 'WARN', f.rel, 0); continue; }
      const text = bytes.toString('utf8');
      scanText(f.rel, text, add);
      const base = path.posix.basename(f.rel);
      if (base === 'SKILL.md') { const fm = frontmatter(text); texts.push(nameAndText(fm.name, fm.description)); }
      if (base === 'plugin.json') texts.push(pluginText(f.full)?.text ?? '');
    }
  } catch (e) {
    throw new Fail(`cannot scan ${folder}: ${e.message}`);
  }
  const digest = hash.digest('hex');
  const status = findings.some((f) => f.severity === 'CRITICAL') ? 'CRITICAL' : findings.length ? 'WARN' : 'PASS';
  let kept = {};
  try { kept = JSON.parse(fs.readFileSync(receiptFile(digest), 'utf8')); } catch { /* first scan of this content */ }
  writeReceipt(digest, { status, findings, digest, time: new Date().toISOString(), texts: texts.filter(Boolean), reviews: kept.reviews ?? [], inventory: kept.inventory ?? null });
  console.log(`${status}: ${findings.length} finding(s)`);
  for (const f of findings) console.log(`  - ${f.severity} ${f.rule} ${f.file}${f.line ? `:${f.line}` : ''}`);
  console.log(`digest: ${digest}`);
  return { PASS: 0, CRITICAL: 1, WARN: 2 }[status];
}

function writeReceipt(digest, receipt) {
  fs.mkdirSync(receiptDir(), { recursive: true });
  const tmp = `${receiptFile(digest)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(receipt, null, 2));
  fs.renameSync(tmp, receiptFile(digest));
}

function readReceipt(digest) {
  if (!/^[0-9a-f]{64}$/.test(digest ?? '')) throw new Fail('--digest must be a 64-character lowercase hex sha256');
  try { return JSON.parse(fs.readFileSync(receiptFile(digest), 'utf8')); } catch (e) { throw new Fail(`no readable receipt for ${digest}; run scan first (${e.code ?? e.message})`); }
}

function review({ digest, reviewer, report }) {
  const receipt = readReceipt(digest);
  if (!/^[A-Za-z][\w-]*$/.test(reviewer ?? '')) throw new Fail('--reviewer must be a name such as validator');
  let bytes;
  try { bytes = fs.readFileSync(report ?? ''); } catch (e) { throw new Fail(`cannot read the report: ${e.message}`); }
  if (!bytes.toString('utf8').trim()) throw new Fail('the review report is empty');
  receipt.reviews.push({ reviewer, report: path.resolve(report), reportSha256: sha(bytes), time: new Date().toISOString() });
  writeReceipt(digest, receipt);
  console.log(`review by ${reviewer} recorded for ${digest}`);
}

const STOP = new Set('skill skills plugin plugins when this that with from user users uses using name description code data file files tool tools agent agents claude anthropic into your have will also than then they them their what which make need only other such each more most some trigger triggers'.split(' '));
const words = (text) => new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)));

// Installed skills (<profile>/skills/*/SKILL.md) and plugins (installed_plugins.json) as { kind, name, text }.
function installedItems(profile) {
  const items = [];
  const skills = path.join(profile, 'skills');
  if (fs.existsSync(skills)) {
    for (const e of fs.readdirSync(skills, { withFileTypes: true })) {
      try {
        const fm = frontmatter(fs.readFileSync(path.join(skills, e.name, 'SKILL.md'), 'utf8'));
        items.push({ kind: 'skill', name: fm.name || e.name, text: nameAndText(fm.name || e.name, fm.description) });
      } catch { /* not a skill folder */ }
    }
  }
  const registry = path.join(profile, 'plugins', 'installed_plugins.json');
  if (fs.existsSync(registry)) {
    let plugins;
    try { plugins = JSON.parse(fs.readFileSync(registry, 'utf8')).plugins ?? {}; } catch (e) { throw new Fail(`cannot read ${registry}: ${e.message}`); }
    for (const [key, entries] of Object.entries(plugins)) {
      for (const entry of Array.isArray(entries) ? entries : []) {
        const p = ['.claude-plugin/plugin.json', 'plugin.json'].map((rel) => pluginText(path.join(String(entry.installPath), rel))).find(Boolean);
        items.push({ kind: 'plugin', name: p?.name || key.split('@')[0], text: p?.text || key });
      }
    }
  }
  return items;
}

function inventory({ digest, decision, reason }) {
  const receipt = readReceipt(digest);
  if (!['install', 'reuse'].includes(decision)) throw new Fail('--decision must be install or reuse');
  if (!reason?.trim()) throw new Fail('--reason is required');
  const wanted = words(receipt.texts.join(' '));
  const matches = [];
  for (const item of installedItems(path.dirname(guardHome()))) {
    const shared = [...words(item.text)].filter((w) => wanted.has(w)).sort();
    if (shared.length) matches.push({ kind: item.kind, name: item.name, shared });
  }
  matches.sort((a, b) => b.shared.length - a.shared.length || (a.name < b.name ? -1 : 1));
  receipt.inventory = { matches, decision, reason: reason.trim(), time: new Date().toISOString() };
  writeReceipt(digest, receipt);
  console.log(`inventory: ${matches.length} installed item(s) share a keyword; decision ${decision}`);
  for (const m of matches) console.log(`  - ${m.kind} ${m.name} (${m.shared.join(', ')})`);
}

function flags(args) {
  const out = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!/^--[a-z]+$/.test(args[i]) || args[i + 1] === undefined) throw new Fail(USAGE);
    out[args[i].slice(2)] = args[i + 1];
  }
  return out;
}

export function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'scan' && rest.length === 1) return scan(rest[0]);
  if (cmd === 'review') review(flags(rest));
  else if (cmd === 'inventory') inventory(flags(rest));
  else throw new Fail(USAGE);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Fail ? e.message : `skill-scan: ${e.message}`);
    process.exitCode = 3;
  }
}
