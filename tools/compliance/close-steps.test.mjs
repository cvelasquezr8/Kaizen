import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { approvalCommand, approvalLines, approvedByShell, closeLines, closedByShell, closedBySession, commandsOfItem, docsDue, hookLines, olderClose, passed, readsOnly, unquotedPlans } from './close-steps.mjs';

const WORD = /(?<![A-Za-z0-9_-])T1(?![A-Za-z0-9_-])/;

test('a command that only reads is told from one that may write', () => {
  const reading = [
    'grep -n "T1" STATUS.md',
    'rg T1 STATUS.md | head -5',
    "grep -nE 'T1|done' STATUS.md | sed -n 1,3p | awk '{print $1}' | wc -l",
    'cat STATUS.md\ntail -3 STATUS.md',
    'grep "a;b" STATUS.md && ls items | sort | cut -c1-9',
    'cd items && grep T1 STATUS.md',
  ];
  for (const command of reading) assert.equal(readsOnly(command), true, command);
  const writing = [
    'echo done > STATUS.md',
    'cat STATUS.md >> other.md',
    'cat x | tee STATUS.md',
    "sed -i 's/pending/done/' STATUS.md",
    "sed -E -i.bak 's/a/b/' STATUS.md",
    'sed --in-place s/a/b/ STATUS.md',
    'node board.mjs STATUS.md',
    'python3 board.py STATUS.md',
    'perl -pe s/a/b/ STATUS.md',
    'powershell -File board.ps1 STATUS.md',
    'Set-Content STATUS.md x',
    'cat x | Out-File STATUS.md',
    'cp next.md STATUS.md',
    'mv next.md STATUS.md',
    'git checkout STATUS.md',
    'grep -c x STATUS.md; rm STATUS.md',
    'cat "$(build STATUS.md)"',
    '',
  ];
  for (const command of writing) assert.equal(readsOnly(command), false, command);
});

test('a shell call closes a task when it may write the board and holds the id within 160 characters of done', () => {
  const closes = (command) => closedByShell([command], WORD);
  assert.equal(closes('node board.mjs STATUS.md T1 done'), true);
  assert.equal(closes('node board.mjs STATUS.md DONE T1'), true);
  assert.equal(closes(`node board.mjs STATUS.md T1${' '.repeat(160)}done`), true);
  assert.equal(closes(`node board.mjs STATUS.md T1${' '.repeat(161)}done`), false);
  assert.equal(closes(`node board.mjs STATUS.md done${' '.repeat(160)}T1`), true);
  assert.equal(closes(`node board.mjs STATUS.md done${' '.repeat(161)}T1`), false);
  // Any pair of the two words counts.
  assert.equal(closes(`node board.mjs STATUS.md T1${' x'.repeat(100)} T1 done`), true);
  assert.equal(closes('grep T1 STATUS.md | grep done'), false);
  assert.equal(closes('node metrics.mjs record ledger.jsonl T1 done'), false);
  assert.equal(closes('node board.mjs mySTATUS.md.bak T1 done'), false);
  assert.equal(closes('node board.mjs STATUS.md T1a done'), false);
  assert.equal(closes('node board.mjs STATUS.md T1 abandoned'), false);
  assert.equal(closedByShell([], WORD), false);
});

test('only a close row older than the start of the session is older', () => {
  const start = Date.parse('2026-01-02T00:00:00Z');
  const close = (time, task = 'T1') => ({ kind: 'close', time, task });
  assert.equal(olderClose([close('2026-01-01T23:59:59Z')], 'T1', start), true);
  assert.equal(olderClose([close('2026-01-02T00:00:00Z')], 'T1', start), false);
  assert.equal(olderClose([close('2026-01-01T00:00:00Z', 'T2'), { kind: 'task', time: '2026-01-01T00:00:00Z', task: 'T1' }], 'T1', start), false);
  assert.equal(olderClose([close('2026-01-01T00:00:00Z')], 'T1', undefined), false);
});

