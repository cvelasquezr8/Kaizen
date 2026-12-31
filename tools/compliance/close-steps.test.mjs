import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { MOST_READ, MOST_TIME, approvalCommand, approvalLines, approvedByShell, closeLines, closedByShell, closedBySession, closedPlaces, commandsOfItem, docsDue, hookLines, olderClose, passed, readingBudget, readsOnly, rowsWritten, runsOnBoardOf, unquotedPlans } from './close-steps.mjs';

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

// The reader of the rules `reports` and `memory-save`: the ids whose row a shell call writes to done.
const writes = (command, tool = 'Bash') => rowsWritten({ command, tool }).has('T1');
// A script file that the call writes and then runs on the board.
const script = (code) => `cat > x.mjs <<'EOF'\n${code}\nEOF\nnode x.mjs STATUS.md`;
// A script that rewrites the rows `pick` chooses.
const redate = (pick, change = "l.replace(/2026-01-01;/,'2026-01-01 09:29;')") => `node -e "const fs=require('fs');const P='STATUS.md';let t=fs.readFileSync(P,'utf8');t=t.split('\\n').map(l=>/^\\| T1 /.test(l)&&${pick}?${change}:l).join('\\n');fs.writeFileSync(P,t)"`;

test('a plain write: the done state, in the row of the task, in what the call writes into the board', () => {
  for (const command of [
    "sed -i '/^| T1 /s/in progress/done/' STATUS.md",
    'B="$I/STATUS.md"; sed -i \'s/| T1 Export | pending/| T1 Export | done/\' "$B"',
    "node -e \"const fs=require('fs');let c=fs.readFileSync('STATUS.md','utf8').split('|');if(c[0]==='T1'){c[1]='done'}fs.writeFileSync('STATUS.md',c.join('|'))\"",
    "node -e \"const fs=require('fs');fs.writeFileSync('STATUS.md',fs.readFileSync('STATUS.md','utf8').replace(/^(\\\\| T1 Export \\\\| )pending( \\\\|)/m,'$1done$2'))\"",
    'cat > "$T/close.mjs" <<\'EOF\'\nimport fs from \'fs\';\nconst rows = { T1: [\'done\'] };\nfs.writeFileSync(process.argv[2], rows.T1[0]);\nEOF\nnode "$T/close.mjs" STATUS.md',
    'node "$S/board.mjs" "$I/STATUS.md" T1 done',
    'cat > rows.json <<\'EOF\'\n[{"id":"T1","to":"done"}]\nEOF\nnode board.mjs STATUS.md rows.json',
    "python3 - <<'EOF'\np='STATUS.md'\ns=open(p).read().replace('| T1 | pending |','| T1 | done |')\nopen(p,'w').write(s)\nEOF",
    "wsl -d Ubuntu --exec sed -i '/| T1 /s/pending/done/' '/home/u/items/001 - Alpha/STATUS.md'",
    'wsl -d Ubuntu --exec bash -lc "cd /home/u && node board.mjs STATUS.md T1 done"',
    'git add STATUS.md && sed -i \'s/| T1 | pending/| T1 | done/\' STATUS.md && git commit -m "board"',
    redate('/\\| pending \\|/.test(l)', "l.replace(/\\| pending \\|/,'| done |')"),
    "perl -i -pe 's/(T1 .*)pending/$1done/' STATUS.md",
    "sed -i '/T1/s@pending@done@' STATUS.md",
    "wsl -d Ubuntu --exec sed -i '/T1/s@pending@done@' STATUS.md",
    "sed -i '/T1/s/pending/done/' STATUS.md",
    "sed -i '/^| T1 /s,pending,done,' STATUS.md",
    "sed -i -E 's/^(\\| T1 .*\\| )pending( \\|)/\\1done\\2/' STATUS.md",
    "sed -i -E 's/^(\\| T1 .*\\|) pending (\\|)/\\1 done \\2/' STATUS.md",
    "sed -i 's/^\\(| T1 .*| \\)pending |/\\1done |/' STATUS.md",
    "node -e \"const fs=require('fs');fs.writeFileSync('STATUS.md',fs.readFileSync('STATUS.md','utf8').replace(/(\\| T1 .*\\|) pending (\\|)/,'\\$1 done \\$2'))\"",
    "python3 - <<'EOF'\nimport re\np='STATUS.md'\nt=open(p).read()\nt=re.sub(r'(\\| T1 .*?\\| )pending( \\|)',r'\\g<1>done\\g<2>',t)\nopen(p,'w').write(t)\nEOF",
    "node -e \"const fs=require('fs'),path=require('path');fs.writeFileSync(path.join('items','STATUS.md'),fs.readFileSync('items/STATUS.md','utf8').replace('| T1 | pending |','| T1 | done |'))\"",
    "cd x && git commit -m a && node - <<'EOF'\nrequire('fs').writeFileSync('STATUS.md','| T1 | done |')\nEOF",
    // A mark before the id, other delimiters of a substitution and a write through several stages of a pipe.
    "echo '| **✅** T1 Export | done |' >> STATUS.md",
    "echo '| ** T1 Export | done |' >> STATUS.md",
    "sed -i '/T1/s#pending#done#' STATUS.md",
    "printf '%s\\n' '| T1 Export | done |' | cat | tee STATUS.md | tee copy.md",
  ]) assert.equal(writes(command), true, command);
  assert.equal(writes("$p = 'STATUS.md'; (Get-Content $p) -replace 'T1 Export . pending', 'T1 Export | done' | Set-Content $p", 'PowerShell'), true);
  // Each id has its own place in the call: that of the last command that writes it.
  assert.deepEqual([...rowsWritten({ command: 'node board.mjs STATUS.md T1 done; node board.mjs STATUS.md T2 done; ls', tool: 'Bash' })], [['T1', 0.25], ['T2', 0.5]]);
});

