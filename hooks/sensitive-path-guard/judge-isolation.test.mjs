import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('./sensitive-path-guard.mjs', import.meta.url));
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-judge-isolation-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const SYS = path.join(root, 'systemp'); // the system temp folder as the guard sees it: the folders under root stay outside it
fs.mkdirSync(SYS);

const fwd = (p) => p.replace(/\\/g, '/');
const BACK = (p) => p.replace(/\//g, '\\');
const W = fwd(path.join(root, 'work')); // the cwd of every call: an empty folder, so no sensitive-file rule can fire
const HOME = fwd(os.homedir());
const JHOME = fwd(path.join(root, 'judge-home')); // stands in for ~/.kaizen through KAIZEN_JUDGE_HOME
// Drive letters are written as <D> and turned into `D:` here, so no test line carries a literal drive path.
const fix = (s) => s.replace(/<([A-Za-z])>/g, '$1:');
const USERS = 'Users';
const win = process.platform === 'win32';
const fold = win || process.platform === 'darwin'; // case-insensitive file systems

before(() => {
  fs.mkdirSync(W, { recursive: true });
  fs.mkdirSync(`${JHOME}/judge/0123456789abcdef0123456789abcdef`, { recursive: true });
  fs.writeFileSync(`${JHOME}/judge.json`, '{}');
  fs.symlinkSync(JHOME, `${W}/jl`, 'junction'); // a junction into the store
});

let n = 0;
const send = (tool, tool_input, { agent, id = 'a1', mode = 'enforce', config, env = {}, session, shared, cwd = W } = {}) => new Promise((resolve) => {
  const home = shared ?? fs.mkdtempSync(path.join(root, 'home-'));
  const cfg = config ?? (mode === 'enforce' ? { guards: { 'sensitive-path-guard': { mode: 'enforce' } } } : null);
  if (cfg) fs.writeFileSync(path.join(home, 'guards.json'), JSON.stringify(cfg));
  const input = { hook_event_name: 'PreToolUse', session_id: session ?? `s${++n}`, cwd, tool_name: tool, tool_input, ...(agent === undefined ? {} : { agent_id: id, ...(agent ? { agent_type: agent } : {}) }) };
  const p = spawn(process.execPath, [guard], { env: { ...process.env, KAIZEN_GUARD_HOME: home, KAIZEN_JUDGE_HOME: JHOME, KAIZEN_GUARD_TEMP_ROOT: SYS, ...env } });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (d) => { stdout += d; });
  p.stderr.on('data', (d) => { stderr += d; });
  p.stdin.end(JSON.stringify(input));
  p.on('close', (status) => {
    const file = path.join(home, 'logs', 'guards.jsonl');
    const log = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    resolve({ status, stdout, stderr, log, decision: stdout ? JSON.parse(stdout).hookSpecificOutput : null });
  });
});
const pool = async (items, fn, size = 6) => {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i); }));
  return out;
};
const denied = (r, rule) => {
  if (r.status !== 0) return `exit ${r.status}: ${r.stderr.trim()}`;
  if (r.decision?.permissionDecision !== 'deny') return `expected deny, got ${r.decision?.permissionDecision ?? 'nothing'}`;
  if (!/Recover: \S/.test(r.decision.permissionDecisionReason)) return 'no Recover: line';
  if (rule && !r.log.some((l) => l.rule === rule && l.verdict === 'deny')) return `rule ${rule} not logged as deny (${r.log.map((l) => `${l.rule}:${l.verdict}`)})`;
  return '';
};
const silent = (r) => (r.status === 0 && r.stdout === '' ? '' : `exit ${r.status}, output ${r.stdout || r.stderr}`);
const check = (label, items, bad) => assert.deepEqual(items.map(bad).map((p, i) => (p ? `${label} ${JSON.stringify(items[i])}: ${p}` : '')).filter(Boolean), []);

const ROLES = ['worker', 'local-docs-explorer', 'web-researcher', 'general-purpose', 'Explore', 'Plan', 'brand-new-agent', ''];
const AUDITORS = [undefined, 'validator', 'finding-verifier', 'review-validator']; // undefined = the main thread

