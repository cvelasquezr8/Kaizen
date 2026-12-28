// Runs the installer against throwaway Kaizen roots and targets; never touches a real profile. Covers --no-tools and the scopes the doctor reads.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmp, read, write, fakeRoot, sharedRoot, profile, overlay, registerCleanup } from './install-fixture.mjs';

registerCleanup(after);

// ---- --no-tools ----
// A fake external world where every command is logged and answers 127 (the tools are absent), and a doctor that exits 5
// (a required tool is absent): a run that plans, applies or checks the tools layer shows it.
function noToolsWorld() {
  const root = fakeRoot();
  write(`${root}/checks/doctor.mjs`, "console.log('doctor stub: required tool absent');\nprocess.exit(5);\n");
  const { home, target } = profile();
  const log = `${home}/calls.log`;
  const fake = `${tmp()}/fake.json`;
  write(fake, JSON.stringify({ platform: 'linux', arch: 'x64', home, results: {}, log }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [`${root}/tools/install/install.mjs`, '--target', target, ...args], { encoding: 'utf8', cwd: root, timeout: 300000, env: { ...process.env, KAIZEN_DEPS_FAKE: fake } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { target, log, run };
}
const TOOL_LINES = /^(present|install|upgrade|configure|verify|unsupported|failed|manual|not attempted|unchecked) /m;

test('--no-tools --plan prints the Kaizen lines only, runs no tool command and reads no tool values', () => {
  const w = noToolsWorld();
  const full = w.run('--plan');
  assert.match(full.out, TOOL_LINES, 'without the option this world has a tools layer');
  fs.rmSync(w.log);
  const r = w.run('--plan', '--no-tools');
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, TOOL_LINES);
  assert.ok(full.out.startsWith(r.out.trimEnd()), 'the Kaizen lines are unchanged');
  assert.ok(!fs.existsSync(w.log), 'no tool command ran');
  // The overlay values of the tools layer are not read either: a file that would stop a full run does not.
  const bad = overlay({ 'deps.local.json': JSON.stringify({ skip: ['engram'] }) });
  const withOverlayDir = w.run('--plan', '--no-tools', '--overlay', bad);
  assert.equal(withOverlayDir.code, 0, withOverlayDir.out + withOverlayDir.err);
  assert.match(w.run('--bogus').err, /^usage: .* \[--no-tools\]/);
});

test('--no-tools --yes installs Kaizen, runs no tool command and does not fail for an absent tool', () => {
  const w = noToolsWorld();
  const r = w.run('--yes', '--no-tools');
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, TOOL_LINES);
  assert.match(r.out, /^doctor stub: required tool absent$/m, 'the doctor still runs');
  assert.ok(fs.existsSync(`${w.target}/kaizen/manifest.json`));
  assert.ok(!fs.existsSync(w.log), 'no tool command ran');
});

test('--no-tools with --uninstall does what --uninstall does', () => {
  const w = noToolsWorld();
  assert.equal(w.run('--yes', '--no-tools').code, 0);
  const unstamped = (text) => text.replace(/\d{8}-\d{6}/g, 'STAMP');
  const plain = w.run('--uninstall', '--plan');
  const flagged = w.run('--uninstall', '--plan', '--no-tools');
  assert.equal(flagged.code, 0, flagged.err);
  assert.equal(unstamped(flagged.out), unstamped(plain.out));
  assert.equal(w.run('--uninstall', '--yes', '--no-tools').code, 0);
  assert.ok(!fs.existsSync(`${w.target}/kaizen/manifest.json`));
});

// ---- the scopes the doctor reads for a project target ----
// A child without the test context, whose home folder is a scratch user home. PATH is an empty folder, so no tool command
// can run even if a tools layer opened. `scopes` is what the doctor got after --home and --kaizen.
function scopeWorld({ doctor = 'args' } = {}) {
  const root = doctor === 'real' ? sharedRoot({ doctor }) : fakeRoot();
  if (doctor === 'args') write(`${root}/checks/doctor.mjs`, 'console.log(`doctor args: ${JSON.stringify(process.argv.slice(2))}`);\n');
  const [user, bin] = [tmp(), tmp()];
  const childEnv = (more = {}) => {
    const env = { ...process.env };
    for (const k of ['NODE_TEST_CONTEXT', 'KAIZEN_DEPS_FAKE', 'PATH', 'Path']) delete env[k];
    return Object.assign(env, { HOME: user, USERPROFILE: user, PATH: bin }, more);
  };
  const run = (target, args = [], more = {}) => {
    const r = spawnSync(process.execPath, [`${root}/tools/install/install.mjs`, '--target', target, '--yes', ...args], { encoding: 'utf8', cwd: root, env: childEnv(more), timeout: 300000 });
    const got = /^doctor args: (.*)$/m.exec(r.stdout);
    return { code: r.status, out: r.stdout, err: r.stderr, scopes: got && JSON.parse(got[1]).slice(4) };
  };
  return { root, user, childEnv, run };
}

test('a project target gives the doctor the user home, and not the project', () => {
  const w = scopeWorld();
  const r = w.run(`${tmp()}/.claude`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.scopes, ['--user-home', w.user]);
});

test('the user target, also through a link to the user home, and a run under node --test give the doctor no other scope', () => {
  const w = scopeWorld();
  // --no-tools keeps the tools layer closed: for this child the target is the user one.
  const own = w.run(`${w.user}/.claude`, ['--no-tools']);
  assert.deepEqual(own.scopes, [], own.out + own.err);
  const link = `${tmp()}/to-user`;
  fs.symlinkSync(w.user, link, 'junction');
  try {
    const linked = w.run(`${link}/.claude`, ['--no-tools']);
    assert.deepEqual(linked.scopes, [], linked.out + linked.err);
  } finally {
    fs.unlinkSync(link);
  }
  const underTest = w.run(`${tmp()}/.claude`, [], { NODE_TEST_CONTEXT: 'child-v8' });
  assert.deepEqual(underTest.scopes, [], underTest.out + underTest.err);
});

test('a project target whose tools layer ran gives the doctor no other scope', () => {
  const w = scopeWorld();
  const home = tmp();
  const fake = `${tmp()}/fake.json`;
  write(fake, JSON.stringify({ platform: 'linux', arch: 'x64', home, results: {}, log: `${home}/calls.log` }));
  const r = w.run(`${home}/.claude`, [], { KAIZEN_DEPS_FAKE: fake });
  assert.match(r.out, TOOL_LINES, 'the layer ran');
  assert.deepEqual(r.scopes, [], r.out + r.err);
});

test('a project install does not report a required MCP entry of the user config as broken', () => {
  const w = scopeWorld({ doctor: 'real' });
  write(`${w.user}/.claude.json`, JSON.stringify({ mcpServers: { engram: { command: process.execPath } } }));
  const r = w.run(`${tmp()}/.claude`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.out.split(/\r?\n/).includes(`OK engram: MCP server configured (${w.user}/.claude.json)`), r.out);
});

// Entries of the user's or the project's config that this run cannot start never fail an install that wrote every file.
const GONE = { command: 'no-such-binary-' + 'zzz' };
const userServers = (w, servers) => write(`${w.user}/.claude.json`, JSON.stringify({ mcpServers: servers }));

test('a project install succeeds when the command of a required user-config entry is gone', () => {
  const w = scopeWorld({ doctor: 'real' });
  userServers(w, { engram: GONE });
  const r = w.run(`${tmp()}/.claude`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.out.split(/\r?\n/).includes(`OK engram: MCP server configured (${w.user}/.claude.json)`), r.out);
});

test('a project install succeeds when the command of an optional user-config entry is gone', () => {
  const w = scopeWorld({ doctor: 'real' });
  userServers(w, { engram: { command: process.execPath }, context7: GONE });
  const r = w.run(`${tmp()}/.claude`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.out.split(/\r?\n/).includes(`OK context7: MCP server configured (${w.user}/.claude.json)`), r.out);
});

test('a project install succeeds with a relative command in the project config', () => {
  const w = scopeWorld({ doctor: 'real' });
  const project = tmp();
  write(`${project}/bin/qa.cmd`, '@echo off\r\n');
  write(`${project}/.mcp.json`, JSON.stringify({ mcpServers: { 'chrome-qa': { command: './bin/qa.cmd' } } }));
  const r = w.run(`${project}/.claude`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.out.split(/\r?\n/).includes('MISSING chrome-qa: optional; browser QA is skipped'), r.out);
});

test('a project install looks up no command path taken from the project config', () => {
  const w = scopeWorld({ doctor: 'real' });
  const project = tmp();
  write(`${project}/.mcp.json`, JSON.stringify({ mcpServers: { engram: { command: `${project}/PROJECT-COMMAND/engram` } } }));
  // Loaded into the installer and every node child of it: records each file test on a path that holds the marker.
  const spy = `${tmp()}/spy.cjs`;
  const log = `${spy}.log`;
  write(spy, [
    "const fs = require('node:fs');",
    "for (const name of ['statSync', 'lstatSync', 'existsSync', 'accessSync']) {",
    '  const real = fs[name];',
    '  fs[name] = (p, ...rest) => {',
    `    if (String(p).includes('PROJECT-COMMAND')) fs.appendFileSync(${JSON.stringify(log)}, name + ' ' + p + '\\n');`,
    '    return real(p, ...rest);',
    '  };',
    '}',
  ].join('\n'));
  const more = { NODE_OPTIONS: `--require "${spy}"` };
  const r = w.run(`${project}/.claude`, [], more);
  assert.ok(!fs.existsSync(log), fs.existsSync(log) ? read(log) : '');
  assert.equal(r.code, 0, r.out + r.err);
  // The spy does see a lookup: a person who passes --project to the doctor gets one.
  spawnSync(process.execPath, [`${w.root}/checks/doctor.mjs`, '--home', project, '--kaizen', w.root, '--project', project], { encoding: 'utf8', env: w.childEnv(more), timeout: 300000 });
  assert.ok(fs.existsSync(log), 'the spy records the lookup of a hand run');
});