test('a plain write: a script counts only when the file it writes is the board, as far as the text says', () => {
  for (const code of [
    "const [board] = process.argv.slice(2);\nfs.writeFileSync(board, '| T1 | done |');",
    "const p = `${dir}/STATUS.md`;\nfs.writeFileSync(p, '| T1 | done |');",
    "const edit = (file, change) => fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));\nedit('STATUS.md', (t) => '| T1 | done |');",
    "const B = path.join(dir, 'STATUS.md');\nfunction put(file, text) { fs.writeFileSync(file, text); }\nput(B, '| T1 | done |');",
    "let p = `${dir}/STATUS.md`;\nfs.writeFileSync(p, '| T1 | done |');\np = 'notes';",
  ]) assert.equal(writes(script(code)), true, code);
  for (const code of [
    "const rows = fs.readFileSync('STATUS.md', 'utf8');\nfs.writeFileSync(out, '| T1 | done |');",
    "const table = path.join(here, 'OWNERS.tsv');\nconst rows = fs.readFileSync('STATUS.md', 'utf8');\nfs.writeFileSync(table, '| T1 | done |');",
    "const rows = readRows('STATUS.md');\nfor (const file of files) fs.writeFileSync(file, '| T1 | done |');",
    "const save = (file, text) => fs.writeFileSync(file, text);\nsave(report, fs.readFileSync('STATUS.md', 'utf8') + '| T1 | done |');",
  ]) assert.equal(writes(script(code)), false, code);
});

// Real closes that the reader does not see, as a missed close costs less than a wrong stop.
test('a plain write is not seen: a moved or piped file, a loop variable, a script known by no name, done over done', () => {
  for (const command of [
    'for t in T9 T1; do node "$B" "$I/STATUS.md" $t done; done',
    "node -e \"require('fs').writeFileSync('new.md','| T1 | done |')\" && mv new.md STATUS.md",
    "node -e \"require('fs').writeFileSync('new.md','| T1 | done |')\" && mv -f new.md STATUS.md 2>err.log",
    "sed 's/| T1 | pending/| T1 | done/' STATUS.md > t.md && mv t.md STATUS.md",
    "sed 's/| T1 | pending/| T1 | done/' STATUS.md | sponge STATUS.md",
    './board.mjs STATUS.md T1 done',
    'bash board.sh STATUS.md T1 done',
    redate('/\\| done \\|/.test(l)', "'| T1 | done |'"),
  ]) assert.equal(writes(command), false, command);
  assert.equal(writes("$p='C:/i/STATUS.md';$t=[IO.File]::ReadAllText($p).Replace('| T1 | pending |','| T1 | done |');[IO.File]::WriteAllText($p,$t)", 'PowerShell'), false);
});