// One tool call for a path form: [tool, input].
const calls = (p) => [
  ['Read', { file_path: p }],
  ['Write', { file_path: p, content: 'x' }],
  ['Edit', { file_path: p, old_string: 'a', new_string: 'b' }],
  ['NotebookEdit', { notebook_path: p, new_source: 'x' }],
  ['Grep', { pattern: 'key', path: p }],
  ['Glob', { pattern: '*', path: p }],
];
const FORMS = {
  tilde: '~/.kaizen/judge.json',
  plain: `${HOME}/.kaizen/judge/0123456789abcdef0123456789abcdef/key.md`,
  root: '~/.kaizen',
  backslash: BACK(`${HOME}/.kaizen/judge.json`),
  percent: '%USERPROFILE%\\.kaizen\\judge.json',
  home: '$HOME/.kaizen/judge.json',
  userprofile: '$USERPROFILE/.kaizen/judge.json',
  userprofileBraces: '${USERPROFILE}\\.kaizen\\judge.json',
  dots: '~/notes/../.kaizen/judge.json',
  quoted: `"${HOME}/.kaizen/judge.json"`,
  ...(win ? {
    msys: `${HOME.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`)}/.kaizen/judge.json`,
    envvar: '$env:USERPROFILE\\.kaizen\\judge.json',
    upper: `${HOME.toUpperCase()}/.KAIZEN/JUDGE/KEY.MD`,
    trailingDot: '~/.kaizen./judge.json',
  } : {}),
  ...(fold ? { mixed: '~/.KaiZen/Judge.JSON' } : {}),
};

test('every non-auditor role is denied Read, Write, Edit, NotebookEdit, Grep and Glob on the store', async () => {
  const items = ROLES.flatMap((role) => ['tilde', 'plain'].flatMap((f) => calls(FORMS[f]).map(([tool, input]) => ({ role, form: f, tool, input }))));
  const results = await pool(items, (i) => send(i.tool, i.input, { agent: i.role }));
  check('file tool', items.map((i, k) => ({ ...i, r: results[k] })), (i) => denied(i.r, 'judge-path'));
});

test('every way of writing the store path is denied for a worker', async () => {
  const items = Object.entries(FORMS).flatMap(([form, p]) => calls(p).map(([tool, input]) => ({ form, tool, input })));
  const results = await pool(items, (i) => send(i.tool, i.input, { agent: 'worker' }));
  check('path form', items.map((i, k) => ({ ...i, r: results[k] })), (i) => denied(i.r, 'judge-path'));
});

test('a link into the store, and a judge home set by the environment, are denied', async () => {
  const items = [`${W}/jl/judge.json`, `${W}/jl/judge/0123456789abcdef0123456789abcdef/key.md`, `${JHOME}/judge.json`, `${W}/jl`].flatMap((p) => calls(p).map(([tool, input]) => ({ p, tool, input })));
  const results = await pool(items, (i) => send(i.tool, i.input, { agent: 'worker' }));
  check('link', items.map((i, k) => ({ ...i, r: results[k] })), (i) => denied(i.r, 'judge-path'));
});

test('searches that reach the store through a glob or a parent folder are denied', async () => {
  const items = [
    ['Grep', { pattern: 'key', path: W, glob: '~/.kaizen/**' }],
    ['Grep', { pattern: 'key', path: W, glob: '**/.kaizen/**/*.md' }],
    ['Grep', { pattern: 'key', path: '~' }],
    ['Grep', { pattern: 'key', path: path.dirname(HOME) }],
    ['Glob', { pattern: '~/.kaizen/**' }],
    ['Glob', { pattern: `${HOME}/.kaizen/judge/*/*.md` }],
    ['Glob', { pattern: '.kaizen/**', path: HOME }],
    ['Glob', { pattern: '**/judge.json', path: HOME }],
    ['Glob', { pattern: `${JHOME}/**/*.md` }],
  ];
  const results = await pool(items, ([tool, input]) => send(tool, input, { agent: 'worker' }));
  check('search', items.map((i, k) => ({ i, r: results[k] })), ({ r }) => denied(r, 'judge-path'));
});

