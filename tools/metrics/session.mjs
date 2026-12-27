// Reads one Claude Code session (main thread + subagents) and rolls tokens and cost up per agent, role, task, round
// and model. Prices come from config.json; this file holds no price.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const FIELDS = ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h'];
const TAG = /^\[([A-Za-z0-9][A-Za-z0-9._-]*)(?:\/r([0-9]+))?\]/;
const DEFAULT_CONFIG = fileURLToPath(new URL('./config.json', import.meta.url));

// A UTF-8 BOM is not JSON; Windows editors add one.
const noBom = (s) => (s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s);

export const loadConfig = (configPath = DEFAULT_CONFIG) => JSON.parse(noBom(fs.readFileSync(configPath, 'utf8')));

export function parseTag(description) {
  const m = TAG.exec(description ?? '');
  return m ? { task: m[1], round: m[2] ? Number(m[2]) : 1 } : { task: 'untagged', round: null };
}

const zeroTokens = () => Object.fromEntries(FIELDS.map((f) => [f, 0]));
const addTokens = (a, b) => { for (const f of FIELDS) a[f] += b[f]; };

export function tokensOf(usage) {
  const cc = usage.cache_creation;
  const split = cc && (cc.ephemeral_5m_input_tokens !== undefined || cc.ephemeral_1h_input_tokens !== undefined);
  return {
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    cache_read: usage.cache_read_input_tokens ?? 0,
    cache_write_5m: split ? cc.ephemeral_5m_input_tokens ?? 0 : usage.cache_creation_input_tokens ?? 0,
    cache_write_1h: split ? cc.ephemeral_1h_input_tokens ?? 0 : 0,
  };
}

// null when the model has no price, or when speed is fast and the model has no fast price.
export function costOf(model, tokens, speed, prices) {
  const p = Object.hasOwn(prices, model) ? prices[model] : null;
  if (!p) return null;
  if (speed === 'fast' && !p.fast) return null;
  const prompt = tokens.input + tokens.cache_read + tokens.cache_write_5m + tokens.cache_write_1h;
  const set = speed === 'fast' ? p.fast : p.long_context && prompt > p.long_context.threshold ? p.long_context : p;
  return FIELDS.reduce((n, f) => n + tokens[f] * set[f], 0) / 1e6;
}

// One pass over a transcript: each message id counts once; the last cost-state line wins. The cutoff is the last line
// timestamp seen before that cost-state, so later responses can be told apart from the snapshot. The effort is the one
// most lines carry; on a tie, the one seen last; null when no line has one.
async function readTranscript(file, prices) {
  const seen = new Set();
  const perModel = new Map();
  const responses = [];
  const events = [];
  const efforts = new Map();
  let skipped = 0;
  let costState = null;
  let lastTs = null;
  let cutoff = null;
  let first = true;
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (let line of rl) {
    if (first) { line = noBom(line); first = false; }
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { skipped++; continue; }
    // Deleted before it is set again, so the map runs from the effort seen longest ago to the latest.
    if (typeof o?.effort === 'string') { const n = (efforts.get(o.effort) ?? 0) + 1; efforts.delete(o.effort); efforts.set(o.effort, n); }
    if (o?.type === 'cost-state') { costState = { totalCostUSD: o.totalCostUSD, modelUsage: o.modelUsage }; cutoff = lastTs; continue; }
    if (o?.timestamp) {
      lastTs = Date.parse(o.timestamp);
      // Only user and assistant lines are activity; queue, system, attachment and other lines would bridge idle gaps.
      if (Number.isFinite(lastTs) && (o.type === 'user' || o.type === 'assistant')) events.push(lastTs);
    }
    const m = o?.type === 'assistant' ? o.message : null;
    if (!m?.usage || m.model === '<synthetic>' || seen.has(m.id)) continue;
    seen.add(m.id);
    const tokens = tokensOf(m.usage);
    const cost = costOf(m.model, tokens, m.usage.speed, prices);
    responses.push({ model: m.model, cost, ts: o.timestamp ? Date.parse(o.timestamp) : null });
    const acc = perModel.get(m.model) ?? { tokens: zeroTokens(), responses: 0, cost_priced: 0, unpriced: false };
    addTokens(acc.tokens, tokens);
    acc.responses++;
    if (cost === null) acc.unpriced = true; else acc.cost_priced += cost;
    perModel.set(m.model, acc);
  }
  const effort = [...efforts].reduce((best, e) => (best && best[1] > e[1] ? best : e), null)?.[0] ?? null;
  return { perModel, responses, events, skipped, costState, cutoff, effort };
}

