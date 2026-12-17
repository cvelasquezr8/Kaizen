// Event-preserving transcript scan for the liveness check. It streams Claude Code transcripts once and returns
// one event per action, never aggregated, so a caller can match each trigger with the run it should have caused.
//
//   node checks/liveness-scan.mjs [--projects <dir>] [--since YYYY-MM-DD] [--json] | --self-test
//
// Event: { session, time, type, name, id, outcome, background } with type one of
//   tool_use      every invocation; outcome executed | denied | rejected | invalid | unknown (no result yet). A denied or
//                 rejected call still triggered the PreToolUse guards, so it stays a trigger; an invalid call
//                 (tool_use_error: refused by the harness's own input validation) never reached them, so it is not.
//   agent_launch  an executed Agent call; background is true only when its result has status async_launched.
//   hook_failure  an error result with the harness prefix; name is the hook number, outcome failed | timed out.
//   skill, agent, run   executed only: Skill call or /<name>, subagent_type, node running a tools/ or checks/ script.
//   prompt        a user prompt; only session, time and id are kept.
//   request       { session, time, type, name, id }: a prompt that names an on-request component. name is the component id
//                 from the `requests` option ({ [componentId]: regex source, case-insensitive }); id is the prompt uuid.
//                 Prompts whose trimmed text starts with < (cross-session messages, task notifications, command wrappers)
//                 are not the owner asking and never match (each text block of a prompt is judged alone); neither does a
//                 compaction summary (it quotes earlier prompts), nor does any prompt of a subagent transcript (it is the
//                 orchestrator's brief).
// Only tool names, ids, subagent types, skill names, component ids and Kaizen script paths are emitted, never command or prompt text.
// A run starts a shell segment (not quotes, `node -e` text, printf text or heredoc bodies); test runs (--test,
// *.test.mjs), --help and SKILL.md reads are not runs. A replayed tool_use id or api-request-blob line is not a
// second event. An unreadable folder or file throws; malformed lines are counted and skipped.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// Splits a shell command into executed segments: unquoted &&, ||, ;, |, newlines split; heredoc bodies are dropped.
export function shellSegments(cmd) {
  const segs = [];
  let cur = '';
  let q = null;
  const heredocs = [];
  const lines = cmd.split('\n');
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { cur += ch; if (ch === q) q = null; else if (ch === '\\' && q === '"') cur += line[++i] ?? ''; continue; }
      if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
      if (ch === '\\') { cur += ch + (line[++i] ?? ''); continue; }
      const hd = line[i - 1] !== '<' && /^<<-?(?!<)\s*(['"]?)([A-Za-z_][\w.-]*)\1/.exec(line.slice(i)); // not <<< or $((1<<2))
      if (hd) { heredocs.push(hd[2]); i += hd[0].length - 1; continue; }
      if (ch === ';' || ch === '|' || (ch === '&' && line[i + 1] === '&')) { segs.push(cur); cur = ''; if (line[i + 1] === ch) i++; continue; }
      cur += ch;
    }
    if (q) { cur += '\n'; continue; } // a quoted string spans lines: still one segment
    segs.push(cur); cur = '';
    while (heredocs.length) { const end = heredocs.shift(); while (li + 1 < lines.length && lines[li + 1].trim() !== end) li++; li++; }
  }
  if (cur) segs.push(cur);
  return segs.map((s) => s.trim()).filter(Boolean);
}

// Returns { flags, kind, name, file } when a segment runs a Kaizen tools/checks/hooks script with node, else null.
export function nodeRun(seg) {
  const s = seg.replace(/^(?:\w+=\S*\s+)*(?:timeout\s+\d+\s+)?/, '');
  const m = /^node(?:\.exe)?\s+((?:--?[\w-]+(?:=\S+)?\s+)*)(["']?)([^"'\s]*(?:\s[^"'\s]*)*?)\2(?:\s|$)/.exec(s);
  if (!m) return null;
  const target = m[3].replace(/\\/g, '/');
  const t = /(?:^|\/)(tools|checks|hooks)\/([\w.-]+)(?:\/([\w.-]+))?$/.exec(target);
  if (!t) return null;
  return { flags: m[1], kind: t[1], name: t[2], file: t[3] };
}

// Script paths (`tools/<dir>/<file>.mjs`, `checks/<file>.mjs`) a command really runs; not tests, --help or hooks.
function runNames(cmd) {
  const names = [];
  for (const seg of shellSegments(cmd)) {
    const r = nodeRun(seg);
    if (!r || r.kind === 'hooks' || /--test\b/.test(r.flags) || /\s--help\b/.test(seg)) continue;
    const script = r.file ?? r.name;
    if (script.endsWith('.mjs') && !script.endsWith('.test.mjs')) names.push(`${r.kind}/${r.name}${r.file ? `/${r.file}` : ''}`);
  }
  return names;
}