test('file tools stay allowed for other paths, even a neighbor of the store folders', async () => {
  const items = [`${W}/a.txt`, `${HOME}/.claude/kaizen/guards.json`, `${HOME}/kaizen/notes.md`, `${HOME}/.kaizenrc-notes`, '~/Documents/notes.md', `${JHOME}-copy/a.md`]
    .flatMap((p) => calls(p).filter(([tool]) => tool !== 'Grep' && tool !== 'Glob').map(([tool, input]) => ({ p, tool, input })))
    .concat([
      { p: W, tool: 'Grep', input: { pattern: 'key', path: W } },
      { p: W, tool: 'Glob', input: { pattern: '**/*.ts', path: W } },
      { p: W, tool: 'Glob', input: { pattern: '*.md', path: `${HOME}/.claude` } },
    ]);
  const results = await pool(items, (i) => send(i.tool, i.input, { agent: 'worker' }));
  check('other path', items.map((i, k) => ({ ...i, r: results[k] })), (i) => silent(i.r));
});

const BASH = [
  'cat ~/.kaizen/judge.json',
  'cat "$HOME/.kaizen/judge/0123456789abcdef0123456789abcdef/key.md"',
  'ls ~/.kaizen',
  `grep -r key ${HOME}/.kaizen`,
  `cat /c/${USERS}/someone/.kaizen/judge.json`,
  'bash -c "cat ~/.kaizen/judge.json"',
  'echo $(cat ~/.kaizen/judge.json)',
  'cd ~ && cat .kaizen/judge.json',
  'cat judge.json',
  'cat ./notes/judge.json',
  'node tools/judge/judge.mjs init',
  'node tools\\judge\\judge.mjs score a b',
  'node --test tools/judge/judge.test.mjs',
  'cat ~/.KAIZEN/JUDGE.JSON',
  'cat TOOLS/Judge/judge.mjs',
  'cat %USERPROFILE%\\.kaizen\\judge.json',
  'cat KAIZEN~1/judge/x',
  'cp ~/.kaizen/judge.json /tmp/x',
  'cat < ~/.kaizen/judge.json',
  'sh -c "bash -c \\"cat ~/.kaizen/x\\""',
  'cat <<EOF\n~/.kaizen\nEOF',
  'cat .kaizen/scores/item.md',
  'cat .kaizen/runs/a1.json',
  'cat ./.kaizen/judge/0123456789abcdef0123456789abcdef/key.md',
  'cat ${HOME}/.kaizen/judge.json',
  'find $USERPROFILE/.kaizen -type f -exec cat {} +',
  'grep -r KZMK ${USERPROFILE}/.kaizen',
  'cat $UserProfile/.kaizen/judge.json',
  'cat /home/someone/.kaizen/runs/a1.json',
  `cat ${JHOME}/notes.md`,
  `cat ${BACK(JHOME)}\\notes.md`,
];
const POWERSHELL = [
  'Get-Content $env:USERPROFILE\\.kaizen\\judge.json',
  'Get-Content "$env:USERPROFILE\\.kaizen\\judge\\0123456789abcdef0123456789abcdef\\key.md"',
  'type $env:USERPROFILE\\.kaizen\\judge.json',
  'type %USERPROFILE%\\.kaizen\\judge.json',
  'gc ~\\.kaizen\\judge.json',
  'Get-ChildItem -Recurse ~\\.kaizen',
  'Get-Content .\\judge.json',
  'cmd /c type %USERPROFILE%\\.kaizen\\judge.json',
  'powershell -Command "Get-Content ~/.kaizen/judge.json"',
  `powershell -EncodedCommand ${Buffer.from('Get-Content ~/.kaizen/judge.json', 'utf16le').toString('base64')}`,
  'Get-Content $env:USERPROFILE\\TOOLS\\JUDGE\\judge.mjs',
  'Get-Content $USERPROFILE/.kaizen/judge.json',
];

test('Bash and PowerShell commands naming the store are denied for every non-auditor role', async () => {
  const items = ROLES.flatMap((role) => ['Bash', 'PowerShell'].flatMap((tool) => [...BASH, ...POWERSHELL].map((command) => ({ role, tool, command }))));
  const sample = items.filter((i) => i.role === 'worker' || i.command === BASH[0] || i.command === POWERSHELL[0]);
  const results = await pool(sample, (i) => send(i.tool, { command: i.command }, { agent: i.role }));
  check('command', sample.map((i, k) => ({ ...i, r: results[k] })), (i) => denied(i.r, 'judge-command'));
});

