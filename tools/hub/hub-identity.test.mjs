import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { hubIdentity, lookup, sameAccountReason } from './hub-identity.mjs';

// Every value here is made up. The environment, the platform, the process ancestry and the worker file are injected; only the
// last smoke test reads the real process table. Nothing starts claude.
const HUB_EMAIL = 'hub.person@example.com';
const HUB_UUID = '11111111-2222-3333-4444-aaaaaaaaaaaa';
const WORKER_EMAIL = 'worker.person@example.com';
const WORKER_UUID = '99999999-8888-7777-6666-bbbbbbbbbbbb';
const WORKER_DIR = path.join(os.tmpdir(), 'kaizen-no-such-worker');
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

const APP = 'C:\\Program Files\\WindowsApps\\Claude_1.2.3.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe';
const CODE = 'C:\\Users\\Tester\\AppData\\Roaming\\Claude\\claude-code\\2.0.0\\abc\\claude.exe';
const row = (name, file = `C:\\Tools\\${name}`) => ({ name, path: file });
const chain = (...rows) => rows.map((r, i) => ({ pid: r.pid ?? 100 + i, name: r.name, path: r.path, start: String(638000000000000000n - BigInt(i)) }));
const NODE = row('node.exe');
const BASH = row('bash.exe');
const CLI_PID = 4242;
const CLI = { ...row('claude.exe', CODE), pid: CLI_PID };
const DESKTOP_APP = row('Claude.exe', APP);
const EXPLORER = row('explorer.exe', 'C:\\Windows\\explorer.exe');

const DESKTOP_CHAIN = chain(NODE, BASH, CLI, DESKTOP_APP, EXPLORER);
const PANE_CHAIN = chain(NODE, BASH, CLI, row('powershell.exe'), row('WindowsTerminal.exe'));
const DETACHED_CHAIN = chain(NODE, row('powershell.exe'));

const ENV = {
  CLAUDECODE: '1',
  CLAUDE_PID: String(CLI_PID),
  CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
  CLAUDE_CODE_ACCOUNT_UUID: HUB_UUID,
  CLAUDE_CODE_USER_EMAIL: HUB_EMAIL,
  CLAUDE_CODE_DESKTOP_APP_VERSION: '1.2.3',
  CLAUDE_CODE_HOST_SESSION_ID: 'session-made-up',
};
const DESKTOP = { kind: 'desktop', emailHash: sha(HUB_EMAIL), uuidHash: sha(HUB_UUID) };
const TERMINAL = { kind: 'terminal' };
const unknown = (detail) => ({ kind: 'unknown', detail });
const LOOKUP_FAILED = unknown('lookup failed');
const ANCESTRY = unknown('process ancestry');
const VARIABLES = unknown('session variables');
const NOT_WINDOWS = unknown('not Windows');

// Runs the check with an injected ancestry and counts the lookups.
function identity(env, rows = DESKTOP_CHAIN, platform = 'win32') {
  let lookups = 0;
  const result = hubIdentity({ env, platform, lookup: () => { lookups += 1; return rows; } });
  return { result, lookups };
}
const kindOf = (env, rows, platform) => identity(env, rows, platform).result;
const without = (name) => Object.fromEntries(Object.entries(ENV).filter(([key]) => key !== name));

const workerFile = (account = {}) => () => JSON.stringify({ oauthAccount: { accountUuid: WORKER_UUID, emailAddress: WORKER_EMAIL, ...account } });
const reason = (over = {}) => sameAccountReason({ hub: DESKTOP, workerEmail: WORKER_EMAIL, workerDir: WORKER_DIR, readText: workerFile(), ...over });

test('a desktop session is identified by the hashes of its two variables, and a worker on another account is proven different', () => {
  const { result, lookups } = identity(ENV);
  assert.deepEqual(result, DESKTOP);
  assert.equal(lookups, 1);
  assert.equal(reason({ hub: result }), null);
});