test('a validator trace needs a record and only PASS verdicts in the header of each', () => {
  const record = (verdict, output = '') => `run-validator: plan.md T1\nexit: 0\nverdict: ${verdict}\n--- output\n${output}`;
  assert.equal(passed([record('PASS')]), true);
  assert.equal(passed([record('PASS').replaceAll('\n', '\r\n')]), true);
  assert.equal(passed([]), false);
  assert.equal(passed([record('PASS'), record('FAIL')]), false);
  assert.equal(passed([record('COULD NOT RUN (bash not found)')]), false);
  assert.equal(passed([record('FAIL', 'verdict: PASS\n')]), false);
  assert.equal(passed(['verdict: PASSED\n--- output\n']), false);
});

test('docs are due for a feature or a migration, or when no row of the board is open', () => {
  const task = (type, id = 'T1') => ({ kind: 'task', task: id, type });
  assert.equal(docsDue(['done', 'pending'], [task('product feature')], 'T1'), true);
  assert.equal(docsDue(['done', 'pending'], [task('migration')], 'T1'), true);
  assert.equal(docsDue(['done', 'pending'], [task('bugfix'), task('migration', 'T2')], 'T1'), false);
  assert.equal(docsDue(['done', 'pending'], [], 'T1'), false);
  assert.equal(docsDue(['done', 'dropped'], [task('bugfix')], 'T1'), true);
});

test('hook texts give their close steps lines, after any prefix of the harness', () => {
  const texts = ['close steps: T1: docs: a\nclose steps: T1: table-tasks: b', 'Stop hook feedback:\n[node x.mjs]: refused.\r\nclose steps: T2: docs: c\r\n', '[node x.mjs]: close steps: T3: docs: d', 'nothing here'];
  assert.deepEqual(hookLines(texts), ['close steps: T1: docs: a', 'close steps: T1: table-tasks: b', 'close steps: T2: docs: c', 'close steps: T3: docs: d']);
});

const TOOL = path.join(path.sep, 'k', 'run-validator.mjs');
const ITEM = path.join(path.sep, 'items', '001 - Alpha');
const RUN = (id) => `close steps: ${id}: run-validator: its validator is not recorded as passed, so run node '/k/run-validator.mjs' '/items/001 - Alpha' '${id}'`;
const VERIFY = (ids) => `close steps: ${ids}: verification-before-completion: use the skill verification-before-completion before you call the work done.`;
const TABLE = (ids) => `close steps: ${ids}: table-tasks: use the skill table-tasks to show the task table of the item.`;
const DOCS = (ids) => `close steps: ${ids}: docs: use the skill docs to write the technical and the business document of the topic.`;
const task = (id, fields = {}) => ({ id, dir: ITEM, validate: true, docs: true, ...fields });
const lines = (tasks, { used = [], said = [] } = {}) => closeLines({ tasks, tool: TOOL, used: new Set(used), said });

test('one run-validator line per task, then each skill once with the tasks that made it due, in a fixed order', () => {
  assert.deepEqual(lines([task('T1', { docs: false }), task('T2')]), [RUN('T1'), RUN('T2'), VERIFY('T1, T2'), TABLE('T1, T2'), DOCS('T2')]);
  assert.deepEqual(lines([task('T1', { validate: false, docs: false })]), [VERIFY('T1'), TABLE('T1')]);
  assert.deepEqual(lines([task('T1', { validate: false }), task('T1', { validate: false })]), [VERIFY('T1'), TABLE('T1'), DOCS('T1')]);
  assert.deepEqual(lines([]), []);
});

test('a step with its trace or already said is not named; a skill said for one task stays said', () => {
  assert.deepEqual(lines([task('T1')], { used: ['verification-before-completion', 'docs'] }), [RUN('T1'), TABLE('T1')]);
  assert.deepEqual(lines([task('T2')], { said: [RUN('T1'), VERIFY('T1'), TABLE('T1'), DOCS('T1')] }), [RUN('T2')]);
  assert.deepEqual(lines([task('T1')], { said: [RUN('T1'), VERIFY('T1'), TABLE('T1'), DOCS('T1')] }), []);
});

