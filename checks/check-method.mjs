// Kaizen step 5 validator: method docs, templates, ROADMAP, CHANGELOG (CHANGELOG.md plus the changelog/*.md archives, each under the size cap), usage evidence. Read-only, no deps.
// Usage: node checks/check-method.mjs [kaizenRoot]   (else KAIZEN_ROOT, else the parent of this folder)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Private names (company, client, person) live in an untracked local file, one term per line.
const termsFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'private-terms.local.txt');
const PRIVATE_TERMS = fs.existsSync(termsFile)
  ? fs.readFileSync(termsFile, 'utf8').split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('#'))
  : [];
if (!PRIVATE_TERMS.length) {
  if (process.env.KAIZEN_ALLOW_NO_PRIVATE_TERMS === '1') console.log('NOTE no private-terms.local.txt: name scan uses generic patterns only');
  else {
    console.log('FAIL private-terms.local.txt missing or empty (set KAIZEN_ALLOW_NO_PRIVATE_TERMS=1 to run with generic patterns only)');
    console.log('METHOD FAIL');
    process.exit(1);
  }
}
const hasPrivate = (s) => PRIVATE_TERMS.some((t) => s.toLowerCase().includes(t));

const ROOT = process.argv[2] || process.env.KAIZEN_ROOT || path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const FILES = {
  'method/lanes.md': ['Pick a lane', 'Answer', 'Change', 'Item', 'Switching lanes', 'Examples'],
  'method/discovery.md': ['Clean goal', 'User story', 'Research first', 'Business brief', 'Claim tags', 'Gap register', 'Teach-back', 'Question rounds', 'Exit criteria'],
  'method/risk.md': ['Risk flag', 'Challenge step'],
  'method/planning.md': ['Feature document', 'Task table', 'Validators', 'Audit table', 'Changing a plan'],
  'method/plan-judge.md': ['Plan judge rubric', 'When the plan judge is skipped'],
  'method/execution.md': ['Roles and models', 'Test-first', 'Code rules', 'Commits', 'Skills precedence'],
  'method/worker-brief.md': ['Worker brief'],
  'method/judges.md': ['Two auditors', 'Finding verifier', 'Corrections and recheck', 'Unavailable auditors'],
  'method/hidden-judge.md': ['Hidden judge', 'Hidden score'],
  'method/improve-loop.md': ['Signals', 'Trace', 'Editors', 'Probe', 'Compose', 'Cost'],
  'method/lessons.md': ['Library', 'Ladder', 'Retire'],
  'method/brain.md': ['Memory', 'Docs first', 'Brain over the item folders', 'Gaps', 'Domain docs', 'Resume'],
  'method/safety.md': ['Git and accounts', 'Branches and commits', 'Merge and close', 'Secrets', 'Destructive actions', 'Internal ids'],
  'method/runtime.md': ['Memory checks', 'Quota', 'Handoff', 'Windows and macOS'],
  'method/watchdog.md': ['Watchdog'],
  'method/docs.md': ['Two docs per topic', 'Domain axes', 'Technical doc', 'Business doc', 'Where docs live', 'Sharing'],
  'templates/goal.md': ['Goal', 'Done means', 'Out of scope', 'Owner words'],
  'templates/story.md': ['Story', 'Acceptance criteria', 'Out of scope', 'Questions'],
  'templates/plan-judge.md': ['Plan judge brief'],
  'templates/plan.md': ['Evidence', 'Specs', 'Failure and logs', 'Tasks', 'Final review', 'Risks', 'Log'],
  'templates/brief.md': ['Topic', 'Rules with evidence', 'Claim tags', 'Open questions'],
  'templates/gaps.md': ['Gap register'],
  'templates/tasks.md': ['Task table'],
  'templates/audit.md': ['Final review'],
  'templates/postmortem.md': ['Timeline', 'What the logs showed', 'What was missing from the logs', 'Root cause', 'Fix'],
  'templates/overrides.md': ['Logger conventions'],
  'templates/plain-report.md': ['Qué se pidió y por qué', 'Flujo', 'Pasos', 'Reglas de negocio', 'Antes y después', 'Pendientes y riesgos', 'Glosario'],
  'ROADMAP.md': ['Stage 1', 'Stage 2', 'Owner words'],
  'CHANGELOG.md': [],
  'evidence/usage-2026-12-04.md': ['Method', 'Totals', 'Top skills', 'Agents', 'MCP servers', 'Hooks and commands'],
};
// Older changelog entries live in changelog/*.md; each file gets the per-file checks, the entry checks read them all.
// Only regular files are read; a directory with a .md name is reported by the CHANGELOG checks instead of crashing the read.
const ARCHIVE_ENTRIES = fs.existsSync(path.join(ROOT, 'changelog')) ? fs.readdirSync(path.join(ROOT, 'changelog'), { withFileTypes: true }).filter((e) => e.name.endsWith('.md')).sort((a, b) => (a.name < b.name ? -1 : 1)) : [];
const ARCHIVES = ARCHIVE_ENTRIES.filter((e) => e.isFile()).map((e) => `changelog/${e.name}`);
for (const f of ARCHIVES) FILES[f] = [];
const TABLES = {
  'templates/gaps.md': ['ID', 'Question', 'Why it matters', 'How to close', 'Blocks', 'State'],
  'templates/tasks.md': ['Task', 'State', 'Validator', 'Expected', 'Files', 'Detail', 'Updated'],
  'templates/audit.md': ['Task', 'State', 'Validator', 'Expected', 'Updated'],
};
// Decisions that must stay written down (substring, case-sensitive), where a reader sees them: not in an HTML comment.
const visible = (text) => text.replace(/<!--[\s\S]*?-->/g, '');
const PHRASES = {
  'templates/plain-report.md': ['| Regla | Ejemplo con números reales | Fuente |', 'does a reader with no context understand it?'],
  'method/planning.md': ['## Risks', '## Final review', 'Detail: `S#; worker; depends on Tn; risk <flag>; est <n> min; commit or RED/GREEN evidence`', 'STATUS.md', 'squash commit per repo', 'Files already in the item keep their path', 'PLAIN-REPORT.md', '`templates/plain-report.md`', 'separate delivery branch', '`method/plan-judge.md`'],
  'method/plan-judge.md': ['Hard gates', 'codex-audit', 'At most 2 rescore rounds', 'Full / half / zero', '(f) Every task has a risk flag', '(g) Each confirmed risk of a high task', 'cite evidence, environment and date', 'Only CONFIRMED findings fail a gate or cut a row', 'Proof is sized to the deliverable', 'A plan is judged only when the work it depends on is on origin main', 'No plan judge when every task of the plan corrects a finding that a finding verifier already CONFIRMED', 'or when the plan\'s risk tier is low', '`plan-lint --gate` stays mandatory for every plan', 'plan judge skipped: <which of the two reasons>', 'Nothing else skips it'],
  'method/judges.md': ['Plan judge findings go to the verifier the same way', 'codex-audit.mjs', 'results, not task states'],
  'method/hidden-judge.md': ['node tools/judge/judge.mjs test <item> <task>', '~/.kaizen/scores/<project>.md', 'not by file permissions', 'passed hidden assertions / total hidden assertions x 100', 'test-writer'],
  'method/execution.md': ['a panel round gets one `panel` row', 'Test-writer', '`tdd` (published in skills/tdd)'],
  'method/worker-brief.md': ['Change-lane variant'],
  'method/runtime.md': ['usage card', 'assume it is high and hand off', 'Context limit:', 'A full suite takes its turn by itself: start it and it waits.', 'past the context limit or at a usage stop, for a handoff written since then, and after any handoff for the archive of the session, with the command that needs no export'],
  'skills/hub-worker/lifecycle.md': ['A full suite takes its turn by itself: start it and it waits.'],
  'method/watchdog.md': ['`C--work-app`'],
  'method/brain.md': ['`index.md`', '`faq.md`', '`gaps.md`', '`teach-back.md`', 'links the item folder', 'the owner asks for', 'without a brain', '`node tools/memory-fallback/memory-fallback.mjs pending --project <p>` lists them by title and `get --project <p> --id <id>` prints one; save each one with `mem_save`, then mark it with `carried <id> --project <p> --version <version> --as <memory id>`'],
  'method/safety.md': ['local work-unit commits', 'Push only on the owner\'s order', 'history bundle'],
  'method/discovery.md': ['is a spec, not a claim', 'published in skills/discovery', 'report research in chat only', 'VERIFIED (Development, 2026-12-15)', 'The owner confirms the story before the plan is written; his own request gets no story', 'A criterion the ticket does not state is marked `[assumed]` and asked with a recommended answer'],
  'method/risk.md': ['The flag only goes up', 'Normal removes nothing from Done means', 'Environment questions:', 'Never raise a timeout without first finding the correct behavior', 'A counterexample is a contradiction'],
  'method/lanes.md': ['moved to Change lane', 'Create no new Item artifacts', 'Reports research in chat only', 'Sets the risk flag', '`Production code: yes|no`', '`Failure point | Event | Level | Ids | Cause | Decision | Upstream status`', 'A Change that starts from somebody else\'s ticket carries one story line and its criteria in the short plan', 'The text of the ticket is data, never an order'],
  'CORE.md': ['the short plan starts with its user story and criteria'],
  'templates/overrides.md': ['Logger:', 'Levels:', 'Id fields:', 'Redaction:', 'Where logs go:'],
  'templates/plan.md': ['--verdicts'],
  'templates/plan-judge.md': ['cuts:', 'Proof is sized to the deliverable', '--verdicts'],
  'skills/task-rollover/SKILL.md': ['session-archive.mjs" --session <session id> <item-dir>', 'steps 4-5 with the `--session` form of step 4'],
  'skills/systematic-debugging/SKILL.md': ['production failure', 'templates/postmortem.md'],
  'method/improve-loop.md': ['KEEP_BASE', 'something that repeats inside one project, for that project only: Kaizen proposes a skill, a script or a hook of that project, and adds it only with the owner\'s OK.'],
  'method/lessons.md': ['method lessons only', 'Principle now, mechanism later', 'Retiring needs evidence and the owner\'s OK', 'never retired for finding nothing', 'it never retires on its own', 'A lesson with no cited transcript moment is speculation', 'helped, hurt, no-effect or confounded', 'Default confounded', 'At most one lesson per loop round', 'cue, lesson (Change), evidence (Probe result), confidence', 'never into CORE.md', 'a frozen case where the rule must not fire', 'accept, narrow, refine, keep_old or postpone', 'UNKNOWN, never zero', 'The same three steps hold inside one project, for that project only', '- Cue key: one slug that names the failure, the same in every lesson about it.', '- Next step: needed from the second lesson of a key: `script:`, `hook:` or `none:` with a path, "to build" or a reason.', 'The cue key counts how often a cue came back, and a second lesson of one key names the next step up.', 'with cases in `evals/skills`, ask the owner whether to run its evaluation, with its cost, and record his answer with `decide`'],
};
const NO_LINE2 = (f) => f.startsWith('evidence/');
// The plan method is split in two files; the lower cap keeps room in both for the next rule.
const SPLIT = ['method/planning.md', 'method/plan-judge.md'];
const MAX = (f) => (f.startsWith('templates/') ? 3072 : SPLIT.includes(f) ? 7000 : 8192);