test('a shell between the caller and the session, a packaged path in another case and another drive are still desktop', () => {
  assert.deepEqual(kindOf(ENV, chain(NODE, BASH, row('cmd.exe'), CLI, DESKTOP_APP)), DESKTOP);
  const upper = row('CLAUDE.EXE', 'd:\\program files\\windowsapps\\claude_10.0.1_arm64__PZS8SXRJXFJJC\\APP\\claude.exe');
  assert.deepEqual(kindOf(ENV, chain(NODE, BASH, { ...CLI, name: 'Claude.exe' }, upper)), DESKTOP);
});

test('a nearest claude.exe with no path could be the desktop app itself: unknown', () => {
  for (const file of [null, '']) {
    for (const parent of [row('powershell.exe'), EXPLORER]) {
      const rows = chain(NODE, BASH, { ...CLI, path: file }, parent);
      assert.deepEqual(kindOf(ENV, rows), ANCESTRY, `${JSON.stringify(file)} under ${parent.name}`);
      assert.deepEqual(kindOf({ CLAUDECODE: '1' }, rows), ANCESTRY, `${JSON.stringify(file)} under ${parent.name}, no markers`);
    }
  }
});

test('desktop needs CLAUDE_PID to be the pid of the nearest claude.exe, else unknown', () => {
  assert.deepEqual(kindOf({ ...ENV, CLAUDE_PID: ` ${CLI_PID} ` }), DESKTOP);
  assert.deepEqual(kindOf({ ...ENV, claude_pid: `${CLI_PID} ` }), DESKTOP, 'the same value twice is one value');
  assert.deepEqual(kindOf(without('CLAUDE_PID')), ANCESTRY, 'missing');
  for (const value of ['', '   ', 'abc', `${CLI_PID}a`, `+${CLI_PID}`, `${CLI_PID}.0`, `0x${CLI_PID.toString(16)}`, '101', String(CLI_PID + 1)]) {
    assert.deepEqual(kindOf({ ...ENV, CLAUDE_PID: value }), ANCESTRY, JSON.stringify(value));
  }
  assert.deepEqual(kindOf({ ...ENV, claude_pid: String(CLI_PID + 1) }), ANCESTRY, 'two spellings with different values');
  // a nested CLI that runs as node.exe (an npm install) leaves its own pid there: it is not the desktop session above it
  const npmCli = { ...NODE, pid: 5151 };
  assert.deepEqual(kindOf({ ...ENV, CLAUDE_PID: '5151' }, chain(NODE, npmCli, BASH, CLI, DESKTOP_APP)), ANCESTRY);
});

test('a terminal answer does not depend on CLAUDE_PID', () => {
  for (const env of [ENV, without('CLAUDE_PID'), { ...ENV, CLAUDE_PID: 'abc' }, { ...ENV, CLAUDE_PID: '1' }]) {
    assert.deepEqual(kindOf(env, PANE_CHAIN), TERMINAL);
  }
  assert.deepEqual(kindOf({ CLAUDECODE: '1' }, DETACHED_CHAIN), TERMINAL);
});

test('the two variables are trimmed and lowercased before hashing', () => {
  const env = { ...ENV, CLAUDE_CODE_USER_EMAIL: `  ${HUB_EMAIL.toUpperCase()} `, CLAUDE_CODE_ACCOUNT_UUID: ` ${HUB_UUID.toUpperCase()} ` };
  assert.deepEqual(kindOf(env), DESKTOP);
});

test('a worker with the hub email, or with the hub account UUID under another email, is the same identity', () => {
  const hub = kindOf(ENV);
  assert.equal(reason({ hub, workerEmail: ` ${HUB_EMAIL.toUpperCase()}`, readText: workerFile({ emailAddress: HUB_EMAIL }) }), 'same identity');
  assert.equal(reason({ hub, readText: workerFile({ accountUuid: HUB_UUID.toUpperCase() }) }), 'same identity');
});