test('a folder or a tool path a shell acts on gets no command, only the name to fix', () => {
  const [line] = lines([task('T1', { dir: path.join(path.sep, 'items', '002 - A & B') })]);
  assert.match(line, /^close steps: T1: run-validator: no command is printed, first fix the name in '.*002 - A \\x26 B', which holds a character a shell reads$/);
  assert.doesNotMatch(line, /run node/);
});

const HERE = path.resolve(path.sep, 'work').replaceAll('\\', '/');
const at = (command) => ({ command, cwd: HERE });
const written = (command) => unquotedPlans([at(command)]).map((p) => p.written);

test('the plan of an estimate recorded without --quote is the argument after estimate, as the shell passed it', () => {
  const named = [
    ['node tools/metrics/metrics.mjs estimate plan.md --record items --task T1 --type tool', 'plan.md'],
    ["node '/k/tools/metrics/metrics.mjs' estimate 'a b/plan.md' --record items", 'a b/plan.md'],
    ['cd x && node "C:\\Kaizen\\tools\\metrics\\metrics.mjs" estimate "D:\\a b\\plan.md" --record items 2>&1 | tail -1', 'D:\\a b\\plan.md'],
    ['& "C:\\Program Files\\nodejs\\node.exe" metrics.mjs estimate plan.md --record items', 'plan.md'],
    ['KAIZEN_ROOT=/k node $KAIZEN_ROOT/tools/metrics/metrics.mjs estimate plan.md --record items', 'plan.md'],
    ['node metrics.mjs estimate plan.md \\\n  --record items --task T1', 'plan.md'],
    ['node metrics.mjs estimate plan.md `\n  --record items', 'plan.md'],
    ['out=$(node metrics.mjs estimate plan.md --record items)', 'plan.md'],
    ['node metrics.mjs estimate plan.md --record items # record it', 'plan.md'],
    // The `&` of a redirection ends no command.
    ['node metrics.mjs estimate plan.md 2>&1 --record items', 'plan.md'],
    ["echo it\\'s; node metrics.mjs estimate plan.md --record items", 'plan.md'],
    ['cat <<EOF > note.md\nit is done\nEOF\nnode metrics.mjs estimate plan.md --record items', 'plan.md'],
  ];
  for (const [command, plan] of named) assert.deepEqual(written(command), [plan], command);
  const silent = [
    'node metrics.mjs estimate plan.md',
    'node metrics.mjs estimate plan.md --header',
    'node metrics.mjs estimate plan.md --record items --quote "go"',
    'node metrics.mjs estimate plan.md --record items 2>&1 --quote go',
    "node metrics.mjs estimate plan.md --quote 'go; now' --record items",
    'node metrics.mjs record items task task=T1',
    'node other-metrics.mjs estimate plan.md --record items',
    'grep -n "node metrics.mjs estimate plan.md --record items" notes.md',
    "echo 'node metrics.mjs estimate plan.md --record items'",
    '# node metrics.mjs estimate plan.md --record items',
    "cat > brief.md <<'EOF'\nnode metrics.mjs estimate plan.md --record items\nEOF",
    "$brief = @'\nit's: node metrics.mjs estimate plan.md --record items\n'@",
    'vim metrics.mjs estimate plan.md --record items',
    'node metrics.mjs estimate --record items plan.md',
  ];
  for (const command of silent) assert.deepEqual(written(command), [], command);
});

test('only a call of approve-work add is an approval by shell', () => {
  assert.equal(approvedByShell(["node '/k/tools/approve-work/approve-work.mjs' add --repo . --plan p --quote go"]), true);
  assert.equal(approvedByShell(['cd x && node approve-work.mjs add --repo . --plan p --quote go']), true);
  for (const command of ['node approve-work.mjs list', 'node approve-work.mjs remove --repo . --branch b', 'grep add approve-work.mjs', 'cat approve-work.mjs add']) {
    assert.equal(approvedByShell([command]), false, command);
  }
  assert.equal(approvedByShell([]), false);
});