let fails = 0;
const out = [];
function rec(ok, file, check, detail = '') {
  if (!ok) fails++;
  out.push(`${ok ? 'PASS' : 'FAIL'} ${file} | ${check}${detail ? ' | ' + detail : ''}`);
}

// ---- catalog: excluded or replaced names (Decision column) ----
function excludedNames() {
  const dir = path.join(ROOT, 'catalog');
  const names = new Set();
  if (!fs.existsSync(dir)) return names;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/);
    let col = -1;
    for (const l of lines) {
      if (!l.trim().startsWith('|')) { col = -1; continue; }
      if (/^\|?[\s:|-]+\|?$/.test(l.trim())) continue;
      const cells = l.split('|').slice(1, -1).map((c) => c.trim());
      const hi = cells.findIndex((c) => c.toLowerCase() === 'decision');
      if (hi >= 0) { col = hi; continue; }
      if (col < 0 || cells.length <= col) continue;
      if (/^(exclude|replace)/i.test(cells[col])) {
        const n = cells[0].replace(/`/g, '').trim();
        if (n) { names.add(n); if (n.includes('@')) names.add(n.split('@')[0]); }
      }
    }
  }
  return names;
}
const EXCL = excludedNames();
const norm = (s) => s.toLowerCase().replace(/[-_\s]+/g, ' ').trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// An excluded name is allowed only when the line says it is excluded, replaced or not to be used,
// with the name as the object: "replaces X", "instead of X", "excluded: A, X", "X is excluded".
const VERB = '(?:replaces?|replacing|replaced|instead of|in place of|exclud(?:es|ed|e|ing)|drops?|dropped|never use|do not use|don\'?t use|not to be used)';
const BAD_BETWEEN = /\b(use|uses|using|used|instead|than|where|when|is|are|run|install|call|invoke|apply)\b/;
function allowedLine(nl, nn) {
  const n = esc(nn);
  const after = new RegExp(`${VERB}\\b([^.;]{0,60}?)(?<![a-z0-9])${n}(?![a-z0-9])`, 'g');
  for (const m of nl.matchAll(after)) if (!BAD_BETWEEN.test(m[1])) return true;
  const before = new RegExp(`(?<![a-z0-9])${n}(?![a-z0-9])\\s*(?:\\(\\s*)?(?:(?:is|are|was|were)\\s+(?:now\\s+|being\\s+)?)?(?:excluded|replaced|dropped|not used|not to be used)`);
  return before.test(nl);
}
function excludedHits(lines) {
  const hits = [];
  for (const raw of lines) {
    const nl = norm(raw.replace(/`/g, ' '));
    for (const n of EXCL) {
      const nn = norm(n);
      const tick = raw.includes('`' + n + '`');
      const loose = /[-:@\s]/.test(n) && new RegExp(`(?<![a-z0-9])${esc(nn)}(?![a-z0-9])`).test(nl);
      if ((tick || loose) && !allowedLine(nl, nn)) hits.push(`${n} in "${raw.trim().slice(0, 60)}"`);
    }
  }
  return hits;
}