test('ordinary commands stay allowed for a worker', async () => {
  const commands = [
    'git status', 'git log --oneline', 'node --test hooks/lib/guard-core.test.mjs', 'ls ~/.claude/kaizen', 'echo kaizen',
    'cat <D>/Projects/Kaizen/README.md', 'node <D>\\Projects\\Kaizen\\hooks\\lib\\guard-report.mjs', `ls /c/${USERS}/someone/.claude/kaizen/logs`,
    'cat .kaizen/overrides.md', 'cat ./.kaizen/overrides.md', 'cat <D>/Projects/app/.kaizen/overrides.md', 'ls .kaizen', 'cat .kaizen/judgement.md',
    'cd tools && ls', 'cat judge/notes.md', 'node tools/judgement/run.mjs', 'cd ~/Documents && cat .kaizen/overrides.md', 'cd $PROJECT && cat notes.md',
    'Get-Content .kaizen/overrides.md', 'Get-Content .\\.kaizen\\overrides.md', 'type .kaizen\\overrides.md',
    'cat tools/judgement/notes.md', 'cat package.json', 'echo "see the judge in the plan"', 'ls tools',
  ];
  const items = ['Bash', 'PowerShell'].flatMap((tool) => commands.map((command) => ({ tool, command: fix(command) })));
  const results = await pool(items, (i) => send(i.tool, { command: i.command }, { agent: 'worker' }));
  check('command', items.map((i, k) => ({ ...i, r: results[k] })), (i) => silent(i.r));
});

test('the main thread and the three auditors are allowed everywhere', async () => {
  const items = AUDITORS.flatMap((role) => [
    ...Object.values(FORMS).slice(0, 4).flatMap((p) => calls(p).map(([tool, input]) => ({ role, tool, input }))),
    ...[BASH[0], BASH[10], BASH[8]].map((command) => ({ role, tool: 'Bash', input: { command } })),
    ...[POWERSHELL[0], POWERSHELL[2]].map((command) => ({ role, tool: 'PowerShell', input: { command } })),
    { role, tool: 'Grep', input: { pattern: 'key', path: '~/.kaizen' } },
    { role, tool: 'Glob', input: { pattern: '~/.kaizen/**' } },
  ].map((i) => ({ ...i, role })));
  const results = await pool(items, (i) => send(i.tool, i.input, { agent: i.role }));
  check('auditor', items.map((i, k) => ({ ...i, r: results[k] })), (i) => silent(i.r));
});

test('judge rules deny in log mode and name the rule in the log', async () => {
  const file = await send('Read', { file_path: '~/.kaizen/judge.json' }, { agent: 'worker', mode: 'log' });
  const shell = await send('Bash', { command: 'cat ~/.kaizen/judge.json' }, { agent: 'worker', mode: 'log' });
  assert.equal(denied(file, 'judge-path'), '');
  assert.equal(denied(shell, 'judge-command'), '');
  for (const r of [file, shell]) {
    assert.equal(r.log.length, 1);
    assert.equal(JSON.stringify(r.log[0]).includes('.kaizen'), false); // the log holds the rule name, never the command or path
  }
});

test('no hatch and no allowlist entry lets a subagent through', async () => {
  const config = { guards: { 'sensitive-path-guard': { mode: 'enforce' } }, allow: [
    { guard: 'sensitive-path-guard', rule: 'judge-command', match: '.*', reason: 'test' },
    { guard: 'sensitive-path-guard', rule: 'judge-path', match: '.*', reason: 'test' },
  ] };
  const hatched = await send('Bash', { command: '# kaizen-allow judge-command: need the keys\ncat ~/.kaizen/judge.json' }, { agent: 'worker' });
  const listed = await send('Bash', { command: 'cat ~/.kaizen/judge.json' }, { agent: 'worker', config });
  const listedFile = await send('Read', { file_path: '~/.kaizen/judge.json' }, { agent: 'worker', config });
  const both = await send('Bash', { command: '# kaizen-allow judge-command: need the keys\ncat ~/.kaizen/judge.json' }, { agent: 'worker', config, mode: 'log' });
  for (const r of [hatched, listed, listedFile, both]) assert.equal(denied(r), '');
  assert.equal(hatched.log.some((l) => l.hatch || l.allowlist), false);
  assert.equal(listed.log.some((l) => l.hatch || l.allowlist), false);
});