const APPROVE = path.join(path.sep, 'k', 'approve-work.mjs');
const APPROVAL = (name, plan = name) => `close steps: ${name}: approve-work: the approval of this plan is not recorded; for a plan that commits to a repository run node '/k/approve-work.mjs' add --repo '<folder that takes the commits>' --plan '${plan}' --quote '<the words of the owner>'; a plan that commits to no repository needs none.`;
const UNCHECKED = (name) => `close steps: ${name}: approve-work: the approval of this plan could not be checked; for a plan that commits to a repository run node '/k/approve-work.mjs' add --repo '<folder that takes the commits>' --plan '<path of the plan>' --quote '<the words of the owner>'; a plan that commits to no repository needs none.`;
const approvals = (commands, { entries = [], said = [] } = {}) => approvalLines({ plans: unquotedPlans(commands.map(at)), entries, tool: APPROVE, said });
const estimate = (plan) => `node metrics.mjs estimate ${plan} --record items`;

test('a plan with no entry gets one line, named by its absolute path, once', () => {
  const plan = `${HERE}/plan.md`;
  assert.deepEqual(approvals([estimate('plan.md'), estimate(plan), estimate('sub/../plan.md')]), [APPROVAL(plan)]);
  assert.deepEqual(approvals([estimate('plan.md')], { said: [APPROVAL(plan)] }), []);
  assert.deepEqual(approvals([estimate('plan.md'), estimate('b.md')], { said: [APPROVAL(plan)] }), [APPROVAL(`${HERE}/b.md`)]);
  // An entry holds the plan as a relative or an absolute path, with either separator.
  for (const entry of [plan, 'plan.md', './plan.md', plan.replaceAll('/', path.sep)]) assert.deepEqual(approvals([estimate('plan.md')], { entries: [{ plan: entry }] }), [], entry);
  for (const entry of ['other.md', 'The plan', undefined, 7]) assert.equal(approvals([estimate('plan.md')], { entries: [{ plan: entry }] }).length, 1, String(entry));
});

test('a drive letter path is compared without letter case, in the form of either shell', { skip: process.platform !== 'win32' }, () => {
  assert.deepEqual(approvals([estimate('C:/Work/Plan.md')], { entries: [{ plan: 'c:\\work\\plan.md' }] }), []);
  assert.deepEqual(approvals([estimate('/c/Work/plan.md')], { entries: [{ plan: 'C:/work/plan.md' }] }), []);
  assert.deepEqual(approvals([estimate('/c/Work/plan.md')]), [APPROVAL('C:/Work/plan.md')]);
});

test('a plan path with a variable or a glob is named as written, gets no path in its command and matches no entry', () => {
  for (const plan of ['$PLAN', '"$DIR/plan.md"', 'plans/*.md', 'plan-?.md', '~/plan.md']) {
    const text = plan.replaceAll('"', '');
    assert.deepEqual(approvals([estimate(plan)], { entries: [{ plan: text }] }), [UNCHECKED(text)], plan);
  }
});

test('a value a shell acts on is never part of the approval command', () => {
  const unsafe = `${HERE}/a & b/plan.md`;
  const [line] = approvals([estimate("'a & b/plan.md'")]);
  assert.equal(line, APPROVAL(`'${HERE}/a \\x26 b/plan.md'`, '<path of the plan>'), unsafe);
  assert.equal(approvalCommand(path.join(path.sep, 'a & b', 'approve-work.mjs'), 'plan.md'), undefined);
  const [noTool] = approvalLines({ plans: unquotedPlans([at(estimate('plan.md'))]), entries: [], tool: path.join(path.sep, 'a & b', 'approve-work.mjs'), said: [] });
  assert.match(noTool, /: approve-work: the approval of this plan is not recorded; no command is printed, first fix the name in '\/a \\x26 b\/approve-work\.mjs', which holds a character a shell reads; a plan that commits to no repository needs none\.$/);
  assert.equal(approvalCommand(APPROVE, '/p.md', 'Ubuntu'), "node '/k/approve-work.mjs' add --repo '<folder that takes the commits>' --wsl 'Ubuntu' --plan '/p.md' --quote '<the words of the owner>'");
});