test('a plain write: a mention, a read, another task, another state and another file write no row', () => {
  for (const command of [
    'grep T1 STATUS.md; node board.mjs STATUS.md T2 done',
    "echo 'T1 done' >> log.txt; node board.mjs STATUS.md T2 done",
    'node board.mjs STATUS.md T2 done "DONE after T1, which another session closed"',
    'node "$S/board.mjs" STATUS.md T2 done "T1"',
    "echo '- T1 is done, closed by another session' >> STATUS.md",
    "echo '- T1 done by another session' >> STATUS.md",
    "node - <<'EOF'\nconst fs=require('fs');let t=fs.readFileSync('STATUS.md','utf8');\nt=t.replace('| T2 Export | pending |','| T2 Export | done |');\nt+='- T1 was closed by another session, T2 now\\n';\nfs.writeFileSync('STATUS.md',t);\nEOF",
    "node -e \"const fs=require('fs');let t=fs.readFileSync('STATUS.md','utf8');t=t.replace('| T2 Export | pending | note |','| T2 Export | in progress | starts now: T1 is \\'done\\' |');fs.writeFileSync('STATUS.md',t)\"",
    "sed -i 's/| T2 Export, needs T1 | pending |/| T2 Export, needs T1 | done |/' STATUS.md",
    "node board.mjs STATUS.md T2 done && grep -n '| T1 ' STATUS.md",
    "git show HEAD:STATUS.md > /tmp/old/STATUS.md; grep -n '| T1 .*| done |' /tmp/old/STATUS.md",
    "cp STATUS.md /tmp/bak/STATUS.md && grep -n '| T1 .*| done |' STATUS.md",
    "sed -i '/^| T1 .*| done |/s/note/note 2/' STATUS.md",
    "node board.mjs STATUS.md T3 'in progress'; grep '| T1 ' STATUS.md",
    "sed -i '/^| T1 /,/^| T2 /{/^| T2 /s/pending/done/}' STATUS.md",
    "sed -i 's/| T1 Export | done/| T1 Export | pending/' STATUS.md",
    "sed -i 's/| T1 Export | done | old/| T1 Export | done | new/' STATUS.md",
    'grep "| T1 .*done" STATUS.md; cp STATUS.md /tmp/backup.md',
    'cp /tmp/b.md STATUS.md && echo "T1 done kept"',
    "node -e \"const fs=require('fs'); const s=fs.readFileSync(process.argv[1],'utf8'); fs.writeFileSync(process.argv[2], '| T1 | done |'+s)\" STATUS.md notes.md",
    'node show.mjs STATUS.md T1 done',
    "sed -i '/T1/ { /done/s/old/new/; }' STATUS.md",
    "sed -i '/T1/s/done/pending/' STATUS.md",
    "sed -i 's/| A4 Build | pending |/| A4 Build | done |/' T1-PLAN.md\necho '- the T1 row is closed' >> T1-PLAN.md\ncat > \"$S/h.mjs\" <<'EOF'\nimport fs from 'node:fs';\nconst f=process.argv[2];let t=fs.readFileSync(f,'utf8');\nt=t.replace('## To close T1','## T1 is closed');\nt=t.replace('| T1 lesson | pending |','| T1 lesson | done |');\nfs.writeFileSync(f,t);\nEOF\nnode \"$S/h.mjs\" handoffs/notes.md\ngit add STATUS.md T1-PLAN.md handoffs/notes.md && git commit -qm 'close'",
    'echo "- T1 done, see STATUS.md" >> TODO.md',
    "cat >> TODO.md <<'EOF'\n- STATUS.md: T1 done\nEOF",
    "cat > HANDOFF.md <<'EOF'\n| T1 | done |\nRun sed -i 's/pending/done/' STATUS.md\nEOF",
    'git commit -m "board: T1 done in STATUS.md"',
    'git add STATUS.md && git commit -qm "T1 done"',
    "git commit -F - <<'EOF'\nT1 done in STATUS.md\nEOF",
    "node -e \"require('fs').appendFileSync('TODO.md', '- T1 done, STATUS.md updated')\"",
    "node -e \"console.log(require('fs').readFileSync('STATUS.md','utf8').split('\\n').filter(l => l.startsWith('| T1 ') && l.includes('done')))\"",
    "node -e \"const fs=require('fs');const s=fs.readFileSync('STATUS.md','utf8');if(/T1 done/.test(s))fs.writeFileSync('notes.md',s)\"",
    "node -e \"const fs=require('fs');const out='log/TODO.md';fs.appendFileSync(out,'| T1 | done | in STATUS.md')\"",
    "node -e \"const fs=require('fs');let t=fs.readFileSync('STATUS.md','utf8').replace('| T1 | pending |','| T1 | in progress | T1 done once, opened again |');fs.writeFileSync('STATUS.md',t)\"",
    "sed -i 's/T1 first note/T1 is done note/' STATUS.md",
    "node -e \"const fs=require('fs');const d=fs.mkdtempSync('x');fs.writeFileSync(d+'/STATUS.md','| T1 | done |')\"",
    "sed -i 's/| T1 | pending/| T1 | done/' PLAN.md; cat STATUS.md",
    "node show.mjs STATUS.md | grep 'T1.*done'",
    'node run-validator.mjs STATUS.md T1 done',
    redate('/\\| done \\|/.test(l)'),
    redate('/\\| done \\|/i.exec(l)'),
    redate('l.match(/\\| done \\|/)'),
    redate('l.search(/\\| done \\|/)>0'),
    script("const rows = fs.readFileSync('STATUS.md', 'utf8');\nfs.writeFileSync(out, '| T1 | done |');"),
    script("const table = path.join(here, 'OWNERS.tsv');\nconst rows = fs.readFileSync('STATUS.md', 'utf8');\nfs.writeFileSync(table, '| T1 | done |');"),
    script("const rows = readRows('STATUS.md');\nfor (const file of files) fs.writeFileSync(file, '| T1 | done |');"),
    script("const save = (file, text) => fs.writeFileSync(file, text);\nsave(report, fs.readFileSync('STATUS.md', 'utf8') + '| T1 | done |');"),
    "cat > list.json <<'EOF'\n[{\"id\":\"T1\",\"to\":\"done\"}]\nEOF\nnode notes.mjs other.json; cat STATUS.md",
    "node -e \"const fs=require('fs');fs.writeFileSync('STATUS.md',fs.readFileSync('STATUS.md','utf8').replace('| T1 | pending |','| T1 | in progress |'))\" && git commit -m \"done\"",
    "node -e \"const fs=require('fs');fs.writeFileSync('STATUS.md',fs.readFileSync('STATUS.md','utf8').replace('| T1 | pending |','| T1 | in progress |'))\"\ncat >> TODO.md <<'EOF'\n| T1 | done |\nEOF",
    "node -e \"const fs=require('fs');const c=fs.readFileSync('STATUS.md','utf8').split('|');if(c[0]==='T1'&&c[1]==='done')c[2]='checked';fs.writeFileSync('STATUS.md',c.join('|'))\"",
    'cp STATUS.md board.bak; echo "T1 done"',
    'echo tee STATUS.md T1 done >> notes.log',
    "node - <<'EOF'\nconst fs=require('fs');const P='T1-PLAN.md';let p=fs.readFileSync(P,'utf8');p=p.replace('| T1 Build | pending |','| T1 Build | done |');fs.writeFileSync(P,p);\nlet s=fs.readFileSync('STATUS.md','utf8');s=s.replace('| T2 | pending |','| T2 | in progress |');fs.writeFileSync('STATUS.md',s);\nEOF",
  ]) assert.equal(writes(command), false, command);
});

