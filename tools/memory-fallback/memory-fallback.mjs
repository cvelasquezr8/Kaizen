#!/usr/bin/env node
// File-based memory for when the Engram MCP server is missing or fails. One markdown file per memory, with the same
// project and topic keys Engram uses. No dependencies; Node 20+.
//
// Usage: node memory-fallback.mjs save   --project <p> --title <t> --type <type> [--topic-key <k>] (--content-file <path> | --content <text>)
//        node memory-fallback.mjs search --project <p> <query>
//        node memory-fallback.mjs get    --project <p> (--topic-key <k> | --id <file id>)
// Env:   KAIZEN_MEMORY_DIR  root folder (default: <home>/.kaizen/memory)
// Exit:  0 ok, 1 not found or a read/write error, 2 usage error, invalid name or secret-shaped content (nothing written).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const KEY = /^[a-z0-9._-]+(\/[a-z0-9._-]+)*$/;
const ID = /^[a-z0-9][a-z0-9._-]*$/;
const TYPE = /^[A-Za-z0-9_-]+$/;

// The literals are split with character classes so this file itself never holds a secret-shaped string.
const SECRETS = [
  ['private key block', /-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}/],
  ['secret-key token', /\bs[k]-[A-Za-z0-9_-]{16,}/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['credential assignment (password or api key)', /\b(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token)\s*=\s*["']?[^\s"']{4,}/i],
  ['AWS key id', /\b(?:AKI[A]|ASI[A])[0-9A-Z]{16}/],
];

class Usage extends Error {}

const nl = (s) => s.replace(/\r\n/g, '\n');

function parseArgs(argv) {
  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      if (i + 1 >= argv.length) throw new Usage(`${argv[i]} needs a value`);
      opts[argv[i].slice(2)] = argv[++i];
    } else rest.push(argv[i]);
  }
  return { opts, rest };
}

function need(opts, name) {
  if (opts[name] === undefined) throw new Usage(`missing --${name}`);
  return opts[name];
}

function projectDir(opts) {
  const p = need(opts, 'project');
  if (!PROJECT.test(p) || p.includes('..')) throw new Usage(`invalid project ${JSON.stringify(p)}: use letters, digits, ".", "_" and "-", starting with a letter or digit`);
  const root = process.env.KAIZEN_MEMORY_DIR || path.join(os.homedir(), '.kaizen', 'memory');
  return path.join(root, p);
}

function checkKey(k) {
  if (!KEY.test(k) || k.includes('..') || k.includes('--')) throw new Usage(`invalid topic key ${JSON.stringify(k)}: use [a-z0-9._-] segments joined by "/", no ".." and no "--"`);
  return k;
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'memory';

function parse(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(nl(text));
  const meta = {};
  for (const line of (m ? m[1] : '').split('\n')) {
    const kv = /^([a-z_]+):\s?(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2];
  }
  return { meta, body: m ? nl(text).slice(m[0].length) : nl(text) };
}

function save(opts) {
  const dir = projectDir(opts);
  const title = need(opts, 'title');
  const type = need(opts, 'type');
  if (/[\r\n]/.test(title) || title.trim() === '') throw new Usage('--title must be one non-empty line');
  if (!TYPE.test(type)) throw new Usage(`invalid type ${JSON.stringify(type)}`);
  const key = opts['topic-key'] === undefined ? undefined : checkKey(opts['topic-key']);
  if ((opts.content === undefined) === (opts['content-file'] === undefined)) throw new Usage('give exactly one of --content or --content-file');
  let content;
  try { content = opts.content ?? fs.readFileSync(opts['content-file'], 'utf8'); } catch (e) { throw new Error(`cannot read ${opts['content-file']}: ${e.message}`); }
  content = nl(content).replace(/\n+$/, '');

  const hit = SECRETS.find(([, re]) => re.test(`${title}\n${content}`));
  if (hit) throw new Usage(`refused: the memory looks like it holds a secret (${hit[0]}); nothing saved`);

  const id = key ? key.replaceAll('/', '--') : `${slug(title)}-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
  let file = path.join(dir, `${id}.md`);
  let n = 1;
  while (!key && fs.existsSync(file)) file = path.join(dir, `${id}-${++n}.md`);
  const existed = fs.existsSync(file);
  const head = ['---', `title: ${title}`, `type: ${type}`, ...(key ? [`topic_key: ${key}`] : []), `date: ${new Date().toISOString()}`, '---', '', content.replaceAll('\n', '\r\n'), ''];
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, head.join('\r\n'));
  console.log(`${existed ? 'updated' : 'created'} ${path.basename(file)}`);
}

function search(opts, rest) {
  const dir = projectDir(opts);
  if (rest.length === 0) throw new Usage('missing query');
  const q = rest.join(' ').toLowerCase();
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort() : [];
  const hits = names.filter((f) => {
    const { meta, body } = parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    return [meta.title, meta.topic_key, body].some((s) => (s ?? '').toLowerCase().includes(q));
  });
  if (hits.length === 0) return console.log('no matches');
  for (const f of hits) console.log(`${f}\t${parse(fs.readFileSync(path.join(dir, f), 'utf8')).meta.title ?? ''}`);
}

function get(opts) {
  const dir = projectDir(opts);
  if ((opts['topic-key'] === undefined) === (opts.id === undefined)) throw new Usage('give exactly one of --topic-key or --id');
  const id = opts.id === undefined ? checkKey(opts['topic-key']).replaceAll('/', '--') : opts.id;
  if (!ID.test(id) || id.includes('..')) throw new Usage(`invalid id ${JSON.stringify(id)}`);
  const file = path.join(dir, `${id}.md`);
  if (!fs.existsSync(file)) { console.error(`not found: ${id}`); process.exitCode = 1; return; }
  process.stdout.write(nl(fs.readFileSync(file, 'utf8')));
}

export function main(argv) {
  try {
    const [cmd, ...args] = argv;
    const { opts, rest } = parseArgs(args);
    if (cmd === 'save') save(opts);
    else if (cmd === 'search') search(opts, rest);
    else if (cmd === 'get') get(opts);
    else throw new Usage('usage: memory-fallback.mjs save|search|get --project <p> ... (see tools/memory-fallback/README.md)');
  } catch (e) {
    console.error(e instanceof Usage ? e.message : `error: ${e.message}`);
    process.exitCode = e instanceof Usage ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