test('in a desktop session each identity variable is required and well formed, else unknown', () => {
  const bad = {
    CLAUDE_CODE_USER_EMAIL: [undefined, '', '   ', 'no-at-sign', '@example.com', 'person@', 'a@b@example.com', 'a person@example.com', 'person@exa mple.com'],
    CLAUDE_CODE_ACCOUNT_UUID: [undefined, '', '   ', 'not-a-uuid', HUB_UUID.slice(1), `${HUB_UUID}0`, HUB_UUID.replace('a', 'g'), `{${HUB_UUID}}`, HUB_UUID.replaceAll('-', '')],
  };
  for (const [name, list] of Object.entries(bad)) {
    assert.deepEqual(kindOf(without(name)), VARIABLES, `${name} missing`);
    for (const value of list) assert.deepEqual(kindOf({ ...ENV, [name]: value }), VARIABLES, `${name}=${JSON.stringify(value)}`);
  }
});

test('environment names ignore case on Windows, and two spellings with different values are malformed', () => {
  const lower = Object.fromEntries(Object.entries(ENV).map(([key, value]) => [key.toLowerCase(), value]));
  assert.deepEqual(kindOf(lower), DESKTOP);
  assert.deepEqual(kindOf({ ...ENV, claude_code_user_email: HUB_EMAIL }), DESKTOP, 'the same value twice is one value');
  assert.deepEqual(kindOf({ ...ENV, claude_code_user_email: WORKER_EMAIL }), VARIABLES);
  assert.deepEqual(kindOf({ ...ENV, Claude_Code_Account_Uuid: WORKER_UUID }), VARIABLES);
});

test('a pane or a CLI typed in a terminal is terminal even with inherited desktop markers', () => {
  const pane = { ...ENV, CLAUDE_CONFIG_DIR: WORKER_DIR, KAIZEN_ROLE: 'worker', KAIZEN_PANE: '1' };
  assert.deepEqual(kindOf(pane, PANE_CHAIN), TERMINAL);
  // a CLI started by a shell that the desktop session itself opened
  assert.deepEqual(kindOf(ENV, chain(NODE, BASH, CLI, BASH, CLI, DESKTOP_APP)), TERMINAL);
});