// Whether the launch named the agent's model; null when the meta file does not say.
const namedModelOf = (meta) => (meta.launchedOnNamedModel === true ? true : meta.modelNotNamed === true || meta.launchedWithDefaults === true ? false : null);

// Wall is last - first over the sorted events (a clock jump cannot add time); gaps strictly below the cutoff are active.
function spans(events, cutoffMs) {
  if (!events.length) return { wallMs: null, activeMs: null, waitingMs: null };
  const ts = [...events].sort((x, y) => x - y);
  let activeMs = 0;
  for (let i = 1; i < ts.length; i++) {
    const gap = ts[i] - ts[i - 1];
    if (gap < cutoffMs) activeMs += gap;
  }
  const wallMs = ts[ts.length - 1] - ts[0];
  return { wallMs, activeMs, waitingMs: wallMs - activeMs };
}

// An absent meta file leaves the agent unnamed. So does a damaged one, unless the caller is strict: without it the agent
// loses its tag, and a total for a task would leave its tokens out in silence.
function readMeta(file, strict) {
  try {
    const meta = JSON.parse(noBom(fs.readFileSync(file, 'utf8')));
    return meta && typeof meta === 'object' ? meta : {};
  } catch (e) {
    if (strict && e.code !== 'ENOENT') throw new Error(`agent meta unreadable: ${file}: ${e.message}`);
    return {};
  }
}

function resolveTarget(target, claudeHome) {
  if (target.endsWith('.jsonl')) {
    if (!fs.existsSync(target)) throw new Error(`session not found: ${target}`);
    return target;
  }
  // The id becomes part of a path: no separators and no `..`.
  if (!/^[A-Za-z0-9._-]+$/.test(target) || target.includes('..')) throw new Error(`session not found: ${target}`);
  const root = path.join(claudeHome, 'projects');
  const hits = fs.existsSync(root)
    ? fs.readdirSync(root).map((d) => path.join(root, d, `${target}.jsonl`)).filter((f) => fs.existsSync(f))
    : [];
  if (!hits.length) throw new Error(`session not found: ${target}`);
  if (hits.length > 1) throw new Error(`${hits.length === 2 ? 'two' : hits.length} matches for ${target}: ${hits.join(', ')}`);
  return hits[0];
}

// A rollup of agent-like entries; cost is null when any part is unpriced.
function rollup(items) {
  const s = { agents: items.length, responses: 0, tokens: zeroTokens(), cost: 0, cost_priced: 0 };
  for (const i of items) {
    s.responses += i.responses;
    addTokens(s.tokens, i.tokens);
    s.cost_priced += i.cost_priced;
    s.cost = s.cost === null || i.cost === null ? null : s.cost + i.cost;
  }
  return s;
}

// Keys come from transcripts and meta files, so every keyed grouping uses a Map.
const group = (items, keyOf) => {
  const g = new Map();
  for (const i of items) { const k = keyOf(i); g.set(k, [...(g.get(k) ?? []), i]); }
  return Object.fromEntries([...g].map(([k, v]) => [k, rollup(v)]));
};

