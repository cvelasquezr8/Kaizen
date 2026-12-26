// Read-only check: review depth follows the risk tier in the method text.
// Usage: node checks/check-review-tiers.mjs [repoDir]
// Repo root: argument, else KAIZEN_ROOT, else the parent of this folder.
// RULES is a table of { file, rule, re | test, absent }. `re` is matched against each block (the wrapped
// lines of one paragraph or list item joined); `test` against each sentence. A rule passes when something
// matches (or, with `absent`, when nothing does). Add new policy cases to the table.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Every text that states how many auditors a task needs. Each must carry the tier rule.
export const TIER_FILES = [
  'CORE.md',
  'method/safety.md',
  'method/lanes.md',
  'method/planning.md',
  'method/execution.md',
  'method/judges.md',
  'skills/verification-before-completion/SKILL.md',
  'skills/table-tasks/SKILL.md',
  'skills/hub-worker/SKILL.md',
  'skills/judgment-day/SKILL.md',
  'skills/executing-plans/SKILL.md',
  'skills/requesting-code-review/SKILL.md',
  'templates/tasks.md',
  'catalog/tools.md',
  'catalog/skills.md',
  'catalog/plugins.md',
  'skills/backend-check/SKILL.md',
  'skills/frontend-check/SKILL.md',
  'skills/writing-plans/SKILL.md',
  'skills/systematic-debugging/SKILL.md',
];

// Method files holding sections moved out of fuller ones. They need no tier statement, but no text moved there may
// demand two auditors for every task or let a low task skip the validator.
const MOVED_FILES = ['method/risk.md', 'method/worker-brief.md', 'method/lessons.md', 'method/hidden-judge.md', 'method/watchdog.md'];

// A sentence that demands two auditors (or both reports) for every task. Naming a tier does not exempt it: it must be scoped to
// medium or high only, and never say every/each/all/any task, whatever, regardless, all three tiers, a normal flag or no high hit.
export const UNCONDITIONAL = /\b(?:two|both) (?:independent )?(?:auditors?|audits?|audit reports?|reports)\b|\bboth reports\b|No task is exempt from them|Second auditor at the end of every task|Two auditors reported/i;
const UNIVERSAL = /\b(?:every|each|all|any) (?:\w+ )?(?:tasks?|tiers?)\b|\bwhatever\b|\bregardless\b|\blow,? medium,? (?:or|and) high\b|\bnormal flag\b|\bno high hit\b/i;
// A sentence that names the low tier next to two auditors needs them for low tasks too.
// A low tier given the validator alone is scoped, not a demand of two auditors for low.
const lowNamed = (s) => /\blow\b/i.test(s) && !/\blow\b[^,;.]*\bvalidator alone\b/i.test(s);
export const isUnconditional = (s) => UNCONDITIONAL.test(s) && (!/\b(?:medium|high)\b/i.test(s) || UNIVERSAL.test(s) || lowNamed(s));
// A real tier statement: a sentence naming the risk tier together with a tier word or a pointer to the method.
export const isTierStatement = (s) => /risk tier/i.test(s) && /\b(?:low|medium|high)\b|method\/judges\.md|CORE\.md/i.test(s);
// A sentence about the low tier that lets it skip the validator or run no auditor.
export const lowSkips = (s) => /\blow\b/i.test(s)
  && /\b(?:no|without|skips?|skipping|zero) (?:the |an? )?(?:validator|auditors?|audits?|review)\b|\bvalidator (?:is )?(?:optional|skipped)\b/i.test(s);