test('each desktop marker alone, in a shell with no claude ancestor, is unknown', () => {
  assert.deepEqual(kindOf(ENV, DETACHED_CHAIN), ANCESTRY);
  for (const env of [
    { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
    { CLAUDE_CODE_ACCOUNT_UUID: HUB_UUID },
    { CLAUDE_CODE_USER_EMAIL: HUB_EMAIL },
    { CLAUDE_CODE_DESKTOP_APP_VERSION: '1.2.3' },
    { CLAUDE_CODE_HOST_SESSION_ID: 'session-made-up' },
    { CLAUDE_CODE_USER_EMAIL: '' },
  ]) {
    const { result, lookups } = identity(env, DETACHED_CHAIN);
    assert.deepEqual(result, ANCESTRY, Object.keys(env)[0]);
    assert.equal(lookups, 1, Object.keys(env)[0]);
  }
});

test('the calling process is not counted as its own claude ancestor', () => {
  assert.deepEqual(kindOf(ENV, chain(CLI, DESKTOP_APP)), ANCESTRY, 'the desktop app is then the nearest claude.exe');
  assert.deepEqual(kindOf({ CLAUDECODE: '1' }, chain(CLI, row('powershell.exe'))), TERMINAL);
  assert.deepEqual(kindOf(ENV, chain(CLI, row('powershell.exe'))), ANCESTRY);
});

test('a plain terminal is terminal without any process lookup', () => {
  for (const env of [{}, { PATH: 'C:\\Windows', CLAUDE_CODE_ENTRYPOINT: 'cli' }]) {
    const { result, lookups } = identity(env);
    assert.deepEqual(result, TERMINAL);
    assert.equal(lookups, 0);
  }
});

test('CLAUDECODE alone looks up the ancestry and is terminal for a CLI, or with no claude ancestor', () => {
  for (const rows of [PANE_CHAIN, DETACHED_CHAIN]) {
    const { result, lookups } = identity({ CLAUDECODE: '1' }, rows);
    assert.deepEqual(result, TERMINAL);
    assert.equal(lookups, 1);
  }
});

test('off Windows there is no lookup: terminal without a desktop marker, unknown with one', () => {
  for (const [env, expected] of [[{}, TERMINAL], [{ CLAUDECODE: '1' }, TERMINAL], [ENV, NOT_WINDOWS], [{ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, NOT_WINDOWS]]) {
    for (const platform of ['linux', 'darwin']) {
      const { result, lookups } = identity(env, DESKTOP_CHAIN, platform);
      assert.deepEqual(result, expected);
      assert.equal(lookups, 0);
    }
  }
  assert.deepEqual(kindOf({ claude_code_user_email: HUB_EMAIL }, DESKTOP_CHAIN, 'linux'), TERMINAL, 'another case is another name there');
});

test('a lookup that throws or returns junk is unknown', () => {
  const junk = [undefined, null, 'rows', 7, {}, [], [null], [{}], Promise.resolve(DESKTOP_CHAIN), [{ pid: '1', name: 'node.exe', path: null, start: '1' }], [{ pid: 1, name: 7, path: null, start: '1' }], [{ pid: 1, name: '', path: null, start: '1' }], [{ pid: 1, name: 'node.exe', start: '1' }], [...PANE_CHAIN, { pid: 2, name: 'x.exe', path: 7, start: '1' }]];
  for (const env of [ENV, { CLAUDECODE: '1' }]) {
    for (const rows of junk) assert.deepEqual(hubIdentity({ env, platform: 'win32', lookup: () => rows }), LOOKUP_FAILED);
    for (const code of ['ETIMEDOUT', 'ENOENT']) {
      const lookupFails = () => { throw Object.assign(new Error('boom'), { code }); };
      assert.deepEqual(hubIdentity({ env, platform: 'win32', lookup: lookupFails }), LOOKUP_FAILED);
    }
  }
  assert.deepEqual(hubIdentity({ env: null, platform: 'win32', lookup: () => DESKTOP_CHAIN }), LOOKUP_FAILED);
  assert.deepEqual(hubIdentity(null), LOOKUP_FAILED);
});

test('a claude.exe started by another claude.exe, or with a parent that cannot be seen, is unknown', () => {
  const cases = {
    'another claude.exe parent': chain(NODE, CLI, CLI, row('powershell.exe')),
    'truncated chain': chain(NODE, BASH, CLI),
    'parent with no path': chain(NODE, BASH, CLI, row('powershell.exe', null)),
    'parent with an empty path': chain(NODE, BASH, CLI, row('powershell.exe', '')),
    'the nearest claude.exe is the desktop app': chain(NODE, BASH, DESKTOP_APP, EXPLORER),
  };
  for (const [name, rows] of Object.entries(cases)) {
    assert.deepEqual(kindOf(ENV, rows), ANCESTRY, name);
    assert.deepEqual(kindOf({ CLAUDECODE: '1' }, rows), ANCESTRY, `${name}, no markers`);
  }
});

test('only the packaged desktop app path counts: a look-alike claude.exe parent is unknown', () => {
  for (const file of [
    'C:\\Users\\Tester\\AppData\\Local\\AnthropicClaude\\app-1.2.3\\Claude.exe',
    APP.replace('pzs8sxrjxfjjc', 'aaaaaaaaaaaaa'),
    APP.replace('C:\\', 'C:\\Users\\Tester\\'),
    APP.replace('C:\\', '\\\\server\\share\\'),
    APP.replace('WindowsApps\\Claude_', 'WindowsApps\\NotClaude_'),
    APP.replace('\\app\\', '\\app\\other\\'),
    APP.replace('_x64__', '_x64_other_'),
    `${APP}.old\\claude.exe`,
  ]) {
    assert.deepEqual(kindOf(ENV, chain(NODE, BASH, CLI, row('claude.exe', file))), ANCESTRY, file);
  }
});

test('a worker file that does not prove the worker account is identity missing', () => {
  for (const workerEmail of ['', '   ', undefined, null, 42]) assert.equal(reason({ workerEmail }), 'identity missing', `workerEmail=${workerEmail}`);
  const unreadable = () => { throw Object.assign(new Error('boom'), { code: 'ENOENT' }); };
  const texts = ['', 'not json', 'null', '[]', '{}', '{"oauthAccount":null}', '{"oauthAccount":"x"}'];
  for (const readText of [unreadable, ...texts.map((text) => () => text)]) assert.equal(reason({ readText }), 'identity missing');
  for (const account of [{ accountUuid: undefined }, { accountUuid: '' }, { accountUuid: 'not-a-uuid' }, { accountUuid: 7 }, { emailAddress: undefined }, { emailAddress: 7 }, { emailAddress: 'other@example.com' }]) {
    assert.equal(reason({ readText: workerFile(account) }), 'identity missing', JSON.stringify(account));
  }
  for (const workerDir of [undefined, '', '  ', 7]) assert.equal(reason({ workerDir }), 'identity missing', `workerDir=${workerDir}`);
});

test('the worker file is <workerDir>/.claude.json and its email compares trimmed and lowercased', () => {
  const read = [];
  const readText = (file) => { read.push(file); return workerFile({ emailAddress: ` ${WORKER_EMAIL.toUpperCase()} ` })(); };
  assert.equal(reason({ readText, workerEmail: `${WORKER_EMAIL}\n` }), null);
  assert.deepEqual(read, [path.join(WORKER_DIR, '.claude.json')]);
});

test('a hub that is not desktop with two 64 hex hashes is identity missing', () => {
  for (const hub of [
    undefined, null, TERMINAL, ANCESTRY,
    { ...DESKTOP, kind: 'terminal' },
    { kind: 'desktop' },
    { ...DESKTOP, emailHash: undefined },
    { ...DESKTOP, uuidHash: undefined },
    { ...DESKTOP, emailHash: HUB_EMAIL },
    { ...DESKTOP, uuidHash: DESKTOP.uuidHash.slice(1) },
    { ...DESKTOP, emailHash: DESKTOP.emailHash.toUpperCase() },
    { ...DESKTOP, uuidHash: [DESKTOP.uuidHash] },
  ]) {
    assert.equal(reason({ hub }), 'identity missing', String(JSON.stringify(hub)));
  }
});

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-hub-identity-'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

test('without an injected reader the worker file is read from disk', () => {
  const dir = path.join(scratch, 'worker');
  fs.mkdirSync(dir);
  const read = () => sameAccountReason({ hub: DESKTOP, workerEmail: WORKER_EMAIL, workerDir: dir });
  assert.equal(read(), 'identity missing');
  fs.writeFileSync(path.join(dir, '.claude.json'), workerFile()());
  assert.equal(read(), null);
});

test('no result and no printed text holds an email, a UUID or a hash outside the two named fields', () => {
  const secrets = [HUB_EMAIL, HUB_UUID, WORKER_EMAIL, WORKER_UUID];
  const hashes = secrets.map(sha);
  const results = [
    kindOf(ENV), kindOf(ENV, PANE_CHAIN), kindOf(ENV, DETACHED_CHAIN), kindOf({ ...ENV, CLAUDE_CODE_USER_EMAIL: `${HUB_EMAIL} x` }),
    reason(), reason({ readText: workerFile({ accountUuid: HUB_UUID }) }), reason({ readText: () => `${WORKER_EMAIL} ${WORKER_UUID}` }),
  ];
  const { emailHash, uuidHash, ...rest } = results[0];
  const text = JSON.stringify([rest, ...results.slice(1)]);
  for (const secret of [...secrets, ...hashes]) assert.equal(text.includes(secret), false);
  for (const secret of secrets) assert.equal(`${emailHash}${uuidHash}`.includes(secret), false);

  // the same calls, failures included, in a fresh node: it prints nothing at all
  const script = [
    `import { hubIdentity, sameAccountReason } from ${JSON.stringify(new URL('./hub-identity.mjs', import.meta.url).href)};`,
    `const env = ${JSON.stringify(ENV)};`,
    `const hub = hubIdentity({ env, platform: 'win32', lookup: () => ${JSON.stringify(DESKTOP_CHAIN)} });`,
    'hubIdentity({ env, platform: "win32", lookup: () => { throw new Error(env.CLAUDE_CODE_USER_EMAIL); } });',
    `sameAccountReason({ hub, workerEmail: ${JSON.stringify(WORKER_EMAIL)}, workerDir: 'x', readText: () => ${JSON.stringify(`${WORKER_EMAIL} ${WORKER_UUID}`)} });`,
  ].join('\n');
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, '', '']);
});