test('closer mode: the session closed the task when it wrote the row to done and no close row is older than it', () => {
  const start = Date.parse('2026-12-22T12:00:00Z');
  const close = (time) => ({ kind: 'close', task: 'T1', time });
  const of = (over) => closedBySession({ id: 'T1', word: WORD, ledger: [], start, turned: new Set(), commands: [], ...over });
  assert.equal(of({ turned: new Set(['T1']) }), true);
  assert.equal(of({ commands: ['node board.mjs STATUS.md T1 done'] }), true);
  assert.equal(of({ commands: ['grep -n T1 STATUS.md done'] }), false);
  assert.equal(of({ turned: new Set(['T2']) }), false);
  assert.equal(of({ turned: new Set(['T1']), ledger: [close('2026-12-21T12:00:00Z')] }), false);
  assert.equal(of({ turned: new Set(['T1']), ledger: [close('2026-12-23T12:00:00Z')] }), true);
  // With no start time the write alone counts.
  assert.equal(of({ turned: new Set(['T1']), ledger: [close('2026-12-21T12:00:00Z')], start: undefined }), true);
});

test('closing call: a plain read is told from a write behind cd, a loop, a discarded stream or quoted text', () => {
  const reading = [
    'cd items && grep T1 STATUS.md',
    'pushd items; rg T1 STATUS.md; popd',
    'grep "T1 .*done" STATUS.md 2>/dev/null',
    'grep T1 STATUS.md 2>&1 | head',
    'grep T1 STATUS.md >/dev/null; grep x STATUS.md &>/dev/null; grep x STATUS.md 1>&2; grep x STATUS.md > /dev/null',
    'for t in T1 T2; do grep "$t " STATUS.md; done',
    'while true; do tail -1 STATUS.md; done',
    'if grep -q T1 STATUS.md; then echo yes; else printf no; fi',
    'set -e; export LANG=C; FILE=STATUS.md; X="a b"; true; cat $FILE',
    "grep -E 'T1.*git.*done' STATUS.md",
    'grep -c "a > b; node x" STATUS.md',
    "grep -n 'sed -i' STATUS.md",
    "grep x STATUS.md # don't node it",
    'Set-Location items; Get-Content STATUS.md | Select-String "T1.*done" | Select-Object -First 5',
    'get-content STATUS.md 2>$null | select-string T1 >$null',
  ];
  for (const command of reading) assert.equal(readsOnly(command), true, command);
  const writing = [
    'grep "$(build STATUS.md)" STATUS.md',
    'grep "`date`" STATUS.md',
    'grep x STATUS.md >/dev/nullx',
    'grep x STATUS.md 2>errors.txt',
    'grep x STATUS.md >&2log',
    'for t in T1; do node board.mjs STATUS.md $t done; done',
    'if true; then rm STATUS.md; fi',
    'X=1 rm STATUS.md',
    "grep x STATUS.md # don't\nrm STATUS.md # that's it",
    "echo it\\'s; rm STATUS.md; echo \\'",
    "grep 'x STATUS.md",
  ];
  for (const command of writing) assert.equal(readsOnly(command), false, command);
});