// Blocks: the wrapped lines of one paragraph or list item joined into one line (a fenced line is its own block; headings are not blocks).
export function blocks(content) {
  const out = [];
  let cur = null;
  let fence = false;
  for (const raw of content) {
    const l = raw.trim();
    if (l.startsWith('```')) { fence = !fence; cur = null; continue; }
    if (!l) { cur = null; continue; }
    if (fence) { out.push(l); continue; }
    if (l.startsWith('#')) { cur = null; continue; }
    if (cur === null || /^(?:[-*] |\d+\. |\||>)/.test(l)) { cur = out.length; out.push(l); } else out[cur] += ` ${l}`;
  }
  return out;
}
// Sentences: blocks split at every ';' and at . ! ? before a capital letter or a backtick.
export const sentences = (content) => blocks(content).flatMap((b) => b.split(/(?<=[.!?])\s+(?=[A-Z`])|;\s*/));

// The high tier runs one critic by default. A sentence that asks for three reviews must name when they apply.
const THREE_REVIEWS = /\bthree[- ]lens (?:risk )?panel\b|\bthree (?:[\w-]+ ){0,3}(?:reviews?|reviewers|agents|subagents|auditors|validators|audits|reports|critics)\b|\bone lens each\b/i;
// They apply to a guard or parser diff, or when the plan's flag asks in its own words.
const THREE_WHEN = /\b(?:only when|when|if)\b[^.]*\bhooks\/|`risk high, three-agent panel`/i;
const THREE_ALWAYS = /\bnot only\b|\b(?:every|each|any|all) (?:[\w-]+ ){0,2}tasks?\b/i;
export const isOldPanel = (s) => THREE_REVIEWS.test(s) && (THREE_ALWAYS.test(s) || !THREE_WHEN.test(s));
// The plan score is advice. A sentence that makes 90 the approval bar states the old rule.
export const isOldBar = (s) => /\b90(?:\/100)?\s+(?:points )?or\s+(?:more|higher|above|better)\b|\bat least 90\b|\bbelow 90\b|\b(?:needs?|requires?)\s+90\b|\bapprov\w*(?:\s+only)?\s+(?:at|above|from|with)\s+90\b|\bapprov\w*\b[^.]*\b(?:if|when|once|unless)\b[^.]*\bscor(?:es?|ed|ing)\b[^.]*\b90\b|\bmust\s+score\s+90\b|\bbar\s+is\s+90\b/i.test(s);
// Every text that states the panel or the plan approval rule.
const RULE_FILES = [...TIER_FILES, 'method/risk.md', 'method/plan-judge.md', 'templates/plan.md', 'templates/plan-judge.md', 'agents/critic.md', 'catalog/agents.md'];

const POLICY = [
  ['low-validator-only', /\bLow\b[^\n]*validator alone/],
  ['medium-both', /\bMedium\b[^\n]*validator and Codex/],
  ['high-panel', /\bHigh\b[^\n]*one blind `critic`[^\n]*three lenses/],
  ['panel-three-agents', /three separate one-lens agents[^\n]*only when the diff touches a guard or the shell parser \(`hooks\/`, `hooks\/lib\/`\), or when the plan's risk flag asks for it \(`risk high, three-agent panel`\)/],
  ['panel-row', /records one `audit` ledger row for the panel round \(auditor `panel`\) with its reported, unique and confirmed counts/],
  ['no-tier-file', /no tier file[^\n]*medium, or high when its risk flag is high/i],
  ['correction-raises', /correction[^\n]*higher tier[^\n]*adds[^\n]*auditors/i],
];
// Which plans get the judge and how many rounds follow the plan tier (stated in the plan judge file and in the planning skill).
const PLAN = [
  ['plan-mixed-high', /high when any task's risk flag is high/],
  ['plan-skip-confirmed', /No plan judge when every task of the plan corrects a finding that a finding verifier already CONFIRMED/],
  ['plan-two-rescores', /At most 2 rescore rounds for either/],
  ['plan-approval', /Medium and high: approve when every hard gate of the plan lint passes, every cutting finding the finding verifier CONFIRMED is fixed and one recheck by a blind model that did not write the plan finds those fixes in place\./],
  ['plan-score-advice', /The score is advice, recorded each round: 90\/100 is what a plan is expected to reach, never the gate\./],
  ['plan-recheck-finding', /A new finding in that recheck goes to the verifier like any other and does not start another full round by itself\./],
  ['plan-skip-low', /or when the plan's risk tier is low/],
  ['plan-low-extension', /by the `tools\/risk-tier` extension rule \(package\.json, lock files, tsconfig\*\.json and other extensions are not low\)/],
  ['plan-judge-required', /Every medium or high plan gets the judge/],
];
// A plan sentence that lets a medium or high plan skip the judge, or gives a low plan more than one round.
const NEVER = /\b(?:never|cannot|must not)\b|^No (?:medium|high)\b/i;
const MEDIUM_SKIP = /\b(?:skip|skips|skipped|skipping|bypass(?:es|ed)?|without|waived?|exempt|optional)\b|\bdo(?:es)? not need\b|\bnot (?:required|needed|necessary)\b|\bneeds? no\b|\bno judge\b|\bonly when\b/i;
const LOW_MORE = /\b(?:two|2|three|3|four|4|several|more|extra|twice|rescored|up to \d)\b/i;
export const planSkips = (s) => !NEVER.test(s) && ((/\b(?:medium|high)\b/i.test(s) && /\bplans?\b/i.test(s) && /\bjudge\b/i.test(s) && MEDIUM_SKIP.test(s))
  || (/\blow\b/i.test(s) && /\bplans?\b|\bjudge\b|\brounds?\b/i.test(s) && LOW_MORE.test(s)));
const COMMAND = 'node "$KAIZEN_ROOT/tools/risk-tier/risk-tier.mjs" --repo <repo> --base <baseline> --head <commit> [--raise high]';
// A file that names the risk tier in a second sentence too pins its tier rule to its own one, so the other cannot stand in for it.
const OWN_TIER = {
  'skills/writing-plans/SKILL.md': (s) => isTierStatement(s) && /\btask closes with the review of its risk tier\b/i.test(s),
};

export const RULES = [
  // method/judges.md states the tiers in full; the policy rules below pin it.
  ...TIER_FILES.filter((file) => file !== 'method/judges.md').map((file) => ({ file, rule: 'tier-rule', test: OWN_TIER[file] ?? isTierStatement })),
  // The homes of the policy name what each tier runs.
  ...['CORE.md', 'skills/requesting-code-review/SKILL.md', 'skills/verification-before-completion/SKILL.md'].flatMap((file) => [
    { file, rule: 'tier-low', test: (s) => /\blow\b[^.]*\bvalidator\b[^.]*\balone\b/i.test(s) },
    { file, rule: 'tier-medium', test: (s) => /\bmedium\b[^.]*\b(?:Codex|second model)\b/i.test(s) },
  ]),
  // The tool still words its verdict from a score; its README must say that word approves nothing.
  { file: 'tools/plan-lint/README.md', rule: 'verdict-word-not-gate', re: /That word is not the approval rule: the score is advice/ },
  { file: 'skills/executing-plans/SKILL.md', rule: 'codex-tier-limit', test: (s) => /at medium and high, Codex\b/.test(s) },
  ...[...TIER_FILES, ...MOVED_FILES].map((file) => ({ file, rule: 'unconditional', absent: true, test: isUnconditional })),
  ...[...TIER_FILES, ...MOVED_FILES].map((file) => ({ file, rule: 'low-skips', absent: true, test: lowSkips })),
  ...RULE_FILES.map((file) => ({ file, rule: 'old-panel', absent: true, test: isOldPanel })),
  ...RULE_FILES.map((file) => ({ file, rule: 'old-plan-bar', absent: true, test: isOldBar })),
  ...POLICY.map(([rule, re]) => ({ file: 'method/judges.md', rule, re })),
  { file: 'method/risk.md', rule: 'panel-flag-form', re: /A plan that wants three separate lens agents writes its flag as `risk high, three-agent panel`/ },
  ...['method/plan-judge.md', 'skills/writing-plans/SKILL.md'].flatMap((file) => [
    ...PLAN.map(([rule, re]) => ({ file, rule, re })),
    { file, rule: 'plan-judge-skip', absent: true, test: planSkips },
  ]),
  { file: 'skills/requesting-code-review/SKILL.md', rule: 'tier-command', re: new RegExp(COMMAND.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) },
  { file: 'skills/requesting-code-review/SKILL.md', rule: 'no-grep-tier', re: /grep -Ei '\(auth\|login/, absent: true },
];

// Returns { lines, failedFiles, ok }; lines are the printable PASS/FAIL lines.
export function check(root) {
  const lines = [];
  const failed = new Set();
  const text = new Map();
  for (const file of new Set(RULES.map((r) => r.file))) {
    try {
      const content = fs.readFileSync(path.join(root, file), 'utf8').replace(/^﻿/, '').split('\n').map((l) => l.replace(/\r$/, ''));
      text.set(file, { blocks: blocks(content), sentences: sentences(content) });
    } catch { /* reported as missing */ }
  }
  for (const { file, rule, re, absent, test } of RULES) {
    const t = text.get(file);
    const hit = t !== undefined && (test ? t.sentences.some(test) : t.blocks.some((b) => re.test(b)));
    const ok = t !== undefined && hit !== Boolean(absent);
    lines.push(`${ok ? 'PASS' : 'FAIL'} ${file} | ${rule}${t === undefined ? ' | missing' : ''}`);
    if (!ok) failed.add(file);
  }
  return { lines, failedFiles: [...failed], ok: failed.size === 0 };
}

const isEntry = () => { try { return Boolean(process.argv[1]) && fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isEntry()) {
  const root = path.resolve(process.argv[2] || process.env.KAIZEN_ROOT || fileURLToPath(new URL('..', import.meta.url)));
  const { lines, failedFiles, ok } = check(root);
  console.log(lines.join('\n'));
  console.log(ok ? 'REVIEW TIERS OK' : `REVIEW TIERS FAIL (${failedFiles.join(', ')})`);
  process.exit(ok ? 0 : 1);
}