test('the real lookup takes PowerShell from %SystemRoot% only, never from the search path', { skip: process.platform !== 'win32' }, () => {
  const before = process.env.SystemRoot;
  try {
    for (const root of [scratch, '', 'relative']) {
      process.env.SystemRoot = root;
      assert.throws(() => lookup(), { message: 'process lookup failed' }, JSON.stringify(root));
    }
  } finally {
    process.env.SystemRoot = before;
  }
});

test('real lookup: the first row is this process and the start times never increase', { skip: process.platform !== 'win32' }, () => {
  const rows = lookup();
  // only booleans reach the assertions, so a failure does not print real process data
  assert.ok(Array.isArray(rows) && rows.length >= 2, 'this process and at least its parent');
  assert.equal(rows[0].pid, process.pid);
  for (const r of rows) assert.ok(Number.isInteger(r.pid) && typeof r.name === 'string' && r.name !== '' && (r.path === null || typeof r.path === 'string') && /^\d+$/.test(r.start), 'row shape');
  for (let i = 1; i < rows.length; i += 1) assert.ok(BigInt(rows[i].start) <= BigInt(rows[i - 1].start), `row ${i} started after its child`);
});

test('a worker email that is not an address is identity missing, even when the worker file names the same one', () => {
  for (const email of ['no-at-sign', '@example.com', 'person@', 'a@b@example.com', 'a person@example.com']) {
    assert.equal(reason({ workerEmail: email, readText: workerFile({ emailAddress: email }) }), 'identity missing', email);
  }
});