export async function readSession(target, { claudeHome = path.join(os.homedir(), '.claude'), configPath, overrides = {}, strictMeta = false } = {}) {
  const config = loadConfig(configPath);
  const prices = config.prices;
  const cutoffMs = config.idleCutoffMs ?? loadConfig().idleCutoffMs;
  const file = resolveTarget(target, claudeHome);
  const session = path.basename(file, '.jsonl');
  const transcripts = [{ id: 'main', role: 'orchestrator', description: '', namedModel: null, file }];
  const subDir = path.join(path.dirname(file), session, 'subagents');
  if (fs.existsSync(subDir)) {
    for (const f of fs.readdirSync(subDir).filter((n) => /^agent-.+\.jsonl$/.test(n)).sort()) {
      const meta = readMeta(path.join(subDir, f.replace(/\.jsonl$/, '.meta.json')), strictMeta);
      transcripts.push({ id: f.slice(6, -6), role: meta.agentType ?? 'unknown', description: meta.description ?? '', namedModel: namedModelOf(meta), file: path.join(subDir, f) });
    }
  }

  let skipped_lines = 0;
  let costState = null;
  let cutoff = null;
  const allResponses = [];
  const modelAgents = new Map();
  const modelSums = new Map();
  const agents = [];
  const agentEvents = [];
  let mainTs = [];
  // Only a tag keyed by the session id tags the main thread; one keyed `main` stays ignored.
  const mainTag = Object.hasOwn(overrides, session) && overrides[session] ? { task: overrides[session].task, round: overrides[session].round ?? 1 } : null;
  for (const t of transcripts) {
    // An error after the file was opened names no file.
    const r = await readTranscript(t.file, prices).catch((e) => { if (!e.path) e.message = `${e.message}: ${t.file}`; throw e; });
    skipped_lines += r.skipped;
    if (t.id === 'main') { costState = r.costState; cutoff = r.cutoff; mainTs = r.responses.map((x) => x.ts).filter(Number.isFinite); }
    agentEvents.push(r.events);
    for (const x of r.responses) allResponses.push(x);
    const ov = Object.hasOwn(overrides, t.id) ? overrides[t.id] : undefined;
    const tag = t.id === 'main' ? mainTag ?? { task: 'untagged', round: null } : ov ? { task: ov.task, round: ov.round ?? 1 } : parseTag(t.description);
    const parts = [...r.perModel.values()];
    const a = { id: t.id, role: t.role, ...tag, description: t.description, effort: r.effort, namedModel: t.namedModel, models: [...r.perModel.keys()], unpriced: [...r.perModel].filter(([, p]) => p.unpriced).map(([m]) => m), ...rollup(parts), ...spans(r.events, cutoffMs) };
    delete a.agents;
    a.cost = parts.some((p) => p.unpriced) ? null : a.cost_priced;
    agents.push(a);
    for (const [model, p] of r.perModel) {
      modelSums.set(model, [...(modelSums.get(model) ?? []), { responses: p.responses, tokens: p.tokens, cost_priced: p.cost_priced, cost: p.unpriced ? null : p.cost_priced }]);
      modelAgents.set(model, (modelAgents.get(model) ?? 0) + 1);
    }
  }

  const byModelMap = new Map();
  const unpriced = [];
  for (const [model, parts] of modelSums) {
    const s = rollup(parts);
    s.agents = modelAgents.get(model);
    byModelMap.set(model, s);
    if (s.cost === null) unpriced.push({ model, tokens: s.tokens });
  }
  const byModel = Object.fromEntries(byModelMap);

  const costCheck = [];
  if (costState) {
    for (const model of new Set([...Object.keys(byModel), ...Object.keys(costState.modelUsage ?? {})])) {
      // Responses stamped after the snapshot cannot be in the reported cost.
      const mine = allResponses.filter((x) => x.model === model);
      const isLate = (x) => cutoff !== null && x.ts !== null && x.ts > cutoff;
      const sum = (xs) => xs.reduce((n, x) => n + (x.cost ?? 0), 0);
      const after_cost_state = sum(mine.filter(isLate));
      // An unpriced response makes the whole model n/a: a partial sum would read as a measured cost.
      const computed = mine.some((x) => x.cost === null) ? null : sum(mine.filter((x) => !isLate(x)));
      const reported = (Object.hasOwn(costState.modelUsage ?? {}, model) ? costState.modelUsage[model]?.costUSD : 0) ?? 0;
      costCheck.push({ model, computed, reported, diff_pct: computed !== null && reported ? ((computed - reported) / reported) * 100 : null, unattributed: computed === null ? null : reported - computed, after_cost_state });
    }
  }

  // Time per task and round: its tagged agents plus the main-thread responses attributed to it. A response goes to the
  // tagged agent that started last before it and ended less than the cutoff before it; otherwise to orchestration.
  const groups = new Map();
  const groupOf = (task, round) => {
    const key = JSON.stringify([task, round]);
    if (!groups.has(key)) groups.set(key, { task, round, ts: [] });
    return groups.get(key);
  };
  const tagged = [];
  agents.forEach((a, i) => {
    const ts = agentEvents[i];
    if (a.id === 'main' || a.task === 'untagged' || !ts.length) return;
    const g = groupOf(a.task, a.round);
    for (const x of ts) g.ts.push(x);
    tagged.push({ task: a.task, round: a.round, start: ts.reduce((m, x) => Math.min(m, x), Infinity), end: ts.reduce((m, x) => Math.max(m, x), -Infinity) });
  });
  for (const t of mainTs) {
    let best = null;
    for (const g of tagged) if (g.start < t && t - g.end < cutoffMs && (!best || g.start >= best.start)) best = g;
    groupOf(best?.task ?? mainTag?.task ?? 'orchestration', best ? best.round : mainTag?.round ?? null).ts.push(t);
  }
  const durations = [...groups.values()].map((g) => ({ task: g.task, round: g.round, ...spans(g.ts, cutoffMs) }));

  return {
    session, file, agents,
    byRole: group(agents, (a) => a.role),
    byTask: group(agents, (a) => a.task),
    byTaskRound: group(agents, (a) => `${a.task}/${a.round ?? '-'}`),
    byModel, total: rollup(agents), unpriced, skipped_lines, costState, costCheck,
    noTimestamps: agentEvents.filter((e) => !e.length).length, idleCutoffMs: cutoffMs, durations,
  };
}