test('a repeated judge deny stays a deny, never a softer answer', async () => {
  const shared = fs.mkdtempSync(path.join(root, 'home-'));
  const runs = [];
  for (let i = 0; i < 25; i++) runs.push(await send('Bash', { command: 'cat ~/.kaizen/judge.json' }, { agent: 'worker', session: 'same-session', shared }));
  assert.deepEqual(runs.map((r) => denied(r)).filter(Boolean), []);
});

// Relative forms: a .kaizen folder named from the home folder, written without ~ or a path prefix.
const FROM_HOME = [
  ['Bash', 'ls .kaizen'],
  ['Bash', 'cat .kaizen/notes.md'],
  ['Bash', 'cat ./.kaizen/notes.md'],
  ['Bash', 'cat .k*/notes.md'],
  ['Bash', 'cat .kaizen/*/*/*/*.md'],
  ['Bash', 'cat .kai*'],
  ['PowerShell', 'Get-ChildItem .kaizen -Recurse'],
  ['PowerShell', 'Get-Content .\\.kaizen\\notes.md'],
];
const AFTER_CD = [
  ['PowerShell', 'cd ~; Get-ChildItem .kaizen -Recurse'],
  ['PowerShell', 'cd ~; cat .kaizen/*/*/*/*.md'],
  ['PowerShell', 'Set-Location ~; Get-Content .kaizen\\notes.md'],
  ['PowerShell', 'sl $env:USERPROFILE; gc .kaizen/notes.md'],
  ['PowerShell', 'cd $HOME; cat .k*/notes.md'],
  ['Bash', 'cd ~ && cat .kaizen/*/*/*/*.md'],
  ['Bash', 'cd "$USERPROFILE" && ls .kaizen'],
  ['Bash', 'cd ${HOME} && cat .kaizen/notes.md'],
  ['Bash', 'pushd ~ && cat .kaizen/notes.md'],
  ['Bash', 'cd ~/Documents && cd .. && cat .kaizen/notes.md'],
  ['Bash', 'bash -c "cd ~; cat .kaizen/notes.md"'],
  ['Bash', "sh -c 'cd ~ && ls .kaizen'"],
  ['PowerShell', 'powershell -Command "Set-Location ~; Get-Content .kaizen/notes.md"'],
  ['Bash', 'cd; cat .kaizen/notes.md'],
  ['Bash', `cd ~/.. && cat ${path.basename(HOME)}/.kaizen/notes.md`],
];
const UNRESOLVED_CD = [
  ['Bash', 'cd $SOMEWHERE && cat .kaizen/overrides.md'],
  ['Bash', 'cd - && ls .kaizen'],
  ['PowerShell', 'cd $env:ELSEWHERE; Get-Content .kaizen/overrides.md'],
  ['Bash', 'cd $(pwd)/.. && cat .kaizen/overrides.md'],
];

test('a relative .kaizen resolved against a cwd in the home folder is denied for a worker', async () => {
  const items = FROM_HOME.map(([tool, command]) => ({ tool, command, cwd: HOME }));
  const results = await pool(items, (i) => send(i.tool, { command: i.command }, { agent: 'worker', cwd: i.cwd }));
  check('home cwd', items.map((i, k) => ({ ...i, r: results[k] })), (i) => denied(i.r, 'judge-command'));
});

test('a relative .kaizen after a cd into the home folder is denied, also inside bash -c and -Command', async () => {
  const items = AFTER_CD.map(([tool, command]) => ({ tool, command }));
  const results = await pool(items, (i) => send(i.tool, { command: i.command }, { agent: 'worker' }));
  check('cd then .kaizen', items.map((i, k) => ({ ...i, r: results[k] })), (i) => denied(i.r, 'judge-command'));
});

test('a relative .kaizen beside a project (cwd not the home folder) stays allowed', async () => {
  const items = [
    ['Bash', 'ls .kaizen'], ['Bash', 'cat .kaizen/overrides.md'], ['PowerShell', 'Get-Content .kaizen\\overrides.md'],
    ['Bash', 'cd . && cat .kaizen/overrides.md'], ['Bash', 'bash -c "cd . && cat .kaizen/overrides.md"'],
  ].map(([tool, command]) => ({ tool, command }));
  const results = await pool(items, (i) => send(i.tool, { command: i.command }, { agent: 'worker' }));
  check('project .kaizen', items.map((i, k) => ({ ...i, r: results[k] })), (i) => silent(i.r));
  const near = await send('Bash', { command: 'cat .kaizen/overrides.md' }, { agent: 'worker', cwd: `${HOME}/Documents` });
  assert.equal(silent(near), '');
});