test('a lookup row without a numeric start makes the lookup malformed', () => {
  for (const start of [undefined, null, '', 'abc', '12a', ' 12', 12]) {
    for (let at = 0; at < DESKTOP_CHAIN.length; at += 1) {
      const rows = DESKTOP_CHAIN.map((r, i) => (i === at ? { ...r, start } : r));
      assert.deepEqual(kindOf(ENV, rows), LOOKUP_FAILED, `row ${at}: ${JSON.stringify(start)}`);
    }
  }
});

test('an unknown answer carries one fixed detail that says which part failed', () => {
  const fails = () => { throw new Error('boom'); };
  assert.deepEqual(hubIdentity({ env: ENV, platform: 'win32', lookup: fails }), LOOKUP_FAILED);
  assert.deepEqual(kindOf({ ...ENV, CLAUDE_PID: '1' }), ANCESTRY);
  assert.deepEqual(kindOf(without('CLAUDE_CODE_USER_EMAIL')), VARIABLES);
  assert.deepEqual(kindOf(ENV, DESKTOP_CHAIN, 'linux'), NOT_WINDOWS);
  // the ancestry is judged before the variables
  assert.deepEqual(kindOf({ ...without('CLAUDE_CODE_USER_EMAIL'), CLAUDE_PID: '1' }), ANCESTRY);
});

test('a desktop ancestry with CLAUDECODE only, or with CLAUDE_PID but no identity variable, is unknown', () => {
  assert.equal(kindOf({ CLAUDECODE: '1' }).kind, 'unknown');
  assert.equal(kindOf({ CLAUDECODE: '1', CLAUDE_PID: String(CLI_PID) }).kind, 'unknown');
});

test('real lookup: the first row names this executable by name and path', { skip: process.platform !== 'win32' }, () => {
  const [self] = lookup();
  // only booleans reach the assertions, so a failure does not print real process data
  assert.ok(self.name.toLowerCase() === path.basename(process.execPath).toLowerCase(), 'the name of this process');
  assert.ok(self.path?.toLowerCase() === process.execPath.toLowerCase(), 'the path of this process');
});