const moment = (minutes) => Date.parse('2026-12-22T12:00:00Z') + minutes * 60_000;
const stamp = (minutes) => new Date(moment(minutes)).toISOString();
const closeRow = (minutes) => ({ kind: 'close', task: 'T1', time: stamp(minutes) });
const shellRun = (minutes, extra = {}) => ({ command: 'node board.mjs STATUS.md T1 done', tool: 'Bash', at: moment(minutes), pos: 4, line: 9, ...extra });
const places = (over) => closedPlaces({ ids: ['T1'], ledger: [closeRow(0), closeRow(60)], reopened: {}, runs: [], editedByOthers: () => false, start: moment(-60), ...over });
const claimed = (over) => places(over).has('T1');

test('one owner: a write counts from ten minutes before to ten minutes after the first close row, and the last one gives the place', () => {
  for (const [minutes, counts] of [[-11, false], [-10, true], [-9, true], [9, true], [10, true], [11, false]]) assert.equal(claimed({ runs: [shellRun(minutes)] }), counts, String(minutes));
  assert.deepEqual(places({ runs: [shellRun(9)] }).get('T1'), { place: 4.5, line: 9, minutes: 9 });
  assert.deepEqual(places({ runs: [shellRun(1), shellRun(2, { pos: 7, line: 12 })] }).get('T1'), { place: 7.5, line: 12, minutes: 2 });
  // No close row, one older than the session, and a call with no time: nothing is claimed.
  assert.equal(claimed({ runs: [shellRun(0)], ledger: [] }), false);
  assert.equal(claimed({ runs: [shellRun(6)], start: moment(5) }), false);
  assert.equal(claimed({ runs: [shellRun(0, { at: NaN })] }), false);
});