const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x.text || '').join(' ') : '');
const DENIED = /^\s*(\w+:\w*\s+hook (error|blocking error)|Permission to use)/;
const REJECTED = /doesn't want to proceed|was rejected/;
const INVALID = /^\s*<tool_use_error>/; // the harness refused the call while validating it, before any PreToolUse hook ran
const HOOK_FAIL = /^\s*\w+(?::\w+)?\s+hook (?:error|blocking error):\s*\[command hook (\d+)\]:\s*(failed|timed out)/;

async function* readLines(file) {
  const stream = fs.createReadStream(file);
  const failed = new Promise((_, reject) => stream.once('error', reject)); // readline does not forward input errors
  failed.catch(() => {});
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const it = rl[Symbol.asyncIterator]();
  for (;;) {
    const next = await Promise.race([it.next(), failed]);
    if (next.done) return;
    yield next.value;
  }
}

function transcriptFiles(projectsDir) {
  const files = [];
  for (const d of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = path.join(projectsDir, d.name);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name.endsWith('.jsonl')) files.push(p);
      const sub = path.join(p, 'subagents');
      if (e.isDirectory() && fs.existsSync(sub)) for (const s of fs.readdirSync(sub)) if (s.endsWith('.jsonl')) files.push(path.join(sub, s));
    }
  }
  return files;
}

// Reads every transcript touched since `since` (Date, ms or date string; default: the 7 days before `now`, which
// defaults to the current time and is injectable so a test gets the same window on any day) and returns
// { files, events, malformed, sessions }; sessions maps each main transcript's session to its first timestamp, read
// even when that is older than the window (when the session started, for evidence only newer sessions can have).
export async function scan({ projectsDir = path.join(os.homedir(), '.claude', 'projects'), since, now = Date.now(), requests = {} } = {}) {
  const sinceMs = since === undefined ? new Date(now).getTime() - 7 * 864e5 : new Date(since).getTime();
  const asks = Object.entries(requests).map(([id, src]) => [id, new RegExp(src, 'i')]);
  const events = [];
  let files = 0;
  let malformed = 0;
  const sessions = {};
  for (const f of transcriptFiles(projectsDir)) {
    if (fs.statSync(f).mtimeMs < sinceMs) continue;
    files++;
    const fileSession = path.basename(path.basename(path.dirname(f)) === 'subagents' ? path.dirname(path.dirname(f)) : f, '.jsonl');
    const pending = new Map(); // tool_use id -> { make(outcome, background), ... } waiting for its result
    const seen = new Set();
    const isSub = path.basename(path.dirname(f)) === 'subagents';
    let started = isSub; // only main transcripts say when a session started
    for await (const line of readLines(f)) {
      if (!started) { // the first line with a time, even one before the window
        let first = null;
        try { first = JSON.parse(line); } catch { /* a malformed line is counted below when it matches */ }
        if (first?.timestamp) {
          started = true;
          const s = first.sessionId || fileSession;
          if (!(s in sessions) || first.timestamp < sessions[s]) sessions[s] = first.timestamp;
        }
      }
      if (!/tool_use|tool_result|<command-name>|"type":"user"/.test(line)) continue;
      let o;
      try { o = JSON.parse(line); } catch { malformed++; continue; }
      if (o.type !== 'user' && o.type !== 'assistant') continue; // drops api-request-blob replays
      const time = o.timestamp || '';
      if (!time || Date.parse(time) < sinceMs) continue;
      const session = o.sessionId || fileSession;
      const ev = (type, name, id, outcome = null, background = false, at = time) => events.push({ session, time: at, type, name, id, outcome, background });
      const content = o.message?.content;
      if (o.type === 'user' && !o.isMeta && !o.toolUseResult) {
        const txt = text(content);
        const cm = /<command-name>\/?([\w:-]+)<\/command-name>/.exec(txt);
        if (cm) ev('skill', cm[1].split(':').pop(), o.uuid, 'executed');
        if (typeof content === 'string' || (Array.isArray(content) && content.some((c) => c.type === 'text'))) {
          ev('prompt', null, o.uuid);
          // Each text block is judged alone: the owner's words can follow a <system-reminder> block. A compaction summary
          // quotes every earlier prompt, so it is never a request.
          const blocks = (typeof content === 'string' ? [content] : content.filter((c) => c.type === 'text').map((c) => c.text || '')).map((b) => b.trim()).filter((b) => !b.startsWith('<'));
          if (!isSub && !o.isCompactSummary) for (const [name, re] of asks) if (blocks.some((b) => re.test(b))) events.push({ session, time, type: 'request', name, id: o.uuid });
        }
      }
      if (!Array.isArray(content)) continue;
      for (const c of content) {
        if (c.type === 'tool_result') {
          const p = pending.get(c.tool_use_id);
          if (!p) continue;
          pending.delete(c.tool_use_id);
          const t = text(c.content);
          const outcome = !c.is_error ? 'executed' : DENIED.test(t) ? 'denied' : REJECTED.test(t) ? 'rejected' : INVALID.test(t) ? 'invalid' : 'executed';
          const hm = c.is_error && HOOK_FAIL.exec(t);
          if (hm) ev('hook_failure', hm[1], c.tool_use_id, hm[2], false, time);
          p(outcome, o.toolUseResult?.status === 'async_launched');
          continue;
        }
        if (c.type !== 'tool_use' || seen.has(c.id)) continue;
        seen.add(c.id);
        const inp = c.input || {};
        const derived = []; // [type, name] events that exist only when the call really executed
        if (c.name === 'Skill' && inp.skill) derived.push(['skill', String(inp.skill).split(':').pop()]);
        if ((c.name === 'Agent' || c.name === 'Task') && inp.subagent_type) derived.push(['agent', String(inp.subagent_type).split(':').pop()], ['agent_launch', inp.subagent_type]);
        if (c.name === 'Bash' || c.name === 'PowerShell') for (const n of runNames(String(inp.command || ''))) derived.push(['run', n]);
        pending.set(c.id, (outcome, background) => {
          ev('tool_use', c.name, c.id, outcome);
          if (outcome === 'executed') for (const [type, name] of derived) ev(type, name, c.id, 'executed', type === 'agent_launch' && background);
        });
      }
    }
    for (const finish of pending.values()) finish('unknown', false); // no result: still a trigger
  }
  events.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  return { files, events, malformed, sessions };
}