// Computed above reported by more than 0.5% (a reported 0 with any computed cost also counts).
export const isOvercount = (c) => c.computed !== null && c.computed > c.reported * 1.005;

// Rounds to d decimals without printing a negative zero.
const fix = (n, d) => n.toFixed(d).replace(/^-(0\.0+)$/, '$1');

export function costCheckLines(s) {
  if (!s.costState) return ['cost-check: no cost-state in session'];
  return s.costCheck.map((c) => `cost-check: ${c.model} computed ${c.computed === null ? 'n/a' : c.computed.toFixed(4)} reported ${c.reported.toFixed(4)} diff ${c.diff_pct === null ? 'n/a' : `${fix(c.diff_pct, 1)}%`} unattributed ${c.unattributed === null ? 'n/a' : fix(c.unattributed, 4)}${c.after_cost_state > 0 ? ` after_cost_state ${c.after_cost_state.toFixed(4)}` : ''}`);
}

const money = (n) => (n === null ? 'n/a' : n.toFixed(4));
function table(head, rows) {
  const all = [head, ...rows].map((r) => r.map(String));
  const w = head.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  return all.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join('  ').trimEnd()).join('\n');
}
const sumRow = (name, s) => [name, s.agents, s.responses, ...FIELDS.map((f) => s.tokens[f]), money(s.cost)];
const SUM_HEAD = ['Agents', 'Responses', 'Input', 'Output', 'Cache read', 'Cache write 5m', 'Cache write 1h', 'Cost'];

// Subagent runs with no task tag; they cannot be attributed to a task until someone tags them. Empty when none.
export function untaggedLines(agents) {
  const runs = agents.filter((a) => a.id !== 'main' && a.task === 'untagged');
  return runs.length ? [`${runs.length} subagent runs untagged:`, ...runs.map((a) => `- ${a.description.replace(/\s+/g, ' ').trim() || '(no description)'}`)] : [];
}

export function formatText(s) {
  const section = (title, first, map) => `${title}\n${table([first, ...SUM_HEAD], Object.entries(map).map(([k, v]) => sumRow(k, v)))}`;
  const out = [
    `Session ${s.session} (${s.agents.length} agents, ${s.skipped_lines} skipped lines)`,
    section('By role', 'Role', s.byRole),
    section('By task and round', 'Task/round', s.byTaskRound),
    section('By model', 'Model', s.byModel),
    section('Total', 'All', { total: s.total }),
  ];
  if (s.unpriced.length) out.push(`Unpriced models (cost n/a): ${s.unpriced.map((u) => u.model).join(', ')}; priced part ${money(s.total.cost_priced)}`);
  out.push(costCheckLines(s).join('\n'));
  if (untaggedLines(s.agents).length) out.push(untaggedLines(s.agents).join('\n'));
  return out.join('\n\n');
}