test('one owner: a second writer of the row in that time means no claim', () => {
  assert.equal(claimed({ runs: [shellRun(1, { foreign: true })] }), false);
  assert.equal(claimed({ runs: [shellRun(1, { foreign: true }), shellRun(2)] }), false);
  // A copied write outside the time is not the write of a second owner.
  assert.equal(claimed({ runs: [shellRun(11, { foreign: true }), shellRun(2)] }), true);
  assert.equal(claimed({ runs: [shellRun(-11, { foreign: true }), shellRun(-2)] }), true);
  const asked = [];
  assert.equal(claimed({ runs: [shellRun(2)], editedByOthers: (id, from, until) => asked.push([id, from, until]) > 0 }), false);
  assert.deepEqual(asked, [['T1', moment(-10), moment(10)]]);
});

test('one owner: of a task seen open again only the writes of the new delivery count', () => {
  const again = { ledger: [closeRow(0), { kind: 'baseline', time: stamp(35), open: {} }], reopened: { T1: stamp(30) } };
  assert.equal(claimed({ ...again, runs: [shellRun(2)] }), false);
  assert.equal(claimed({ ...again, runs: [shellRun(36)] }), true);
});

test('a call is of an item when it names that folder alone, or names none and runs inside it', () => {
  const root = path.resolve(path.sep, 'items');
  const item = (name) => ({ name, dir: path.join(root, name), real: path.join(root, name) });
  const [alpha, beta] = [item('001 - Alpha'), item('002 - Beta')];
  const kept = (command, cwd) => runsOnBoardOf([{ command, cwd }], alpha, [alpha.name, beta.name]).length === 1;
  const plain = 'node board.mjs STATUS.md T1 done';
  for (const [command, cwd] of [
    ['node board.mjs "001 - Alpha/STATUS.md" T1 done', beta.dir],
    ['node board.mjs 001\\ -\\ Alpha/STATUS.md T1 done', root],
    [plain, alpha.dir],
    [plain, path.join(alpha.dir, 'notes')],
  ]) assert.equal(kept(command, cwd), true, `${command} in ${cwd}`);
  for (const [command, cwd] of [
    // Two items in one call, and none.
    ["cat '001 - Alpha/STATUS.md'; sed -i '/T1/s/pending/done/' '002 - Beta/STATUS.md'", root],
    [plain, root],
    [plain, undefined],
    [plain, beta.dir],
    ['node board.mjs "002 - Beta/STATUS.md" T1 done', alpha.dir],
    ['node board.mjs TODO.md T1 done', alpha.dir],
    // A board named by an absolute path outside the folder is a copy.
    ["sed -i '/T1/s/pending/done/' /tmp/bak/STATUS.md", alpha.dir],
  ]) assert.equal(kept(command, cwd), false, `${command} in ${cwd}`);
});