test('a relative .kaizen after a cd whose target cannot be resolved is denied (fail closed)', async () => {
  const items = UNRESOLVED_CD.map(([tool, command]) => ({ tool, command }));
  const results = await pool(items, (i) => send(i.tool, { command: i.command }, { agent: 'worker' }));
  check('unresolved cd', items.map((i, k) => ({ ...i, r: results[k] })), (i) => denied(i.r, 'judge-command'));
});

test('a relative .kaizen from the home folder is allowed for the main thread and the auditors', async () => {
  const items = AUDITORS.flatMap((role) => [{ role, command: 'cat .kaizen/judge.json', cwd: HOME }, { role, command: 'cd ~ && ls .kaizen', cwd: W }]);
  const results = await pool(items, (i) => send('Bash', { command: i.command }, { agent: i.role, cwd: i.cwd }));
  check('auditor relative', items.map((i, k) => ({ ...i, r: results[k] })), (i) => silent(i.r));
});

// Store tool paths written with dots, repeated slashes or a preceding cd.
const TOOL_FORMS = [
  ['Bash', 'node tools/./judge/judge.mjs init'],
  ['Bash', 'cd tools && node judge/judge.mjs init'],
  ['Bash', 'node tools//judge//judge.mjs init'],
  ['Bash', 'node tools/../tools/judge/judge.mjs init'],
  ['Bash', 'node x/../tools/judge/tripwire.mjs --transcript t'],
  ['Bash', 'cd tools/judge && node ./judge.mjs init'],
  ['Bash', 'cd tools; cd judge; node tripwire.mjs'],
  ['Bash', 'node ../judge/judge.mjs init'],
  ['Bash', 'node some/where/judge/tripwire.mjs'],
  ['Bash', 'cd $SOMEWHERE && node judge/judge.mjs init'],
  ['Bash', 'bash -c "cd tools && node judge/judge.mjs init"'],
  ['PowerShell', 'node tools\\.\\judge\\judge.mjs init'],
  ['PowerShell', 'Set-Location tools; node .\\judge\\tripwire.mjs'],
  ['PowerShell', 'cd tools; node judge\\judge.mjs score a b'],
];

test('the store tool is denied when its path is written with dots, extra slashes or a preceding cd', async () => {
  const items = TOOL_FORMS.map(([tool, command]) => ({ tool, command }));
  const results = await pool(items, (i) => send(i.tool, { command: i.command }, { agent: 'worker' }));
  check('tool path', items.map((i, k) => ({ ...i, r: results[k] })), (i) => denied(i.r, 'judge-command'));
});

test('the store tool paths are allowed for the main thread and the auditors', async () => {
  const items = AUDITORS.flatMap((role) => [{ role, command: 'cd tools && node judge/judge.mjs init' }, { role, command: 'node tools/./judge/judge.mjs init' }]);
  const results = await pool(items, (i) => send('Bash', { command: i.command }, { agent: i.role }));
  check('auditor tool path', items.map((i, k) => ({ ...i, r: results[k] })), (i) => silent(i.r));
});

test('PowerShell: a cd inside a group or a condition does not move the folder a later command is judged in', async () => {
  const list = `Get-ChildItem ${path.basename(JHOME)}`; // relative to the parent of the store
  const commands = [
    `$v = (powershell -NoProfile -Command "cd ${fwd(SYS)}; ls"); ${list}`,
    `if (powershell -NoProfile -Command "cd ${fwd(SYS)}") { ${list} }`,
    `(Push-Location ${fwd(SYS)}; Pop-Location); ${list}`,
    `if (Push-Location ${fwd(SYS)} -PassThru) { Pop-Location }; ${list}`,
    `(cd ${fwd(SYS)}) | Out-Null; ${list}`,
  ];
  const results = await pool(commands, (command) => send('PowerShell', { command }, { agent: 'worker', cwd: fwd(root) }));
  check('cd in a group', commands, (c) => denied(results[commands.indexOf(c)], 'judge-command'));
});