test('closing call: the keyword done that ends a loop is no state of a row', () => {
  const closes = (command) => closedByShell([command], WORD);
  for (const command of [
    'for t in T1; do node metrics.mjs record . tdd task=$t; done; head STATUS.md',
    'for t in T1\ndo\n  node x.mjs STATUS.md $t\ndone',
    'for t in T1; do node x.mjs STATUS.md $t & done',
  ]) assert.equal(closes(command), false, command);
  for (const command of [
    'for t in T1; do node board.mjs STATUS.md $t done; done',
    "cat <<'EOF' >> STATUS.md\nT1\ndone\nEOF",
    "@'\nT1\ndone\n'@ | Set-Content STATUS.md",
    'node board.mjs STATUS.md T1 \\\ndone',
    'node board.mjs STATUS.md T1 \\\r\ndone',
    "printf 'x;done' >> STATUS.md # T1",
  ]) assert.equal(closes(command), true, command);
});

test('closing call: a command closes tasks of the item it names, else of the item whose folder it runs in', () => {
  const root = path.resolve(path.sep, 'items');
  const item = (name) => ({ name, dir: path.join(root, name), real: path.join(root, name) });
  const [alpha, beta] = [item('001 - Alpha'), item('002 - Beta')];
  const names = [alpha.name, beta.name, '003 - Gamma'];
  const kept = (command, cwd) => commandsOfItem([{ command, cwd }], alpha, [alpha, beta], names).length === 1;
  const plain = 'node board.mjs STATUS.md T1 done';
  for (const [command, cwd] of [
    ['node board.mjs "001 - Alpha/STATUS.md" T1 done', beta.dir],
    ['node board.mjs "001 - Alpha/STATUS.md" "002 - Beta/STATUS.md" T1 done', root],
    [plain, alpha.dir],
    [plain, path.join(alpha.dir, 'notes')],
    [plain, root],
    [plain, undefined],
  ]) assert.equal(kept(command, cwd), true, `${command} in ${cwd}`);
  for (const [command, cwd] of [
    ['node board.mjs "002 - Beta/STATUS.md" T1 done', alpha.dir],
    ['node board.mjs "003 - Gamma/STATUS.md" T1 done', root],
    [plain, beta.dir],
    [plain, path.join(beta.dir, 'notes')],
  ]) assert.equal(kept(command, cwd), false, `${command} in ${cwd}`);
  assert.deepEqual(commandsOfItem([{ command: plain, cwd: alpha.dir }, { command: 'x', cwd: beta.dir }], alpha, [alpha, beta], names), [plain]);
});

test('closing call: a command that only prints its arguments runs neither an approval nor an estimate', () => {
  for (const printer of ['echo', 'printf', 'Write-Output', 'Write-Host', 'if true; then echo']) {
    assert.equal(approvedByShell([`${printer} node approve-work.mjs add --repo . --plan p --quote go`]), false, printer);
    assert.deepEqual(written(`${printer} node metrics.mjs estimate plan.md --record items`), [], printer);
  }
  assert.equal(approvedByShell(['echo start; node approve-work.mjs add --repo . --plan p --quote go']), true);
  assert.deepEqual(written(`echo start | node metrics.mjs estimate plan.md --record items`), ['plan.md']);
});

test('closing call: a relative plan after a change of folder cannot be compared, and the line says so', () => {
  const entries = [{ plan: `${HERE}/plan.md` }];
  for (const move of ['cd child && ', 'pushd child; ', 'Set-Location child; ', '(cd child && ', 'if true; then cd child; fi; ']) {
    assert.deepEqual(approvals([`${move}${estimate('plan.md')}`], { entries }), [UNCHECKED('plan.md')], move);
  }
  // An absolute plan is compared as before, and a change of folder after the run changes nothing.
  assert.deepEqual(approvals([`cd child && ${estimate(`${HERE}/plan.md`)}`], { entries }), []);
  assert.deepEqual(approvals([`${estimate('plan.md')} && cd child`], { entries }), []);
});

test('closing call: one plan in two spellings of a drive path is named once', { skip: process.platform !== 'win32' }, () => {
  const first = approvals([estimate('C:/Work/Plan.md'), estimate('C:/work/plan.md')]);
  assert.deepEqual(first, [APPROVAL('C:/Work/Plan.md')]);
  assert.deepEqual(approvals([estimate('c:/work/PLAN.md')], { said: first }), []);
});
