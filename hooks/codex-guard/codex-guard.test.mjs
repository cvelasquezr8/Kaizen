import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('./codex-guard.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-codex-guard-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// No guards.json in the home: the guard runs in log mode, so a deny here proves the rule is critical.
let n = 0;
function send(command, { tool = 'Bash', agent, env = {}, raw } = {}) {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const input = raw ?? JSON.stringify({ hook_event_name: 'PreToolUse', session_id: `s${++n}`, tool_name: tool, tool_input: { command }, ...(agent ? { agent_id: 'a1', agent_type: agent } : {}) });
  const r = spawnSync(process.execPath, [guard], { input, encoding: 'utf8', env: { ...process.env, KAIZEN_GUARD_HOME: home, ...env } });
  const file = path.join(home, 'logs', 'guards.jsonl');
  const log = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { ...r, log, decision: r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null };
}

// Drive letters are built from pieces so this source holds no drive-letter path.
const C = 'C' + ':';
const D = 'D' + ':';
const BRIEF = 'audit the secret brief text';
const DENY = [
  [`codex exec -s read-only "${BRIEF}"`], [`codex e "${BRIEF}"`], ['codex'], [`codex "${BRIEF}"`], [`codex -m gpt -c k=v exec "${BRIEF}"`],
  [`PATH="$NP" codex exec ${BRIEF} < /dev/null`], [`env A=1 codex exec ${BRIEF}`], [`bash -c "codex exec ${BRIEF}"`], [`${C}/tools/codex.exe exec ${BRIEF}`],
  ['codex review'], ['codex resume'], ['codex fork'], ['codex --model=gpt exec x'], ['codex --enable feat exec x'], ['codex --some-new-flag'],
  ['codex frobnicate'], [`echo hi; codex exec ${BRIEF}`], [`codex exec "${BRIEF}"`, { tool: 'PowerShell' }], [`codex exec "${BRIEF}"`, { agent: 'worker' }],
  [`# kaizen-allow codex-direct: x\ncodex exec ${BRIEF}`],
];

test('deny corpus: a direct codex run is denied in every mode, with the wrapper path in the reason and never the brief', () => {
  const bad = [];
  for (const [cmd, opts] of DENY) {
    const r = send(cmd, opts);
    const reason = r.decision?.permissionDecisionReason ?? '';
    const problem = r.status !== 0 ? `exit ${r.status}: ${r.stderr.trim()}`
      : r.decision?.permissionDecision !== 'deny' ? `expected deny, got ${r.decision?.permissionDecision ?? 'nothing'}`
        : !reason.includes('codex-audit.mjs') ? 'no wrapper path'
          : !/Recover: \S/.test(reason) ? 'no Recover: line'
            : !/bash: .*\/dev\/null; PowerShell: .*\$null/.test(reason) ? 'stdin advice is not valid in both shells'
            : reason.includes('secret brief') ? 'the brief is echoed'
              : !r.log.some((l) => l.rule === 'codex-direct' && l.verdict === 'deny') ? 'not logged as a deny' : '';
    if (problem) bad.push(`${cmd.split('\n').at(-1)} -> ${problem}`);
  }
  assert.deepEqual(bad, []);
});

const ALLOW = [
  `node ${D}/k/tools/codex-audit/codex-audit.mjs -s read-only "x" < /dev/null`, 'codex --version', 'codex -h', 'codex -V', 'codex login', 'CODEX_HOME=/x codex login',
  'codex mcp list', 'codex -c k=v login', 'codex --profile p logout', 'echo codex exec', 'grep -r "codex exec" .', 'git commit -m "codex exec docs"', 'npm test',
];

test('allow corpus: wrapper, info flags, management commands and text that only mentions codex pass with no output', () => {
  const bad = ALLOW.map((c) => [c, send(c)]).filter(([, r]) => r.status !== 0 || r.stdout !== '').map(([c, r]) => `${c} -> exit ${r.status}, output ${r.stdout || r.stderr}`);
  assert.deepEqual(bad, []);
});

const verdicts = (cmds, opts) => cmds.map((c) => { const r = send(c, opts); return r.status !== 0 ? `exit ${r.status}` : r.decision?.permissionDecision ?? 'allow'; });
const denied = (cmds, opts) => assert.deepEqual(verdicts(cmds, opts).map((v, i) => `${cmds[i]} -> ${v}`), cmds.map((c) => `${c} -> deny`));
const allowed = (cmds, opts) => assert.deepEqual(verdicts(cmds, opts).map((v, i) => `${cmds[i]} -> ${v}`), cmds.map((c) => `${c} -> allow`));

test('[A] a package runner that starts codex is denied (npx, pnpx, bunx, pnpm dlx, yarn dlx), runner options skipped', () => {
  denied(['npx -y @openai/codex exec x', 'npx --yes codex@latest exec x', 'pnpm dlx @openai/codex exec x', 'yarn dlx codex "fix it"', 'bunx @openai/codex@1.2 review',
    'pnpx codex', 'npx -p some-pkg -y @openai/codex exec x', 'npx --no-install codex']);
  allowed(['npx -y @openai/codex login', 'npx @openai/codex --version', 'npx prettier --write .', 'pnpm dlx cowsay hi', 'pnpm install', 'npx -y codex-audit-tool x']);
});

test('[B] node running the codex script is denied; the wrapper and other scripts are not', () => {
  denied(['node /a/@openai/codex/bin/run.js exec x', `node ${D}/x/codex.js exec x`, 'node --no-warnings /x/codex.mjs "do it"', 'node /x/codex exec x']);
  denied([`node ${D}\\x\\codex.js exec x`, `node ${D}\\a\\@openai\\codex\\bin\\run.js exec x`], { tool: 'PowerShell' });
  allowed(['node /x/codex.js login', 'node /x/codex.js --version', 'node /x/tools/codex-audit/codex-audit.mjs -s read-only x', 'node build.js exec x']);
});

test('[C] codex.ps1 and codex.js count as codex', () => {
  denied(['codex.ps1 exec x'], { tool: 'PowerShell' });
  denied(['codex.js exec x', './codex.ps1 "prompt"']);
  allowed(['codex.ps1 login'], { tool: 'PowerShell' });
});

test('[D] a command the parser cannot read is denied when it mentions codex, and ignored when it does not', () => {
  denied(['env -- codex exec "a"', 'sudo codex exec x', 'ssh host "codex exec x"', 'xargs codex exec', 'env -- codex.exe exec x']);
  allowed([`env -- node ${D}/k/tools/codex-audit/codex-audit.mjs -s read-only x`, 'sudo ls /root', 'ssh host uptime', 'sudo codex-audit-tool x']);
});

test('[D2] whenever the parser cannot read part of the command the whole text is checked: auditor=codex, --auditor=codex and codex-audit are not codex', () => {
  allowed(['sudo ls; echo auditor=codex', 'timeout 60 node tools/metrics/metrics.mjs --auditor=codex', 'xargs echo auditor=codex', 'sudo codex-audit x', 'timeout 5 node m.mjs --auditor=codex']);
  denied(['sudo codex exec x', 'env -- codex exec x', 'xargs codex', 'ssh host codex exec x', 'nohup -x codex', 'sudo npx -y @openai/codex exec x', 'sudo codex@1.2 exec x']);
});

test('[D3] fail closed wins: a codex mention in text next to a command the parser cannot read is denied (known false deny)', () => {
  denied(['sudo ls; git commit -m "fix codex exec flags"', 'ssh host "echo codex"']);
});

test('[D4] the text check also covers a parse that gave up without marking a command (nesting past the depth limit, an undecodable -EncodedCommand)', () => {
  const nest = (inner, levels = 6) => { let c = inner; for (let i = 0; i < levels; i++) c = 'bash -c ' + JSON.stringify(c); return c; };
  denied([nest('codex exec x'), nest('echo hi; codex exec x'), nest('sudo /tools/codex.exe exec x'), 'sudo ls; ' + nest('codex exec x'), 'timeout 60 make; ' + nest('codex exec x', 5)]);
  allowed([nest('echo auditor=codex'), nest('node codex-audit.mjs x'), nest('echo hi')]);
  denied(['powershell -EncodedCommand zz codex'], { tool: 'PowerShell' });
  allowed(['powershell -EncodedCommand zz auditor=codex', 'powershell -EncodedCommand zz codex-audit'], { tool: 'PowerShell' });
});

test('[D5] codex built or reached through a substitution, a variable, a pipe or a nested unreadable wrapper is denied', () => {
  denied(['$(which codex) exec x', 'X=codex; $X exec x', 'export X=codex; sudo $X exec', '"$(command -v codex)" exec x', '`which codex` exec x', 'sudo sh -c "codex; echo ok"', 'ssh host "cd repo;codex exec x"',
    "sudo bash -c 'x=1;codex exec y'", 'echo codex | xargs -I{} {} exec x']);
  denied(['Start-Process notepad; powershell -EncodedCommand zz codex', 'iex "&codex exec x"', "iex \"& 'codex' exec x\""], { tool: 'PowerShell' });
});

test('[E][H] --help and --version anywhere before -- allow the call; -- makes what follows a prompt', () => {
  allowed(['codex exec --help', 'codex review --help', 'codex exec -h', 'codex resume --version', 'codex -m x exec -V']);
  denied(['codex -- --help', 'codex -- login', 'codex --', 'codex exec x -- --help', 'codex -c k=v -- mcp']);
});

test('[J] the deny text has balanced parentheses', () => {
  const text = send('codex exec x').decision.permissionDecisionReason;
  assert.equal(text.split('(').length, text.split(')').length, text);
});

test('the hatch line does not unlock the rule', () => {
  const r = send('# kaizen-allow codex-direct: the owner said "run it"\ncodex exec x');
  assert.equal(r.decision?.permissionDecision, 'deny');
});

test('a forced failure (the crash switch of the guard core) exits 1 with a reason and no output', () => {
  const r = send('echo hi', { env: { KAIZEN_GUARD_FORCE_FAIL: 'codex-guard' } });
  assert.deepEqual([r.status, r.stdout], [1, '']);
  assert.match(r.stderr, /^codex-guard: /);
});