function selfTest() {
  const eq = (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) { console.error(`SELF-TEST FAIL ${what}: ${JSON.stringify(a)}`); process.exit(1); } };
  const runs = (cmd) => shellSegments(cmd).map(nodeRun).filter(Boolean).map((r) => `${r.kind}/${r.name}/${r.file || ''}`);
  eq(runs('cd x && node D:/K/tools/metrics/metrics.mjs record a'), ['tools/metrics/metrics.mjs'], 'plain run');
  eq(runs('node "D:/A B/checks/check-core.mjs" | tail -3'), ['checks/check-core.mjs/'], 'quoted path with a space');
  eq(runs('node -e "require(\'x\'); node tools/judge/judge.mjs"'), [], 'node -e text');
  eq(runs('printf "node checks/check-hooks.mjs\\n" > f'), [], 'printf text');
  eq(runs("cat > f <<'EOF'\nnode checks/check-catalog.mjs\nEOF\nnode tools/plan-lint/plan-lint.mjs x"), ['tools/plan-lint/plan-lint.mjs'], 'heredoc body skipped');
  eq(runs('node --test tools/judge/judge.test.mjs'), ['tools/judge/judge.test.mjs'], 'test run is parsed (flags carry --test)');
  eq(runs('T=1 node C:\\K\\tools\\watchdog\\watchdog.mjs f'), ['tools/watchdog/watchdog.mjs'], 'env prefix and backslashes');
  eq(runs('cat <<< "x"\nnode tools/metrics/metrics.mjs report d'), ['tools/metrics/metrics.mjs'], 'here-string is not a heredoc');
  eq(runs('echo $((1<<2))\nnode tools/metrics/metrics.mjs report d'), ['tools/metrics/metrics.mjs'], 'shift is not a heredoc');
  eq(runs('node tools/audit-packet/audit-packet.mjs --help'), ['tools/audit-packet/audit-packet.mjs'], 'help is parsed; runNames skips it');
  eq(runNames('node --test tools/judge/judge.test.mjs; node tools/judge/judge.test.mjs; node tools/audit-packet/audit-packet.mjs --help'), [], 'tests and help are not runs');
  eq(runNames('node hooks/danger-guard/danger-guard.mjs; node checks/check-core.mjs'), ['checks/check-core.mjs'], 'hooks are not runs');
  eq(runNames('node -e "node tools/judge/judge.mjs"'), [], 'node -e is not a run');
  console.log('SELF-TEST OK: 13 cases');
}

function main(argv) {
  const usage = (msg) => { console.error(`SCAN USAGE: ${msg}\nnode checks/liveness-scan.mjs [--projects <dir>] [--since YYYY-MM-DD] [--json] | --self-test`); process.exit(2); };
  if (argv[0] === '--self-test') { selfTest(); return; }
  const o = { json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') o.json = true;
    else if (argv[i] === '--projects' || argv[i] === '--since') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) usage(`${argv[i]} needs a value`);
      o[argv[i].slice(2)] = argv[++i];
    } else usage(`unknown argument ${argv[i]}`);
  }
  if (o.since !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(o.since) || Number.isNaN(Date.parse(o.since)))) usage('--since must be YYYY-MM-DD');
  scan({ projectsDir: o.projects, since: o.since }).then((r) => {
    console.log(o.json ? JSON.stringify(r) : `SCAN OK: ${r.files} transcript files, ${r.events.length} events`);
  }, (e) => { console.error(`SCAN FAIL: ${e.code || ''} ${e.message}`.replace('FAIL:  ', 'FAIL: ')); process.exit(1); });
}

if (path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1] || '').toLowerCase()) main(process.argv.slice(2));
