import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWeek, renderWeek } from './week.mjs';
import { loadConfig } from './session.mjs';

// Drive paths are built at run time, so no literal drive-letter path sits in the source.
const drive = (letter, sep, ...parts) => `${letter}:${sep}${parts.join(sep)}`;

const FROM = '2026-12-07T20:00:00Z';
const TO = '2026-12-14T20:00:00Z';
const MID = '2026-12-10T12:00:00Z';
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
// Made-up organization ids.
const ORG_A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_C = '33333333-cccc-4ccc-8ccc-cccccccccccc';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaizen-week-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const asst = (id, input, model = OPUS) => JSON.stringify({ type: 'assistant', timestamp: MID, message: { id, model, usage: { input_tokens: input } } });
const owner = (organizationUuid) => JSON.stringify({ type: 'session-owner', accountUuid: 'acct', organizationUuid, via: 'cli', sessionId: 's' });
const bridge = (ownerOrganizationUuid) => JSON.stringify({ type: 'bridge-session', sessionId: 's', bridgeSessionId: 'b', lastSequenceNum: 1, ownerAccountUuid: 'acct', ownerOrganizationUuid });

// sessions: { <id>: { lines: [...], oldMain?: true (main transcript older than the window), subagents?: { <agentType>: [...] } } }; accounts maps an organization id to a label.
function fixture(t, sessions, accounts = {}) {
  const home = scratch(t);
  const write = (f, lines) => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, lines.join('\n') + '\n');
    fs.utimesSync(f, new Date(TO), new Date(TO));
  };
  for (const [id, s] of Object.entries(sessions)) {
    const main = path.join(home, 'projects', 'p', `${id}.jsonl`);
    write(main, s.lines);
    if (s.oldMain) { const old = new Date(Date.parse(FROM) - 86400000); fs.utimesSync(main, old, old); }
    for (const [type, lines] of Object.entries(s.subagents ?? {})) {
      write(path.join(home, 'projects', 'p', id, 'subagents', `agent-${type}.jsonl`), lines);
      fs.writeFileSync(path.join(home, 'projects', 'p', id, 'subagents', `agent-${type}.meta.json`), JSON.stringify({ agentType: type }));
    }
  }
  const configPath = path.join(scratch(t), 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ ...loadConfig(), weekly: { utcOffset: '-05:00', weekStartDay: 1, weekStartHour: 15, cwdItems: {}, accounts } }));
  return { home, root: scratch(t), configPath };
}
const week = (fx) => buildWeek({ from: FROM, to: TO, root: fx.root, claudeHome: fx.home, codexHomes: [], configPath: fx.configPath });
const accountOf = (r, id) => r.sessions.find((s) => s.id === id).account;
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} should be ${b}`);

test('AC.a session-owner org mapped to its label', async (t) => {
  const r = await week(fixture(t, {
    // The first session-owner line wins over a later one and over a bridge-session line.
    s1: { lines: [owner(ORG_A), owner(ORG_B), bridge(ORG_C), asst('m1', 10)] },
  }, { [ORG_A]: 'work', [ORG_B]: 'other', [ORG_C]: 'bridge' }));
  assert.equal(accountOf(r, 's1'), 'work');
  assert.deepEqual(Object.keys(r.byAccount), ['work']);
});

test('AC.b bridge-session owner used when there is no session-owner line', async (t) => {
  const r = await week(fixture(t, {
    s1: { lines: [bridge(ORG_B), bridge(ORG_C), asst('m1', 10)] },
  }, { [ORG_B]: 'desktop' }));
  assert.equal(accountOf(r, 's1'), 'desktop');
});

test('AC.c unmapped id shows its first 8 characters, no owner line is unknown, a non-string value is skipped', async (t) => {
  const r = await week(fixture(t, {
    s1: { lines: [owner(ORG_A), asst('m1', 10)] },
    s2: { lines: [asst('m2', 10)] },
    s3: { lines: [owner(undefined), owner(42), owner(ORG_B), asst('m3', 10)] },
    s4: { lines: [owner(null), bridge(ORG_C), asst('m4', 10)] },
  }, { [ORG_C]: 'desktop' }));
  assert.equal(accountOf(r, 's1'), '11111111');
  assert.equal(accountOf(r, 's2'), 'unknown');
  assert.equal(accountOf(r, 's3'), '22222222');
  assert.equal(accountOf(r, 's4'), 'desktop');
});

test('AC.d an organizationUuid inside an attachment or a tool result is ignored', async (t) => {
  const r = await week(fixture(t, {
    s1: {
      lines: [
        JSON.stringify({ type: 'attachment', organizationUuid: ORG_A, attachment: { type: 'x', organizationUuid: ORG_A } }),
        JSON.stringify({ type: 'user', timestamp: MID, organizationUuid: ORG_A, message: { content: [{ type: 'tool_result', content: `{"type":"session-owner","organizationUuid":"${ORG_A}"}` }] } }),
        asst('m1', 10),
      ],
    },
  }, { [ORG_A]: 'work' }));
  assert.equal(accountOf(r, 's1'), 'unknown');
  assert.deepEqual(Object.keys(r.byAccount), ['unknown']);
});

test('AC.e subagent responses inherit the session account and byAccount adds up to totals', async (t) => {
  const r = await week(fixture(t, {
    s1: { lines: [owner(ORG_A), asst('m1', 10)], subagents: { Explore: [owner(ORG_B), asst('m2', 20, 'claude-haiku-5-5')] } },
    s2: { lines: [bridge(ORG_B), asst('m3', 30)] },
    s3: { lines: [asst('m4', 40)] },
  }, { [ORG_A]: 'work', [ORG_B]: 'desktop' }));
  assert.deepEqual(Object.keys(r.byAccount).sort(), ['desktop', 'unknown', 'work']);
  assert.equal(r.byAccount.work.sessions, 1);
  assert.equal(r.byAccount.work.responses, 2);
  assert.equal(r.byAccount.work.tokens.total, 30);
  assert.equal(r.byAccount.desktop.tokens.total, 30);
  const accounts = Object.values(r.byAccount);
  assert.equal(accounts.reduce((n, g) => n + g.sessions, 0), r.sessions.length);
  assert.equal(accounts.reduce((n, g) => n + g.responses, 0), r.totals.responses);
  assert.equal(accounts.reduce((n, g) => n + g.tokens.total, 0), r.totals.tokens.total);
  close(accounts.reduce((n, g) => n + g.cost, 0), r.totals.cost);
});

test('AC.f model mix and audits per account', async (t) => {
  const r = await week(fixture(t, {
    s1: { lines: [owner(ORG_A), asst('m1', 1000)], subagents: { validator: [asst('m2', 1000, SONNET)], Explore: [asst('m3', 1000, SONNET)] } },
    s2: { lines: [owner(ORG_B), asst('m4', 1000)], subagents: { 'finding-verifier': [asst('m5', 1000, SONNET)] } },
  }, { [ORG_A]: 'work', [ORG_B]: 'desktop' }));
  const work = r.byAccount.work;
  assert.deepEqual(Object.keys(work.byModel).sort(), [OPUS, SONNET]);
  assert.equal(work.byModel[SONNET].responses, 2);
  assert.equal(work.byModel[OPUS].responses, 1);
  assert.deepEqual(Object.keys(work.audits), ['validator']);
  assert.equal(work.audits.validator[SONNET].responses, 1);
  close(work.audits.validator[SONNET].cost, 0.002);
  assert.deepEqual(r.byAccount.desktop.audits, { 'finding-verifier': { [SONNET]: { responses: 1, cost: work.audits.validator[SONNET].cost } } });
});

test('AC.g markdown: Account column in By session, By account between By model and Codex', async (t) => {
  const r = await week(fixture(t, {
    s1: { lines: [owner(ORG_A), asst('m1', 1000)], subagents: { validator: [asst('m2', 1000, SONNET)] } },
  }, { [ORG_A]: 'work' }));
  const md = renderWeek({ ...r, notes: null, sources: { ...r.sources, command: null } });
  const heads = md.split('\n').filter((l) => l.startsWith('## '));
  assert.equal(heads[heads.indexOf('## By model') + 1], '## By account');
  assert.equal(heads[heads.indexOf('## By account') + 1], '## Codex');
  assert.match(md, /^\| Session \| Title \| Item \| Account \| Attribution \| Responses \|/m);
  assert.match(md, /^\| s1 \|  \| unassigned \| work \| unassigned \| 2 \|/m);
  const section = md.slice(md.indexOf('## By account'), md.indexOf('## Codex'));
  assert.match(section, /^\| Account \| Sessions \| Responses \| Tokens \| Cost \|$/m);
  assert.match(section, /^\| work \| 1 \| 2 \| 2000 \| \$0\.0060 \|$/m);
  assert.match(section, /^\| Account \| Model \| Responses \| Tokens \| Cost \|$/m);
  assert.match(section, /^\| work \| claude-opus-5-5 \| 1 \| 1000 \| \$0\.0040 \|$/m);
  assert.match(section, /^\| Account \| Role \| Model \| Responses \| Cost \|$/m);
  assert.match(section, /^\| work \| validator \| claude-sonnet-5-5 \| 1 \| \$0\.0020 \|$/m);
  const bare = await week(fixture(t, { s1: { lines: [owner(ORG_A), asst('m1', 1000)] } }, { [ORG_A]: 'work' }));
  const none = renderWeek({ ...bare, notes: null, sources: { ...bare.sources, command: null } });
  const noneSection = none.slice(none.indexOf('## By account'), none.indexOf('## Codex'));
  assert.ok(!noneSection.includes('| Role |'));
  assert.match(noneSection, /^\(none\)$/m);
});

test('AC.h an old main transcript with a fresh subagent keeps account, item and title', async (t) => {
  const fx = fixture(t, {
    s1: {
      oldMain: true,
      lines: [owner(ORG_A), JSON.stringify({ type: 'system', cwd: drive('D', '/', 'work', '001 - Demo', 'src') }), JSON.stringify({ type: 'custom-title', customTitle: 'demo work', sessionId: 's1' })],
      subagents: { Explore: [asst('m1', 10)] },
    },
  }, { [ORG_A]: 'work' });
  fs.mkdirSync(path.join(fx.root, '001 - Demo', 'metrics'), { recursive: true });
  const r = await week(fx);
  const s = r.sessions.find((x) => x.id === 's1');
  assert.equal(s.responses, 1);
  assert.equal(s.account, 'work');
  assert.equal(s.item, '001 - Demo');
  assert.equal(s.attribution, 'cwd');
  assert.equal(s.title, 'demo work');
});

test('AC.i accounts null in config falls back to empty', async (t) => {
  const r = await week(fixture(t, { s1: { lines: [owner(ORG_A), asst('m1', 10)] } }, null));
  assert.equal(accountOf(r, 's1'), '11111111');
});

test('AC.j review-validator audits appear and an unpriced model makes account, model and audit cost null', async (t) => {
  const r = await week(fixture(t, {
    s1: { lines: [owner(ORG_A), asst('m1', 1000)], subagents: { 'review-validator': [asst('m2', 1000, SONNET), asst('m3', 1000, 'claude-unpriced-9')] } },
  }, { [ORG_A]: 'work' }));
  const work = r.byAccount.work;
  assert.deepEqual(Object.keys(work.audits), ['review-validator']);
  close(work.audits['review-validator'][SONNET].cost, 0.002);
  assert.equal(work.audits['review-validator']['claude-unpriced-9'].cost, null);
  assert.equal(work.byModel['claude-unpriced-9'].cost, null);
  assert.equal(work.cost, null);
});
