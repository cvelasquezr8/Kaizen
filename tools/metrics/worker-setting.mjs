// Reads the setting a plan task declares for its worker: `worker <model>/<effort>`, plus one
// `-> <model>/<effort> (<event>)` link per relaunch. Every tool that reads the token imports this parser.
const MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// The word on its own: `non-worker` is another word.
// The effort takes its `.` and `/` tails, so that `high.extra` is not read as `high`; a relaunch needs an event that says something.
const TOKEN = /(?<![\w-])worker\s+([\w.-]+)\/([\w-]+(?:[./][\w-]+)*)/g;
const LINK = /^\s*->\s*([\w.-]+)\/([\w-]+)\s*\(\s*[^\s)][^)]*\)/;

// null when the text has no `worker x/y` pair; { ok: false } when the setting cannot be read: a model, an effort or a link
// is wrong, so that a bad chain is never taken for a shorter good one, or there are two settings and which one holds
// cannot be told. Else { ok: true, settings: ['sonnet/low', ...] } in the order declared.
export function parseWorkerSetting(text) {
  const pairs = [...text.matchAll(TOKEN)];
  if (!pairs.length) return null;
  // `worker tools/metrics` is prose: a pair is a setting when its model or its effort is a known one.
  const tokens = pairs.filter((p) => MODELS.includes(p[1]) || EFFORTS.includes(p[2]));
  if (tokens.length !== 1) return { ok: false };
  let [m] = tokens;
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

// A row launches no worker, and needs no setting, when a `;` item of its Detail starts with the word `inline` and names no worker,
// and no item starts with `worker`. One that declares a setting all the same is judged by it.
export function isInlineRow(detail) {
  const items = detail.split(';').map((item) => item.trim());
  return items.some((item) => /^inline(?![\w-])/.test(item) && !/(?<![\w-])worker(?![\w-])/.test(item))
    && !items.some((item) => /^worker(?![\w-])/.test(item))
    && parseWorkerSetting(detail) === null;
}