test('a powershell.exe planted first on PATH is never started', { skip: process.platform !== 'win32' }, () => {
  const dir = path.join(scratch, 'planted');
  fs.mkdirSync(dir);
  // cmd.exe under that name prints no JSON, so a lookup that ran it would throw
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), path.join(dir, 'powershell.exe'));
  const before = process.env.PATH;
  try {
    process.env.PATH = `${dir}${path.delimiter}${before}`;
    assert.ok(lookup().length >= 2);
  } finally {
    process.env.PATH = before;
  }
});

// ---- CLAUDE_PID on its own: a session whose markers were removed, or a chain cut before the CLI ----
const CUT_CHAIN = chain(NODE, BASH);

test('with only CLAUDE_PID left, a whole desktop ancestry is still looked up and refused', () => {
  const { result, lookups } = identity({ CLAUDE_PID: String(CLI_PID) });
  assert.equal(lookups, 1);
  assert.deepEqual(result, VARIABLES);
});

test('a CLAUDE_PID that names no ancestor, with no claude.exe above the caller, is a cut chain: unknown', () => {
  const caller = String(CUT_CHAIN[0].pid);
  for (const base of [{}, { CLAUDECODE: '1' }]) {
    for (const value of [String(CLI_PID), '', 'abc', caller, `${CUT_CHAIN[1].pid}.0`]) {
      const { result, lookups } = identity({ ...base, CLAUDE_PID: value }, CUT_CHAIN);
      assert.deepEqual(result, ANCESTRY, `${JSON.stringify(base)} ${JSON.stringify(value)}`);
      assert.equal(lookups, 1);
    }
    assert.deepEqual(kindOf({ ...base, CLAUDE_PID: String(CUT_CHAIN[1].pid), claude_pid: caller }, CUT_CHAIN), ANCESTRY, 'two spellings with different values');
  }
});

test('terminals stay terminal: plain, a claude.exe CLI, a node.exe CLI named by CLAUDE_PID, and CLAUDECODE alone', () => {
  assert.deepEqual(identity({}), { result: TERMINAL, lookups: 0 });
  assert.deepEqual(kindOf({ CLAUDECODE: '1', CLAUDE_PID: String(CLI_PID) }, PANE_CHAIN), TERMINAL);
  assert.deepEqual(kindOf({ CLAUDE_PID: String(CLI_PID) }, PANE_CHAIN), TERMINAL);
  const npmChain = chain(NODE, BASH, { ...NODE, pid: 5151 }, row('powershell.exe'));
  for (const env of [{ CLAUDECODE: '1', CLAUDE_PID: '5151' }, { CLAUDE_PID: ' 5151 ' }, { CLAUDECODE: '1', CLAUDE_PID: '5151', claude_pid: '5151 ' }]) {
    assert.deepEqual(kindOf(env, npmChain), TERMINAL, JSON.stringify(env));
  }
  assert.deepEqual(kindOf({ CLAUDECODE: '1' }, CUT_CHAIN), TERMINAL);
  assert.deepEqual(identity({ CLAUDE_PID: '1' }, CUT_CHAIN, 'linux'), { result: TERMINAL, lookups: 0 });
});

const EMPTY_LABELS = ['a@b..c', 'a@.b', 'a@b.'];

test('an email with an empty domain label is malformed, for the session and for the worker', () => {
  for (const email of EMPTY_LABELS) {
    assert.deepEqual(kindOf({ ...ENV, CLAUDE_CODE_USER_EMAIL: email }), VARIABLES, email);
    assert.equal(reason({ workerEmail: email, readText: workerFile({ emailAddress: email }) }), 'identity missing', email);
  }
});

test('normal addresses and a one-label domain are still well formed', () => {
  for (const email of ['a@example.com', 'first.last+tag@example.co', 'a@localhost', 'a@b.c.d']) {
    assert.equal(kindOf({ ...ENV, CLAUDE_CODE_USER_EMAIL: email }).kind, 'desktop', email);
    assert.equal(reason({ workerEmail: email, readText: workerFile({ emailAddress: email }) }), null, email);
  }
});
