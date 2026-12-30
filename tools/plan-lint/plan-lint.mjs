#!/usr/bin/env node
// Plan lint and status drift check: task-table rules for a feature document or a STATUS.md board, plus git claims
// (sha, last commit, pushed, PR, version) checked against local history. Never fetches, never touches the network.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { cells, plain, findColumns } from '../../hooks/lib/board-rows.mjs';
import { planDigest } from './digest.mjs';
import { gateText, proofsText } from './gate.mjs';
import { scoreText, scoreVerdicts } from './score.mjs';

const TASKS = /^##\s+(?:Tasks|Task table)\b/i;
const USAGE = 'usage: node tools/plan-lint/plan-lint.mjs <file>... [--repo <dir>]... [--gate] [--proofs]\n       node tools/plan-lint/plan-lint.mjs --digest <plan>\n       node tools/plan-lint/plan-lint.mjs --score <report> [--verdicts <verifier report>]\n       node tools/plan-lint/plan-lint.mjs --prove <out> --mutant "<what is broken>" -- "<command>"';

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
export function scan(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const fenced = fenceMask(lines);
  const vis = lines.map((l, i) => (fenced[i] ? '' : l.replace(/(`+).+?\1/g, '')));
  let log = lines.findIndex((l, i) => !fenced[i] && /^##\s+Log\b/i.test(l));
  if (log < 0) log = lines.length;
  return { lines, fenced, vis, log };
}

// Index range [from, to) of the section under the first heading matching `re`, or null.
export function section(s, re) {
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
export function tablesIn(s, from, to) {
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
// A sentence ends after . or ; plus a space, and at a table cell separator; a clause also ends at a comma or semicolon or at and/but/while/whereas/though/although/yet.
const SENT = /(?<=[.;])\s+|\s*\|\s*/g;
const CLAUSE = /\s*[,;]\s*|\s+(?:and|but|while|whereas|though|although|yet)\s+/gi;

// Non-blank pieces of `text` between the matches of `re`: [{ text, off }].
function split(text, re) {
  const out = [];
  let from = 0;
  const piece = (a, b) => { if (text.slice(a, b).trim()) out.push({ text: text.slice(a, b), off: a }); };
  for (const m of text.matchAll(re)) { piece(from, m.index); from = m.index + m[0].length; }
  piece(from, text.length);
  return out;
}

// Paragraphs of [from, to): consecutive lines joined with a space, so a sentence can wrap. A blank line, a fence, a heading,
// a table row or a list item ends or starts a block. { text, segs: [{ off, line }], table }.
function blocks(s, from, to) {
  const out = [];
  let cur = null;
  const flush = () => { if (cur) out.push(cur); cur = null; };
  for (let i = from; i < to; i++) {
    const raw = s.lines[i];
    if (s.fenced[i] || !raw.trim()) { flush(); continue; }
    const table = /^\s*\|/.test(raw);
    const own = table || /^#{1,6}\s/.test(raw);
    if (own || !cur || /^\s*(?:[-*+]|\d+[.)])\s/.test(raw)) { flush(); cur = { text: '', segs: [], table }; }
    if (cur.text) cur.text += ' ';
    cur.segs.push({ off: cur.text.length, line: i + 1 });
    cur.text += s.vis[i].trim();
    if (own) flush();
  }
  flush();
  return out;
}

// 1-based line holding offset `off` of a block (binary search over the line starts).
function lineAt(b, off) {
  let lo = 0;
  let hi = b.segs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (b.segs[mid].off <= off) lo = mid; else hi = mid - 1;
  }
  return b.segs[lo].line;
}

// ---- plan ---------------------------------------------------------------------------------------------------------

// Spec ids named in a string: ranges (S1-S6, S1–S6, S1..S6), lists (S2,S3) and the word all.
function specsIn(str) {
  const set = new Set();
  const rest = str.replace(/\bS(\d+)\s*(?:-|–|—|\.\.)\s*S(\d+)\b/g, (_, a, b) => {
    // shortcut: a range wider than 500 is ignored, raise the cap when a plan really has that many specs
    if (Number.isSafeInteger(Number(a)) && Number.isSafeInteger(Number(b)) && Number(b) - Number(a) <= 500) for (let n = Number(a); n <= Number(b); n++) set.add(`S${n}`);
    return ' ';
  });
  for (const m of rest.matchAll(/\bS(\d+)\b/g)) set.add(`S${m[1]}`);
  if (/\ball\b/i.test(rest)) set.add('all');
  return [...set];
}

// Task table of a plan: the first table under `## Tasks` or `## Task table`. { rows, section, table }.
export function parsePlan(text) {
  const s = scan(text);
  return planOf(s);
}

export function planOf(s) {
  const sec = section(s, TASKS);
  if (!sec) return { rows: [], section: false, table: false };
  const t = tablesIn(s, sec.from, sec.to)[0];
  if (!t) return { rows: [], section: true, table: false };
  const col = (...names) => t.names.findIndex((n) => names.includes(n));
  const [id, state, validator, expected, spec, risk] = [col('task', 'id'), col('state', 'status'), col('validator'), col('expected'), col('spec', 'specs'), col('risk')];
  const rows = t.rows.map((r) => {
    const get = (i) => (i >= 0 ? (r.cells[i] ?? '') : '');
    const raw = s.lines[r.line - 1];
    return {
      line: r.line,
      id: get(id),
      state: get(state),
      validator: get(validator),
      expected: get(expected),
      specs: specsIn(spec >= 0 ? get(spec) : raw),
      risk: (plain(get(risk)).toLowerCase().match(/^(normal|high)/) ?? raw.toLowerCase().match(/\brisk\s+(normal|high)\b/))?.[1] ?? '',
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
  const registers = tablesIn(s, 0, s.log).filter((t) => ['id', 'blocks', 'state'].every((n) => t.names.includes(n)));
  const registerLines = new Set(registers.flatMap((t) => t.rows.map((r) => r.line)));
  for (const b of blocks(s, 0, s.log)) {
    const reg = b.table && registerLines.has(b.segs[0].line);
    for (const sent of split(b.text, SENT)) {
      const need = /needs clarification/i.test(sent.text);
      const gap = !reg && /\bGAP\b/.test(sent.text) && !/non-blocking|closed|resolved|follow-up/i.test(sent.text);
      if (need || gap) add(lineAt(b, sent.off + sent.text.search(need ? /needs clarification/i : /\bGAP\b/)), 'open-gap', sent.text.trim().slice(0, 80));
    }
  }
  for (const t of registers) {
    const [id, blocksAt, state] = ['id', 'blocks', 'state'].map((n) => t.names.indexOf(n));
    for (const r of t.rows) {
      if (/^open/i.test(plain(r.cells[state] ?? '')) && plain(r.cells[blocksAt] ?? '').toLowerCase() !== 'none') {
        add(r.line, 'open-gap', `gap ${plain(r.cells[id] ?? '')} is open and blocks ${plain(r.cells[blocksAt] ?? '') || 'a task'}`);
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
const LAST = /\blast(?:\s+local)?\s+commit\b|\bHEAD(?:\s+(?:is|at|now))+\b/gi;
const NEG_PUSH = /(?:\bnot|\bnever|n['’]t)(?:\s+(?:yet|been|be))*\s+pushed\b|\bunpushed\b/i;
const NEG_PUSH_ALL = new RegExp(NEG_PUSH, 'gi');

// 'pushed' or 'not-pushed' when the text holds only that polarity of push wording, 'mixed' when both, else ''.
function pushWording(text) {
  const neg = NEG_PUSH.test(text);
  const pos = /\bpushed\b/i.test(text.replace(NEG_PUSH_ALL, ' '));
  return neg && pos ? 'mixed' : neg ? 'not-pushed' : pos ? 'pushed' : '';
}

// Claims named by the text before judging them: { line, kind, value, sentence }. Push status and the last-commit phrase are
// read per clause; PR and version state per sentence; sentences wrap across lines inside a paragraph.
function extract(text, kind) {
  const s = scan(text);
  const out = [];
  const read = (from, to, shaOnly) => {
    for (const b of blocks(s, from, to)) {
      for (const sent of split(b.text, SENT)) {
        const add = (k, value, off) => out.push({ line: lineAt(b, off), kind: k, value, sentence: sent.text });
        const shas = [...sent.text.matchAll(SHA)];
        if (shaOnly) {
          for (const m of shas) add('sha', m[0], sent.off + m.index);
          continue;
        }
        // The last-commit claim is the first sha after each phrase; push wording applies sentence-wide unless both polarities occur.
        const last = new Set([...sent.text.matchAll(LAST)].map((p) => shas.find((m) => m.index >= p.index + p[0].length)?.index));
        const wording = pushWording(sent.text);
        const clauses = wording === 'mixed' ? split(sent.text, CLAUSE) : [];
        for (const m of shas) {
          const own = clauses.find((cl) => m.index >= cl.off && m.index < cl.off + cl.text.length);
          const push = own ? pushWording(own.text) : wording;
          const kinds = [last.has(m.index) && 'last-commit', (push === 'pushed' || push === 'not-pushed') && push].filter(Boolean);
          for (const k of kinds.length ? kinds : ['sha']) add(k, m[0], sent.off + m.index);
        }
        const seen = new Set();
        for (const m of sent.text.matchAll(/\bPR\s*#(\d+)\b|\/pull\/(\d+)\b|[\w.-]+\/[\w.-]+#(\d+)\b/gi)) {
          const n = m[1] ?? m[2] ?? m[3];
          if (!seen.has(n)) { seen.add(n); add('pr', n, sent.off + m.index); }
        }
        for (const m of sent.text.matchAll(/(?<![\w.])(v)?(\d+\.\d+\.\d+)(?!\w|\.\d)/g)) {
          if (m[1] || /\bversion\b/i.test(sent.text)) add('version', m[2], sent.off + m.index);
        }
      }
    }
  };
  if (kind === 'plan') { read(0, s.log, false); read(s.log, s.lines.length, true); } else read(0, s.lines.length, false);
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
  if (section(s, TASKS)) return 'plan';
  return findColumns(text) ? 'board' : 'notes';
}

// What the command answers for the text of one file: { kind, status, why, lines, findings, claims }; `lines` are the finding and
// stale-claim lines as printed, `findings` their count without the claims. With no `repos`, the repository of the file is read.
export function checkText(text, file, { repos: explicit = [], gate = false, proofs = false } = {}) {
  const kind = kindOf(text);
  const repos = explicit.length ? explicit : [run(path.dirname(path.resolve(file)), ['rev-parse', '--show-toplevel'])?.trim()].filter(Boolean);
  const planOnly = kind === 'plan' ? [...(gate ? gateText(text, { file, repos }) : []), ...(proofs ? proofsText(text, { file, repos }) : [])] : [];
  const findings = [...lintText(text, kind), ...planOnly];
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
  ].sort((a, b) => a[0] - b[0]).map((l) => l[1]);
  return { kind, status, why, lines, findings: findings.length, claims: { holds: count('holds'), stale: stale.length, unverifiable: count('unverifiable') } };
}

function report(file, explicit, out, { gate, proofs }) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    out.push(`${file}: COULD NOT CHECK (missing; 0 findings; claims 0 holds, 0 stale, 0 unverifiable)`);
    return 'COULD NOT CHECK';
  }
  const { kind, status, why, lines, findings, claims } = checkText(text, file, { repos: explicit, gate, proofs });
  for (const l of lines) out.push(l); // a spread of a very long list overflows the stack
  if (status === 'COULD NOT CHECK') out.push(`${file}: could not check: ${why}`);
  out.push(`${file}: ${status} (${kind}; ${findings} findings; claims ${claims.holds} holds, ${claims.stale} stale, ${claims.unverifiable} unverifiable)`);
  return status;
}

// Digest mode: the 64 hex digits of one plan and nothing else.
function printDigest(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    console.error(`plan-lint: ${file}: cannot be read (${e.code ?? e.message})`);
    return 3;
  }
  if (!parsePlan(text).table) { console.error(`plan-lint: ${file}: no task table, so it is no plan`); return 2; }
  console.log(planDigest(text));
  return 0;
}

// Score mode: one judge report and, optionally, the verifier report on its findings. Prints the plan-score lines and returns the score exit code.
function scoreReport(file, verdictsFile) {
  let text;
  let verdicts;
  let reading = file;
  try {
    text = fs.readFileSync(file, 'utf8');
    reading = verdictsFile;
    if (verdictsFile !== null) verdicts = fs.readFileSync(verdictsFile, 'utf8');
  } catch (e) {
    console.log(`plan-score: COULD NOT CHECK (${reading}: ${e.code ?? e.message}); hard gates NOT CHECKED`);
    return 3;
  }
  const r = verdicts === undefined ? scoreText(text) : scoreVerdicts(text, verdicts);
  console.log(r.lines.join('\n'));
  return r.exit;
}

// Proof mode: runs the command (bash -c, Git Bash on Windows) in the current folder and saves the run when it fails. Returns the exit code.
function prove(argv) {
  const dd = argv.indexOf('--');
  const head = dd < 0 ? argv : argv.slice(0, dd);
  const rest = dd < 0 ? [] : argv.slice(dd + 1);
  const command = rest[0] ?? '';
  const value = (opt) => {
    const i = head.indexOf(opt);
    const v = i >= 0 ? head[i + 1] : undefined;
    return v === undefined || v.startsWith('--') ? null : v;
  };
  const out = value('--prove');
  const mutant = value('--mutant')?.trim();
  const used = new Set([head.indexOf('--prove'), head.indexOf('--prove') + 1, head.indexOf('--mutant'), head.indexOf('--mutant') + 1]);
  if (!out || !mutant || !command.trim() || head.some((_, i) => !used.has(i))) { console.error(USAGE); return 2; }
  if (rest.length > 1) { console.error('prove: pass the command as one quoted argument'); return 2; }
  const r = spawnSync('bash', ['-c', command], { encoding: 'utf8', cwd: process.cwd() });
  if (r.error) { console.error(`prove: could not start bash (${r.error.code ?? r.error.message})`); return 3; }
  const code = r.status ?? `signal ${r.signal}`;
  const output = (r.stdout ?? '') + (r.stderr ?? '');
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, `proof: command ${command}\nproof: mutant ${mutant}\nproof: cwd ${process.cwd()}\n${output}${output && !output.endsWith('\n') ? '\n' : ''}proof: exit ${code}\n`);
  if (r.status === null) { console.log(`prove: the command was ended by ${r.signal}; it cannot be shown to fail`); return 1; }
  console.log(code === 0 ? 'prove: the command passed on the mutant; it cannot be shown to fail' : `prove: FAILED AS EXPECTED (exit ${code}) -> ${out}`);
  return code === 0 ? 1 : 0;
}

export function main(argv) {
  if (argv.includes('--prove')) return prove(argv);
  const files = [];
  const repos = [];
  let gate = false;
  let proofs = false;
  let digest = false;
  let score = null;
  let verdicts = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo' && argv[i + 1]) repos.push(argv[++i]);
    else if (argv[i] === '--gate') gate = true;
    else if (argv[i] === '--proofs') proofs = true;
    else if (argv[i] === '--digest') digest = true;
    else if (argv[i] === '--score' && score === null && argv[i + 1] && !argv[i + 1].startsWith('--')) score = argv[++i];
    else if (argv[i] === '--verdicts' && verdicts === null && argv[i + 1] && !argv[i + 1].startsWith('--')) verdicts = argv[++i];
    else if (argv[i].startsWith('--')) { console.error(USAGE); return 2; }
    else files.push(argv[i]);
  }
  if (digest) {
    if (argv.length !== 2 || files.length !== 1) { console.error(USAGE); return 2; } // one file and no other option
    return printDigest(files[0]);
  }
  if (verdicts !== null && score === null) { console.error(USAGE); return 2; }
  if (score !== null) {
    if (files.length || gate || proofs) { console.error(USAGE); return 2; }
    return scoreReport(score, verdicts);
  }
  if (!files.length) { console.error(USAGE); return 2; }
  const out = [];
  const statuses = files.map((f) => report(f, repos, out, { gate, proofs }));
  const total = statuses.includes('FAIL') ? 'FAIL' : statuses.includes('COULD NOT CHECK') ? 'COULD NOT CHECK' : 'PASS';
  console.log([...out, `plan-lint: ${total}`].join('\n'));
  return { PASS: 0, FAIL: 1, 'COULD NOT CHECK': 3 }[total];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
