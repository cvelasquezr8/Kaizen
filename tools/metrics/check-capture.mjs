// Live-capture check (raw JSON lines, no schema validation): exactly one `session` row for a session id in <itemDir>/metrics/ledger.jsonl.
// Usage: node check-capture.mjs <itemDir> <sessionId>   (exit 0 one row, 1 none or several, 2 bad usage)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function main(argv) {
  const [itemDir, id] = argv;
  if (!itemDir || !id) {
    console.error('usage: check-capture.mjs <itemDir> <sessionId>');
    return 2;
  }
  let raw = '';
  try { raw = fs.readFileSync(path.join(itemDir, 'metrics', 'ledger.jsonl'), 'utf8'); } catch { /* missing ledger: 0 rows */ }
  let n = 0;
  let skipped = 0;
  for (const l of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!l.trim()) continue;
    try {
      const r = JSON.parse(l);
      if (r?.kind === 'session' && String(r.id) === id) n++;
    } catch { skipped++; }
  }
  if (skipped) console.error(`check-capture: ${skipped} unreadable line${skipped === 1 ? '' : 's'} skipped`);
  if (n === 1) {
    console.log(`capture OK: 1 session row for ${id}`);
    return 0;
  }
  console.log(`capture FAIL: ${n} session rows for ${id}`);
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = main(process.argv.slice(2));