// A hook that a command keeps busy is stopped by the harness, and every refusal of that Stop is lost.
test('no crafted command keeps a reader busy for a second', () => {
  const size = 64 * 1024;
  const fill = (head, unit, tail) => head + unit.repeat(Math.floor((size - head.length - tail.length) / unit.length)) + tail;
  const targets = Array.from({ length: 50 }, (_, i) => `writeFileSync(t${i}, 1);`).join('');
  const delimiters = Array.from({ length: 16000 }, (_, i) => `;s${String.fromCodePoint(0x2500 + i)}`).join('');
  const within = (name, read) => {
    const from = performance.now();
    read();
    const took = performance.now() - from;
    assert.ok(took < 1000, `${name}: ${Math.round(took)} ms`);
  };
  for (const [name, command] of Object.entries({
    'a long pipe into writers': fill('echo x', ' | tee STATUS.md', ''),
    'a mark of stars': fill("echo '|", '*', "' > STATUS.md"),
    'an id of digits in a row': fill("echo '| a", '1', "_' > STATUS.md"),
    'an id of digits as an argument': fill('node board.mjs STATUS.md a', '1', '_ done'),
    'blanks after function': fill(`node -e "${targets} function`, ' ', '// STATUS.md"'),
    'many delimiters': `sed -i "${delimiters}" STATUS.md`,
    'blanks in a written string': fill("node -e \"require('fs').writeFileSync('STATUS.md', '", ' ', "')\""),
  })) {
    assert.ok(command.length <= size, name);
    within(name, () => rowsWritten({ command, tool: 'Bash' }));
  }
  const quoted = `git ${'-c "a=b" '.repeat(28)}add STATUS.md # T1 done`;
  within('quoted options, the reader of the close steps', () => closedByShell([quoted], WORD));
  within('quoted options, the reader of the rules', () => rowsWritten({ command: quoted, tool: 'Bash' }));
});

const heredoc = (name, text) => `cat > ${name} <<'EOF'\n${text}\nEOF\n`;
const repeated = (unit, length) => unit.repeat(Math.floor(length / unit.length));
const upTo64K = (head, unit, tail = '') => head + repeated(unit, 64 * 1024 - head.length - tail.length) + tail;
const fifty = (each) => Array.from({ length: 50 }, (_, i) => each(i)).join('');
// Rows that name no id of their own, so that each stands for every key of the text.
const manyKeys = (nth) => upTo64K(`cat > STATUS.md <<'EOF'\n{${Array.from({ length: 6900 }, (_, i) => `a${i}`).join()},${nth},\n`, '|${|done|\n', 'EOF');

// The commands that run or name one written file many times, each with the rows it writes.
const MANY_USES = {
  'a script run on every line, fifty targets': [upTo64K(heredoc('x', `${fifty((i) => `writeFileSync(t${i},1);`)}// STATUS.md\n${repeated("a1='STATUS.md';", 30000)}`), 'node x\n'), []],
  'a script run on every line, fifty helpers': [upTo64K(heredoc('x', `${fifty((i) => `writeFileSync(t${i},1);(t${i})=>1;`)}${repeated('f(a)+', 30000)}`), 'node x\n', '# STATUS.md'), []],
  'data named many times by a script': [upTo64K(`${heredoc('x.mjs', "fs.writeFileSync('STATUS.md', t)")}${heredoc('d', repeated('| T1 | done |\n', 32000))}node x.mjs STATUS.md`, ' d'), ['T1']],
  'data named many times by a script known by name': [upTo64K(`${heredoc('d', repeated('| T1 | done |\n', 32000))}node board.mjs STATUS.md`, ' d'), ['T1']],
};

test('one written file, run or named many times in a call, keeps no reader busy for a second', () => {
  const slow = [];
  for (const [name, [command, ids]] of Object.entries(MANY_USES)) {
    assert.ok(command.length <= 64 * 1024, name);
    const from = performance.now();
    const rows = rowsWritten({ command, tool: 'Bash' });
    const took = Math.round(performance.now() - from);
    if (took >= 1000) slow.push(`${name}: ${took} ms`);
    assert.deepEqual([...rows.keys()], ids, name);
  }
  assert.deepEqual(slow, []);
});

test('rows that stand for every key of a text are read in one pass of its keys', () => {
  const from = performance.now();
  for (let nth = 0; nth < 20; nth += 1) assert.equal(rowsWritten({ command: manyKeys(nth), tool: 'Bash' }).size, 6900);
  const took = Math.round(performance.now() - from);
  assert.ok(took < 2000, `20 commands: ${took} ms`);
});