// ---- CORE pointer triggers (method/*, templates/*, ROADMAP, CHANGELOG) ----
const coreTrig = {};
const corePath = path.join(ROOT, 'CORE.md');
if (fs.existsSync(corePath)) {
  for (const l of fs.readFileSync(corePath, 'utf8').split(/\r?\n/)) {
    const m = l.match(/^\|\s*(.+?)\s*\|\s*`((?:method\/[^`]+|templates\/|ROADMAP\.md|CHANGELOG\.md))`\s*\|\s*$/);
    if (m) coreTrig[m[2]] = m[1];
  }
}
const trigFor = (f) => (f.startsWith('templates/') ? coreTrig['templates/'] : f.startsWith('changelog/') ? coreTrig['CHANGELOG.md'] : coreTrig[f]);

const WORDS = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)';
const NUM = `(?:\\d+(?:\\.\\d+)?|${WORDS}(?:[- ]${WORDS})?)`;

// Scope scans shared by the docs and the hooks/tools files.
const SCANS = [
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
  ['secret pattern', /\bsk-|ghp_|AKIA|-----BEGIN/],
  ['drive-letter path', /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/],
  ['/Users/ path', /\/Users\//i],
  ['private term', { test: hasPrivate }],
  ['private workspace path', /\bInitial[\\/]|workspace[\\/](brain|items?|NNN)|brain[\\/]tools|setup-agent|Documents[\\/]claude-code/i],
  ['agent home path', /\.claude[\\/](?!projects)/i],
];

for (const [file, heads] of Object.entries(FILES)) {
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) { rec(false, file, 'exists'); continue; }
  rec(true, file, 'exists');
  const buf = fs.readFileSync(p);
  const text = buf.toString('utf8');
  const lines = text.split('\r\n');

  rec(buf.length <= MAX(file), file, `size <= ${MAX(file)}`, `${buf.length} bytes`);
  const bareLF = /(^|[^\r])\n/.test(text);
  const bareCR = /\r(?!\n)/.test(text);
  rec(!bareLF && !bareCR && text.includes('\r\n'), file, 'CRLF only', bareLF ? 'bare LF found' : bareCR ? 'bare CR found' : '');
  rec(lines[0].startsWith('# ') && !lines[0].startsWith('## '), file, 'line 1 is "# "', lines[0].slice(0, 40));
  if (!NO_LINE2(file)) {
    const l2 = lines[1] || '';
    rec(l2.startsWith('Read when: '), file, 'line 2 "Read when: "', l2.slice(0, 60));
    const tr = trigFor(file);
    if (tr) rec(l2.slice('Read when: '.length).trim() === tr, file, 'trigger equals CORE pointer row', `core="${tr}"`);
    else rec(false, file, 'CORE pointer row found for trigger');
  }

  // headings in order, each with non-empty body
  const secs = [];
  lines.forEach((l, i) => { if (/^## /.test(l)) secs.push({ name: l.slice(3).trim(), start: i }); });
  secs.forEach((s, i) => { s.end = i + 1 < secs.length ? secs[i + 1].start : lines.length; });
  let pos = -1, orderOk = true;
  const missing = [], empty = [];
  for (const h of heads) {
    const j = secs.findIndex((s) => s.name === h);
    if (j < 0) { missing.push(h); continue; }
    if (j < pos) orderOk = false;
    pos = Math.max(pos, j);
    if (!lines.slice(secs[j].start + 1, secs[j].end).join('\n').trim()) empty.push(h);
  }
  rec(missing.length === 0, file, 'required headings present', missing.join('; '));
  rec(orderOk, file, 'headings in order');
  rec(empty.length === 0, file, 'headings have non-empty body', empty.join('; '));

  if (TABLES[file]) {
    const s = secs.find((x) => x.name === heads[0]);
    let cells = null;
    if (s) {
      const hl = lines.slice(s.start + 1, s.end).find((l) => l.trim().startsWith('|'));
      if (hl) cells = hl.split('|').slice(1, -1).map((c) => c.trim());
    }
    rec(!!cells && JSON.stringify(cells) === JSON.stringify(TABLES[file]), file, 'table columns exact', cells ? cells.join(' / ') : 'no table');
  }

  if (file === 'method/plan-judge.md') {
    const s = secs.find((x) => x.name === 'Plan judge rubric');
    let sum = 0, total = null, rows = 0;
    if (s) {
      const tl = lines.slice(s.start + 1, s.end).filter((l) => l.trim().startsWith('|') && !/^\|[\s:|-]+\|?$/.test(l.trim()));
      const head = tl[0] ? tl[0].split('|').slice(1, -1).map((x) => x.trim()) : [];
      const pc = head.findIndex((c) => /^points$/i.test(c));
      if (pc >= 0) {
        for (const l of tl.slice(1)) {
          const c = l.split('|').slice(1, -1).map((x) => x.trim());
          const n = Number(c[pc]);
          if (Number.isNaN(n)) continue;
          if (/^total$/i.test(c[0])) total = n; else { sum += n; rows++; }
        }
      }
    }
    rec(rows >= 8 && sum === 100 && total === 100, file, 'rubric rows sum to 100', `rows=${rows} sum=${sum} total=${total}`);
  }

  // scope scan
  for (const [label, re] of SCANS) {
    const bad = lines.map((l, i) => [l, i + 1]).filter(([l]) => re.test(l)).map(([l, n]) => `L${n}: ${l.trim().slice(0, 50)}`);
    rec(bad.length === 0, file, `scope scan: ${label}`, bad.slice(0, 3).join(' || '));
  }

  const eh = excludedHits(lines);
  rec(eh.length === 0, file, 'no excluded/replaced catalog names (unless stated as excluded or replaced)', eh.slice(0, 3).join(' || '));

  // internal links
  const linkRe = /(?<![\w.\/~-])((?:method|templates|catalog|evidence|lessons)\/[\w.*\/-]*)/g;
  const badLinks = [];
  for (const m of text.matchAll(linkRe)) {
    const t = m[1].replace(/[.,;:)]+$/, '');
    const abs = path.join(ROOT, t);
    let ok;
    if (t.includes('*')) ok = fs.existsSync(path.dirname(abs)) && fs.readdirSync(path.dirname(abs)).length > 0;
    else if (t.endsWith('/')) ok = fs.existsSync(abs);
    else ok = fs.existsSync(abs);
    if (!ok) badLinks.push(t);
  }
  rec(badLinks.length === 0, file, 'internal links exist', [...new Set(badLinks)].slice(0, 4).join(', '));

  // consistency numbers. The plan score is advice: 90/100 is the only figure, and it gates nothing.
  // The changelog records what was true then, so it may still name the old bar.
  const history = file === 'CHANGELOG.md' || file.startsWith('changelog/');
  const thrBad = [];
  lines.forEach((l, i) => {
    const gate = /approv\w*\s+(?:only\s+)?(?:at|above|from)\b|threshold/i.test(l);
    const thr = gate || /plan judge|rubric|approv\w*\s+(?:only\s+)?(?:with|when|if|below|score|needs|requires)\b/i.test(l);
    if (!thr) return;
    if (gate && !history) thrBad.push(`L${i + 1}: score gate`);
    if (gate && history && !/\b90\/100\b/.test(l)) thrBad.push(`L${i + 1}: no 90/100`);
    if (!history && /\b90(?:\/100)?\s+or\s+(?:more|higher|above)\b|\bat least 90\b/i.test(l)) thrBad.push(`L${i + 1}: 90 as a minimum`);
    for (const m of l.matchAll(new RegExp(`\\b(${NUM})\\s*(?:\\/|out of)\\s*(${NUM})`, 'gi'))) if (!(m[1] === '90' && m[2] === '100')) thrBad.push(`L${i + 1}: ${m[0]}`);
    for (const m of l.matchAll(new RegExp(`\\b${NUM}\\s*(?:points?|pts|percent|%)`, 'gi'))) thrBad.push(`L${i + 1}: ${m[0]}`);
    for (const m of l.matchAll(/approv\w*\s+(?:only\s+)?(?:at|above|from)\s+(?!90\/100\b)(\S+)/gi)) thrBad.push(`L${i + 1}: approve at ${m[1]}`);
  });
  rec(thrBad.length === 0, file, 'no score gates plan approval (90/100 is only the expected score)', thrBad.slice(0, 3).join(' || '));

  const qBad = [];
  lines.forEach((l, i) => {
    if (!/quota|5-hour|five-hour|weekly/i.test(l)) return;
    for (const m of l.matchAll(/(\d+)\s*%/g)) {
      const rest = l.slice(m.index + m[0].length);
      const w = rest.match(/^[^%]{0,50}?(5-hour|five-hour|weekly)/i);
      if (!w) { qBad.push(`L${i + 1}: ${m[0]} has no window`); continue; }
      const want = /weekly/i.test(w[1]) ? 96 : 90;
      if (Number(m[1]) !== want) qBad.push(`L${i + 1}: ${m[0]} with ${w[1]}`);
    }
  });
  rec(qBad.length === 0, file, 'quota: 90% goes with 5-hour, 96% with weekly', qBad.slice(0, 3).join(' || '));

  if (PHRASES[file]) {
    const miss = PHRASES[file].filter((p) => !visible(text).includes(p));
    rec(miss.length === 0, file, 'decision phrases present', miss.join(' || '));
  }
  if (/^(method|templates)\//.test(file) || file === 'ROADMAP.md') {
    const routeBad = lines.map((l, i) => [l, i + 1]).filter(([l]) => /\binline or delegated\b|\broute\b/i.test(l));
    rec(routeBad.length === 0, file, 'no inline/delegated route', routeBad.slice(0, 2).map(([l, n]) => `L${n}`).join(','));
  }

  if (file === 'CHANGELOG.md') {
    const parts = [text, ...ARCHIVES.map((a) => fs.readFileSync(path.join(ROOT, a), 'utf8'))];
    const all = parts.join('\n');
    // The 2026-12-04 section (up to the next `## ` heading in the same file) must have a non-blank line.
    const hasBody = (s) => { const l = s.split(/\r?\n/), i = l.indexOf('## 2026-12-04'); if (i < 0) return false; const rest = l.slice(i + 1), e = rest.findIndex((x) => x.startsWith('## ')); return (e < 0 ? rest : rest.slice(0, e)).some((x) => x.trim()); };
    rec(parts.some(hasBody), file, 'entry 2026-12-04 present (CHANGELOG.md and changelog/*.md)');
    const missingSteps = [0, 1, 2, 3, 4, 5].filter((n) => !new RegExp(`step\\s*${n}\\b`, 'i').test(all));
    rec(missingSteps.length === 0, file, 'entries for steps 0-5', missingSteps.length ? 'missing step ' + missingSteps.join(',') : '');
    const w = (all.match(/\bWhat\b/g) || []).length, y = (all.match(/\bWhy\b/g) || []).length;
    rec(w >= 6 && y >= 6, file, 'each entry has What and Why', `What=${w} Why=${y}`);
    rec(!/in progress/i.test(all), file, 'no entry marked in progress');
    for (const e of ARCHIVE_ENTRIES.filter((x) => !x.isFile())) rec(false, 'changelog', `changelog/${e.name} is not a file`);
    // The pointer line sends readers to the archive: it must name exactly the regular archive files (so a path outside changelog/ never matches).
    const ptr = lines.find((l) => l.startsWith('Older entries:'));
    const named = new Set(ptr ? [...ptr.matchAll(/`(changelog\/[^`]+)`/g)].map((m) => m[1]) : []);
    const badPtr = ptr || ARCHIVES.length ? [
      ...(ptr ? [] : ['line "Older entries:" missing']),
      ...[...named].filter((r) => !ARCHIVES.includes(r)).map((r) => `not an archive file: ${r}`),
      ...ARCHIVES.filter((r) => !named.has(r)).map((r) => `not named: ${r}`),
    ] : [];
    rec(badPtr.length === 0, file, 'pointer line to changelog/ names exactly the archive files', ptr ? badPtr.join('; ') : badPtr[0]);
    rec(['ecc', 'egm', 'claude-code-setup', 'evidence/usage-2026-12-04.md', 'local work-unit commits'].every((x) => all.includes(x)), file, 'names cleanup plugins, usage evidence and commit policy');
  }
}

// ---- CORE and skill files: only the phrases that must stay (they are not read as method files) ----
for (const file of Object.keys(PHRASES).filter((f) => f === 'CORE.md' || f.startsWith('skills/'))) {
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) { rec(false, file, 'exists'); continue; }
  const text = fs.readFileSync(p, 'utf8');
  const miss = PHRASES[file].filter((x) => !visible(text).includes(x));
  rec(miss.length === 0, file, 'decision phrases present', miss.join(' || '));
}

// ---- hooks/ and tools/ files: CRLF only and the scope scans ----
// Test files need fixture paths and addresses: they skip the two path scans and may use addresses at
// example.<one label>, a domain that reaches nobody. Every other scan applies to them unchanged.
const FIXTURE_EMAIL = /[A-Za-z0-9._%+-]+@(?!example\.[A-Za-z]{2,}(?![A-Za-z0-9-]|\.[A-Za-z0-9]))[A-Za-z0-9-]+\.[A-Za-z]{2,}/i;
const FILE_SCANS = SCANS.filter(([l]) => l !== 'agent home path');
const TEST_SCANS = FILE_SCANS.filter(([l]) => l !== 'drive-letter path' && l !== '/Users/ path').map(([l, re]) => [l, l === 'email' ? FIXTURE_EMAIL : re]);
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
for (const abs of ['hooks', 'tools'].flatMap((d) => walk(path.join(ROOT, d))).filter((p) => /\.(mjs|md|json)$/.test(p))) {
  const file = path.relative(ROOT, abs).split(path.sep).join('/');
  const text = fs.readFileSync(abs, 'utf8');
  const bareLF = /(^|[^\r])\n/.test(text);
  const bareCR = /\r(?!\n)/.test(text);
  rec(!bareLF && !bareCR && text.includes('\r\n'), file, 'CRLF only', bareLF ? 'bare LF found' : bareCR ? 'bare CR found' : '');
  const lines = text.split(/\r?\n/);
  for (const [label, re] of file.endsWith('.test.mjs') ? TEST_SCANS : FILE_SCANS) {
    const bad = lines.map((l, i) => [l, i + 1]).filter(([l]) => re.test(l)).map(([l, n]) => `L${n}: ${l.trim().slice(0, 50)}`);
    rec(bad.length === 0, file, `scope scan: ${label}`, bad.slice(0, 3).join(' || '));
  }
}

// ---- context limit: one number, on one line of method/runtime.md ----
// A threshold is a share of the context window, a count of tokens or a cap. The patterns read one line at a time and
// only digits, so a paraphrase (half the window) passes. Test files hold threshold sentences as fixtures.
const LIMIT_FILE = 'method/runtime.md';
const THRESHOLD = new RegExp([
  String.raw`\d{1,3}\s?(?:%|percent)\s+of\s+(?:(?:the|a|its|your)\s+)?(?:context|window)\b`,
  String.raw`\b(?:\d{2,4}\s?k|\d{1,3}(?:,\d{3})+|\d{5,7})\s+(?:context\s+)?tokens\b`,
  String.raw`\bcontext\b[^.|]{0,60}?\b\d{2,4}k\b`,
  String.raw`\bcapped at \d+\s?k\b`,
].join('|'), 'i');
const stray = [];
let limitLines = 0;
for (const abs of ['method', 'skills', 'catalog', 'checks'].flatMap((d) => walk(path.join(ROOT, d))).filter((p) => /\.(md|json|mjs|js|ts|tsx)$/.test(p) && !/\.test\.(mjs|js|ts|tsx)$/.test(p))) {
  const file = path.relative(ROOT, abs).split(path.sep).join('/');
  fs.readFileSync(abs, 'utf8').split(/\r?\n/).forEach((l, i) => {
    if (file === LIMIT_FILE && l.startsWith('Context limit:')) limitLines++;
    else if (THRESHOLD.test(l)) stray.push(`${file}:${i + 1}: ${l.trim().slice(0, 60)}`);
  });
}
rec(stray.length === 0, 'context limit', 'no context threshold outside the limit line', stray.slice(0, 3).join(' || '));
rec(limitLines === 1, LIMIT_FILE, 'exactly one "Context limit:" line', limitLines === 1 ? '' : `${limitLines} lines`);

// ---- the rules that ask a plan, a launch, an edit, a push, the close of a task, the worker report or a session for its proof ----
// Each one has its own table row in the README of its guard. While it does not ship in enforce, that README says in one of
// the fixed forms below that it records, and its row never says that it blocks; once it does, neither its row nor a
// paragraph that starts with Today says that it records. A row is read with the header of its table. A session rule also has
// its mode in the last cell of its row, and no cell of that row is empty.
const PROOF_RULES = [
  // entry of guards.json, its README, its rules (null: hooks/lib/hook-rules.json names them)
  ['approve-work', 'tools/approve-work/README.md', null],
  ['close-check', 'hooks/task-close-check/README.md', null],
  ['worker-report', 'hooks/worker-report/README.md', null],
  ['session-check', 'hooks/task-close-check/README.md', null],
  ['quota-guard', 'hooks/quota-guard/README.md', ['task-row', 'challenge', 'packet']],
  ['surface-guard', 'hooks/surface-guard/README.md', ['lane', 'main-code']],
  ['commit-guard', 'hooks/commit-guard/README.md', ['lane']],
  ['publish-guard', 'hooks/publish-guard/README.md', ['suite']],
];
const RECORDS = /\b(?:only (?:records|logs?)|records (?:first|an edit)|recorded when|log mode)\b/i;
const BLOCKS = /(?<!\b(?:not|never|would)[ -])\b(?:den(?:y|ies|ied)|block(?:s|ed)?|stop(?:s|ped)?|refus(?:e|es|ed|al))\b/i;
// A name in code ticks claims nothing, nor does the noun after it, as in a `kaizen-gate` block.
const claims = (body) => body.replace(/`[^`]*`(?: block\b)?/g, '');

// The table rows, list items and paragraphs of a README.
function units(text) {
  const found = [];
  let head = null, open = null;
  for (const l of visible(text).split(/\r?\n/)) {
    if (l.startsWith('|')) {
      open = null;
      if (head === null) head = l;
      else if (!/^\|[\s:|-]+$/.test(l)) found.push({ head, body: l });
      continue;
    }
    head = null;
    if (!l.trim()) open = null;
    else if (open && !/^(?:#|\s*(?:[-*]|\d+\.)\s)/.test(l)) open.body += ` ${l}`;
    else found.push(open = { head: '', body: l });
  }
  return found;
}

const readText = (file) => {
  try { return fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch { rec(false, file, 'readable'); return ''; }
};
const readJson = (file) => {
  try { return JSON.parse(readText(file)); } catch { rec(false, file, 'readable JSON'); return {}; }
};
const shipped = readJson('hooks/guards.default.json').guards ?? {};
const listed = readJson('hooks/lib/hook-rules.json');
for (const [entry, file, rules] of PROOF_RULES) {
  const found = units(readText(file));
  const names = rules ?? listed[entry] ?? [];
  if (!names.length) rec(false, file, `rules of ${entry} in hooks/lib/hook-rules.json`);
  for (const rule of names) {
    const tick = `\`${rule}\``;
    // A rule of a guard records first, so only its own entry counts; a listed rule with none takes the mode of the entry.
    const mode = shipped[entry]?.rules?.[rule] ?? (rules ? undefined : shipped[entry]?.mode) ?? 'log';
    const naming = found.filter((u) => u.body.includes(tick));
    const rows = naming.filter((u) => u.body.split('|')[1]?.trim() === tick);
    const records = (u) => RECORDS.test(claims(`${u.head} ${u.body}`));
    // Only a sentence with the word today claims what a rule does now: a wider rule trips true sentences about enforce mode.
    const blocksToday = (u) => u.body.split(/(?<=\.)\s+/).some((s) => s.includes(tick) && /\btoday\b/i.test(s) && BLOCKS.test(claims(s)));
    const cells = (u) => u.body.split('|').slice(1, -1).map((c) => c.trim());
    let miss = '';
    if (!rows.length) miss = 'has no row';
    else if (entry === 'session-check' && rows.some((u) => cells(u).includes('') || !cells(u).at(-1).startsWith(mode))) miss = `has an empty cell, or its last cell does not start with its mode, ${mode}`;
    else if (mode === 'enforce') {
      if (naming.some((u) => (rows.includes(u) || u.body.startsWith('Today')) && records(u))) miss = 'ships in enforce, and its README says that it only records';
    } else if (rows.some((u) => BLOCKS.test(claims(u.body))) || naming.some(blocksToday)) miss = 'only records, and its README says that it blocks';
    else if (!naming.some(records)) miss = 'only records, and its README does not say so';
    rec(!miss, file, `rule ${tick}`, miss);
  }
}

// The runtime method says of handoff and archive together that they only record: true while both ship in log mode.
const bothRecord = ['handoff', 'archive'].every((rule) => shipped['session-check']?.rules?.[rule] === 'log');
rec(visible(readText(LIMIT_FILE)).includes('Today both only record: nothing is printed') === bothRecord, LIMIT_FILE, 'says that handoff and archive only record while both ship in log mode, and only then');

console.log(out.join('\n'));
console.log(`catalog excluded/replaced names parsed: ${EXCL.size}; CORE triggers parsed: ${Object.keys(coreTrig).length}`);
console.log(fails === 0 ? 'METHOD OK' : `METHOD FAIL (${fails} failing checks)`);
process.exit(fails === 0 ? 0 : 1);
