// Reads the setting a plan task declares for its worker: `worker <model>/<effort>`, plus one
// `-> <model>/<effort> (<event>)` link per relaunch. Every tool that reads the token imports this parser.
const MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const TOKEN = /\bworker\s+([\w.-]+)\/([\w-]+)/;
const LINK = /^\s*->\s*([\w.-]+)\/([\w-]+)\s*\([^)]*\)/;

// null when the text has no token; { ok: false } when a model, an effort or a link cannot be read, so that a bad chain
// is never taken for a shorter good one; else { ok: true, settings: ['sonnet/low', ...] } in the order declared.
export function parseWorkerSetting(text) {
  let m = TOKEN.exec(text);
  if (!m) return null;
  let rest = text.slice(m.index + m[0].length);
  const settings = [];
  while (m) {
    if (!MODELS.includes(m[1]) || !EFFORTS.includes(m[2])) return { ok: false };
    settings.push(`${m[1]}/${m[2]}`);
    m = LINK.exec(rest);
    if (m) rest = rest.slice(m[0].length);
  }
  return /^\s*->/.test(rest) ? { ok: false } : { ok: true, settings };
}