test('a written file is read once for all its uses and targets, so a call costs a few passes over its text', () => {
  for (const [name, [command]] of Object.entries(MANY_USES)) {
    const budget = readingBudget({ time: Infinity });
    rowsWritten({ command, tool: 'Bash' }, budget);
    // The fifty targets of one script are one pass each.
    assert.ok(budget.used < 60 * command.length, `${name}: ${budget.used} characters`);
  }
});

test('the reading budget counts the characters of every step and the time, and stays spent', () => {
  assert.equal(MOST_TIME, 2000);
  assert.ok(MOST_READ > 0);
  const characters = readingBudget({ characters: 100 });
  assert.equal(characters.take(60), true);
  assert.equal(characters.take(40), true);
  assert.deepEqual([characters.used, characters.spent], [100, false]);
  assert.equal(characters.take(1), false);
  assert.deepEqual([characters.take(0), characters.spent], [false, true]);
  assert.equal(readingBudget({ time: 0 }).take(1), false);
});

test('a call that the spent budget leaves read in part claims nothing', () => {
  const run = { command: 'node board.mjs STATUS.md T1 done; node board.mjs STATUS.md T2 done', tool: 'Bash' };
  const whole = readingBudget();
  assert.deepEqual([...rowsWritten(run, whole).keys()], ['T1', 'T2']);
  // Short of the last step alone, after the row of T1 was read, and of every step.
  for (const characters of [whole.used - 1, 1]) assert.equal(rowsWritten(run, readingBudget({ characters })).size, 0, String(characters));
});

test('with the budget spent the task at hand and the later ones are not claimed, as a later write or a second writer may be unread', () => {
  const ledger = [closeRow(0), { kind: 'close', task: 'T2', time: stamp(0) }];
  const second = (extra) => shellRun(2, { command: 'node board.mjs STATUS.md T1 done  ', pos: 7, ...extra });
  const two = [shellRun(1), second()];
  const whole = readingBudget();
  assert.equal(places({ ledger, runs: two, budget: whole }).get('T1').place, 7.5);
  assert.equal(places({ ledger, runs: two, budget: readingBudget({ characters: whole.used - 1 }) }).size, 0);
  // Equal commands are read once.
  const equal = readingBudget();
  places({ ledger, runs: Array.from({ length: 100 }, () => shellRun(1)), budget: equal });
  const one = readingBudget();
  places({ ledger, runs: [shellRun(1)], budget: one });
  assert.equal(equal.used, one.used);
  // A task read in full before the budget was spent stays claimed.
  const later = shellRun(2, { command: 'node board.mjs STATUS.md T2 done', pos: 7 });
  const of = (characters) => [...places({ ids: ['T1', 'T2'], ledger, runs: [shellRun(1)], budget: readingBudget({ characters }) }).keys()];
  const first = readingBudget();
  places({ ledger, runs: [shellRun(1)], budget: first });
  assert.deepEqual(of(first.used), ['T1']);
  assert.deepEqual([...places({ ids: ['T1', 'T2'], ledger, runs: [shellRun(1), later], budget: readingBudget({ characters: first.used }) }).keys()], []);
});

test('the runs of an item are not read past the budget', () => {
  const item = { name: '001 - Alpha', dir: path.resolve(path.sep, 'items', '001 - Alpha'), real: path.resolve(path.sep, 'items', '001 - Alpha') };
  const run = { command: 'node board.mjs STATUS.md T1 done', cwd: item.dir };
  assert.equal(runsOnBoardOf([run, run], item, [item.name]).length, 2);
  assert.equal(runsOnBoardOf([run, run], item, [item.name], readingBudget({ characters: run.command.length * 4 })).length, 1);
});

// The limit and the order of the steps: each case fails with its own line of the reader taken out.
test('a command of more than 64 KB is not read for a write', () => {
  const command = 'node board.mjs STATUS.md T1 done #';
  const long = (length) => command + 'x'.repeat(length - command.length);
  assert.equal(writes(long(64 * 1024)), true);
  assert.equal(writes(long(64 * 1024 + 1)), false);
});

test('the first state after a row is the state of that row, and a later cell that says done is none', () => {
  assert.equal(writes("echo '| T1 | pending | note | done |' >> STATUS.md"), false);
  assert.equal(writes("echo '| T1 | done | note | pending |' >> STATUS.md"), true);
});
