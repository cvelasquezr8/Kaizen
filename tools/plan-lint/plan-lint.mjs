#!/usr/bin/env node
// Plan lint and status drift check: task-table rules for a feature document or a STATUS.md board, plus git claims
// (sha, last commit, pushed, PR, version) checked against local history. Never fetches, never touches the network.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { cells, plain, findColumns } from '../../hooks/lib/board-rows.mjs';

const USAGE = 'usage: node tools/plan-lint/plan-lint.mjs <file>... [--repo <dir>]...';

// ---- text scanning ------------------------------------------------------------------------------------------------

// True for every line inside a fenced block, fence lines included (same CommonMark rules as board-rows).
function fenceMask(lines) {
  let open = null;
  return lines.map((l) => {
    const m = l.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open) {
      if (m && m[1][0] === open.ch && m[1].length >= open.len && !m[2].trim()) open = null;
      return true;
    }
    if (!m || (m[1][0] === '`' && m[2].includes('`'))) return false;
    open = { ch: m[1][0], len: m[1].length };
    return true;
  });
}

// Lines, a fence mask, the lines with inline code removed (fenced lines become empty) and the index of `## Log`.
function scan(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const fenced = fenceMask(lines);
  const vis = lines.map((l, i) => (fenced[i] ? '' : l.replace(/(`+).+?\1/g, '')));
  let log = lines.findIndex((l, i) => !fenced[i] && /^##\s+Log\b/i.test(l));
  if (log < 0) log = lines.length;
  return { lines, fenced, vis, log };
}

// Index range [from, to) of the section under the first heading matching `re`, or null.
function section(s, re) {
  const at = s.lines.findIndex((l, i) => !s.fenced[i] && re.test(l));
  if (at < 0) return null;
  let to = s.lines.findIndex((l, i) => i > at && !s.fenced[i] && /^##\s/.test(l));
  if (to < 0) to = s.lines.length;
  return { from: at + 1, to };
}

// Header plus delimiter row of the same width: the column names (lowercase) or null.
function headNames(a, b) {
  if (!a.includes('|')) return null;
  const head = cells(a);
  const delim = cells(b);
  if (head.length < 2 || delim.length !== head.length || !delim.every((c) => /^:?-{3,}:?$/.test(c))) return null;
  return head.map((c) => plain(c).toLowerCase());
}

// Tables in [from, to) outside fences: { names, at, rows: [{ line (1-based), cells }] }.
function tablesIn(s, from, to) {
  const out = [];
  for (let i = from; i + 1 < to; i++) {
    const names = s.fenced[i] || s.fenced[i + 1] ? null : headNames(s.lines[i], s.lines[i + 1]);
    if (!names) continue;
    const rows = [];
    let j = i + 2;
    for (; j < to && !s.fenced[j] && s.lines[j].trim() && s.lines[j].includes('|'); j++) rows.push({ line: j + 1, cells: cells(s.lines[j]) });
    out.push({ names, at: i, rows });
    i = j - 1;
  }
  return out;
}

const blank = (c) => /^(-|—|tbd)?$/i.test(plain(c ?? ''));
// A sentence ends after . or ; plus a space, and at a table cell separator.
const sentences = (line) => line.split(/(?<=[.;])\s+|\s*\|\s*/).filter((x) => x.trim());

// ---- plan ---------------------------------------------------------------------------------------------------------

// Spec ids named in a string: ranges (S1-S6, S1–S6, S1..S6), lists (S2,S3) and the word all.
function specsIn(str) {
  const set = new Set();
  const rest = str.replace(/\bS(\d+)\s*(?:-|–|—|\.\.)\s*S(\d+)\b/g, (_, a, b) => {
    // shortcut: a range wider than 500 is ignored, raise the cap when a plan really has that many specs
    if (Number(b) - Number(a) <= 500) for (let n = Number(a); n <= Number(b); n++) set.add(`S${n}`);
    return ' ';
  });
  for (const m of rest.matchAll(/\bS(\d+)\b/g)) set.add(`S${m[1]}`);
  if (/\ball\b/i.test(rest)) set.add('all');
  return [...set];
}

// Task table of a plan: the first table under `## Tasks`. { rows, section, table }.
export function parsePlan(text) {
  const s = scan(text);
  return planOf(s);
}

function planOf(s) {
  const sec = section(s, /^##\s+Tasks\b/i);
  if (!sec) return { rows: [], section: false, table: false };
  const t = tablesIn(s, sec.from, sec.to)[0];
  if (!t) return { rows: [], section: true, table: false };
  const col = (...names) => t.names.findIndex((n) => names.includes(n));
  const [id, state, validator, expected, spec, risk] = [col('task', 'id'), col('state', 'status'), col('validator'), col('expected'), col('spec', 'specs'), col('risk')];
  const rows = t.rows.map((r) => {
    const get = (i) => (i >= 0 ? (r.cells[i] ?? '') : '');
    const raw = s.lines[r.line - 1];
    const riskText = get(risk) || raw.match(/\brisk\s+(normal|high)\b/i)?.[1] || '';
    return {
      line: r.line,
      id: get(id),
      state: get(state),
      validator: get(validator),
      expected: get(expected),
      specs: specsIn(spec >= 0 ? get(spec) : raw),
      risk: plain(riskText).toLowerCase().match(/^(normal|high)/)?.[1] ?? '',
      dropped: /^dropped/i.test(plain(get(state))),
      hasValidator: validator >= 0,
      hasExpected: expected >= 0 && !blank(get(expected)) || /Expected:/i.test(raw),
    };
  });
  return { rows, section: true, table: true };
}

function lintPlan(s) {
  const out = [];
  const add = (line, rule, message) => out.push({ line, rule, message });
  const { rows, table } = planOf(s);
  if (!table) return out; // list-shaped task section: not linted
  const live = rows.filter((r) => !r.dropped);
  for (const r of live) {
    const name = plain(r.id) || `row ${r.line}`;
    if (!r.hasValidator || blank(r.validator)) add(r.line, 'no-validator', `${name} has no validator`);
    if (!r.hasExpected) add(r.line, 'no-expected', `${name} has no Expected`);
    if (!r.risk) add(r.line, 'no-risk', `${name} has no risk flag (risk normal or risk high)`);
    if (!r.specs.length) add(r.line, 'task-without-spec', `${name} links no spec`);
  }
  const covered = new Set(live.flatMap((r) => r.specs));
  const specs = section(s, /^##\s+Specs\b/i);
  if (specs) {
    for (let i = specs.from; i < specs.to; i++) {
      const m = !s.fenced[i] && s.lines[i].match(/^\s*(?:[-*+]\s+)?(?:\*\*|__)?(S\d+)\b/);
      if (m && !covered.has('all') && !covered.has(m[1])) add(i + 1, 'spec-without-task', `${m[1]} has no task`);
    }
  }
  for (let i = 0; i < s.log; i++) {
    for (const sentence of sentences(s.vis[i])) {
      const open = /needs clarification/i.test(sentence) || (/\bGAP\b/.test(sentence) && !/non-blocking|closed|resolved|follow-up/i.test(sentence));
      if (open) add(i + 1, 'open-gap', sentence.trim().slice(0, 80));
    }
  }
  for (const t of tablesIn(s, 0, s.log)) {
    const [id, blocks, state] = ['id', 'blocks', 'state'].map((n) => t.names.indexOf(n));
    if (id < 0 || blocks < 0 || state < 0) continue;
    for (const r of t.rows) {
      if (/^open/i.test(plain(r.cells[state] ?? '')) && plain(r.cells[blocks] ?? '').toLowerCase() !== 'none') {
        add(r.line, 'open-gap', `gap ${plain(r.cells[id] ?? '')} is open and blocks ${plain(r.cells[blocks] ?? '') || 'a task'}`);
      }
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

function lintBoard(text) {
  const b = findColumns(text);
  if (!b) return [];
  const out = [];
  b.rows.forEach((r, i) => {
    const state = plain(r[b.state] ?? '').toLowerCase();
    if (state.startsWith('done') && (b.validator < 0 || blank(r[b.validator]))) {
      out.push({ line: b.at + 3 + i, rule: 'done-without-validator', message: `${plain(r[b.task] ?? '')} is done with no validator` });
    }
  });
  return out;
}

export function lintText(text, kind) {
  if (kind === 'plan') return lintPlan(scan(text));
  if (kind === 'board') return lintBoard(text);
  return [];
}

// ---- git claims ---------------------------------------------------------------------------------------------------

const run = (cwd, args, input) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', input });
  return r.error || r.status !== 0 ? null : r.stdout;
};

const SHA = /(?<![0-9a-zA-Z_-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9a-zA-Z_-])/g;
const LAST = /(?:last(?:\s+local)?\s+commit|HEAD(?:\s+(?:is|at))+)\W*$/i;
const NEG_PUSH = /\bnot\s+(?:yet\s+)?pushed\b|\bunpushed\b|\bnever\s+pushed\b/i;

// Claims named by the text before judging them: { line, kind, value, sentence }.
function extract(text, kind) {
  const s = scan(text);
  const out = [];
  for (let i = 0; i < s.lines.length; i++) {
    const shaOnly = kind === 'plan' && i >= s.log;
    for (const sentence of sentences(s.vis[i])) {
      const add = (k, value) => out.push({ line: i + 1, kind: k, value, sentence });
      for (const m of sentence.matchAll(SHA)) {
        if (shaOnly) { add('sha', m[0]); continue; }
        const kinds = [];
        if (LAST.test(sentence.slice(0, m.index))) kinds.push('last-commit');
        if (NEG_PUSH.test(sentence)) kinds.push('not-pushed');
        else if (/\bpushed\b/i.test(sentence)) kinds.push('pushed');
        for (const k of kinds.length ? kinds : ['sha']) add(k, m[0]);
      }
      if (shaOnly) continue;
      const prs = new Set([...sentence.matchAll(/\bPR\s*#(\d+)\b|\/pull\/(\d+)\b|[\w.-]+\/[\w.-]+#(\d+)\b/gi)].map((m) => m[1] ?? m[2] ?? m[3]));
      for (const n of prs) add('pr', n);
      for (const m of sentence.matchAll(/(?<![\w.])(v)?(\d+\.\d+\.\d+)(?!\w|\.\d)/g)) {
        if (m[1] || /\bversion\b/i.test(sentence)) add('version', m[2]);
      }
    }
  }
  return out;
}

const semver = (v) => v.replace(/^v/, '').split('.').map(Number);
const higher = (a, b) => {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

// Lazy per-repo facts; each git call runs at most once.
function openRepo(dir) {
  if (run(dir, ['rev-parse', '--git-dir']) === null) return null;
  const memo = {};
  const once = (key, fn) => (key in memo ? memo[key] : (memo[key] = fn()));
  return {
    dir,
    head: () => once('head', () => run(dir, ['rev-parse', 'HEAD'])?.trim() ?? ''),
    hasRemoteRefs: () => once('refs', () => !!run(dir, ['for-each-ref', 'refs/remotes'])?.trim()),
    remotesHolding: (full) => (run(dir, ['branch', '-r', '--contains', full]) ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean),
    subjects: () => once('subjects', () => run(dir, ['log', '--all', '--format=%s']) ?? ''),
    tags: () => once('tags', () => (run(dir, ['tag', '--list']) ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)),
    // One batch-check for every candidate: sha -> full sha, or null when it is no commit here.
    commits: (shas) => {
      const outLines = (run(dir, ['cat-file', '--batch-check'], shas.map((x) => `${x}^{commit}\n`).join('')) ?? '').split(/\r?\n/);
      return new Map(shas.map((x, i) => [x, outLines[i]?.match(/^([0-9a-f]{40,64}) commit /)?.[1] ?? null]));
    },
  };
}

// Claims with a verdict: [{ line, kind, claim, verdict: holds|stale|unverifiable, why }].
export function checkClaims(text, kind, repos) {
  const raw = extract(text, kind);
  if (!raw.length) return [];
  const open = repos.map(openRepo).filter(Boolean);
  const shas = [...new Set(raw.filter((c) => /^(sha|last-commit|not-pushed|pushed)$/.test(c.kind)).map((c) => c.value))];
  const where = new Map(); // sha -> { repo, full }
  if (shas.length) for (const repo of open) for (const [x, full] of repo.commits(shas)) if (full && !where.has(x)) where.set(x, { repo, full });
  return raw.map((c) => {
    const claim = c.kind === 'pr' ? `PR #${c.value}` : `${c.kind} ${c.value}`;
    const [verdict, why] = judge(c, where.get(c.value), open);
    return { line: c.line, kind: c.kind, claim, verdict, why };
  });
}

function judge(c, hit, open) {
  const no = (why) => ['unverifiable', why];
  if (!open.length) return no('no git repo to check against');
  if (c.kind === 'pr') {
    const re = new RegExp(`^Merge pull request #${c.value}\\b|\\(#${c.value}\\)`, 'm');
    if (!open.some((r) => re.test(r.subjects()))) return no('PR not in local history');
    if (/\b(open|not merged|unmerged|draft)\b/i.test(c.sentence)) return ['stale', 'a merge for this PR is in local history'];
    return /\bmerged\b/i.test(c.sentence) ? ['holds', 'merge found in local history'] : no('the sentence states no PR state');
  }
  if (c.kind === 'version') {
    const tags = open.flatMap((r) => r.tags());
    const newer = tags.find((t) => /^v?\d+\.\d+\.\d+$/.test(t) && higher(t, c.value));
    if (/\b(latest|current)\b/i.test(c.sentence) && newer) return ['stale', `tag ${newer} is higher`];
    if (tags.includes(`v${c.value}`) || tags.includes(c.value)) return ['holds', 'tag exists'];
    return no('no such tag');
  }
  if (!hit) return no('not a commit in the repos given');
  const { repo, full } = hit;
  if (c.kind === 'sha') return ['holds', 'commit exists'];
  if (c.kind === 'last-commit') return repo.head().startsWith(c.value) ? ['holds', 'it is HEAD'] : ['stale', `HEAD is ${repo.head().slice(0, 7)}`];
  if (!repo.hasRemoteRefs()) return no('no remote-tracking branch (as of last fetch)');
  const holding = repo.remotesHolding(full);
  if (c.kind === 'not-pushed') return holding.length ? ['stale', `${holding[0]} holds it (as of last fetch)`] : ['holds', 'no remote-tracking branch holds it (as of last fetch)'];
  return holding.length ? ['holds', `${holding[0]} holds it (as of last fetch)`] : ['stale', 'no remote-tracking branch holds it (as of last fetch)'];
}

// ---- CLI ----------------------------------------------------------------------------------------------------------

function kindOf(text) {
  const s = scan(text);
  if (section(s, /^##\s+Tasks\b/i)) return 'plan';
  return findColumns(text) ? 'board' : 'notes';
}

function report(file, explicit, out) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    out.push(`${file}: COULD NOT CHECK (missing; 0 findings; claims 0 holds, 0 stale, 0 unverifiable)`);
    return 'COULD NOT CHECK';
  }
  const kind = kindOf(text);
  const findings = lintText(text, kind);
  const repos = explicit.length ? explicit : [run(path.dirname(path.resolve(file)), ['rev-parse', '--show-toplevel'])?.trim()].filter(Boolean);
  const claims = checkClaims(text, kind, repos);
  const count = (v) => claims.filter((c) => c.verdict === v).length;
  const stale = claims.filter((c) => c.verdict === 'stale');
  let why = '';
  if (kind === 'plan' && !parsePlan(text).table) why = 'the Tasks section has no table (list-shaped plans are not linted)';
  else if (kind === 'notes' && !claims.length) why = 'no claim to check';
  const status = findings.length || stale.length ? 'FAIL' : why ? 'COULD NOT CHECK' : 'PASS';
  const lines = [
    ...findings.map((f) => [f.line, `${file}:${f.line}: ${f.rule}: ${f.message}`]),
    ...stale.map((c) => [c.line, `${file}:${c.line}: stale: ${c.claim}: ${c.why}`]),
  ].sort((a, b) => a[0] - b[0]);
  out.push(...lines.map((l) => l[1]));
  if (status === 'COULD NOT CHECK') out.push(`${file}: could not check: ${why}`);
  out.push(`${file}: ${status} (${kind}; ${findings.length} findings; claims ${count('holds')} holds, ${stale.length} stale, ${count('unverifiable')} unverifiable)`);
  return status;
}

export function main(argv) {
  const files = [];
  const repos = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo' && argv[i + 1]) repos.push(argv[++i]);
    else if (argv[i].startsWith('--')) { console.error(USAGE); return 2; }
    else files.push(argv[i]);
  }
  if (!files.length) { console.error(USAGE); return 2; }
  const out = [];
  const statuses = files.map((f) => report(f, repos, out));
  const total = statuses.includes('FAIL') ? 'FAIL' : statuses.includes('COULD NOT CHECK') ? 'COULD NOT CHECK' : 'PASS';
  console.log([...out, `plan-lint: ${total}`].join('\n'));
  return { PASS: 0, FAIL: 1, 'COULD NOT CHECK': 3 }[total];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
