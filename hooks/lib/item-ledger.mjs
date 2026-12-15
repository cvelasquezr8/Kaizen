// Appends one row to the ledger of an item folder, for hooks that record rows on their own.
// Imported on demand by the callers, so a broken tools folder is one stderr line there, not a dead hook.
import fs from 'node:fs';
import path from 'node:path';

// `key` is the field that names the row (session: id, close: task). Returns the row written, or null when the ledger
// already has a row of that kind with that key: a repeat is the normal case and must never wait for a writer.
// Throws when a link would carry the write out of the item folder or when the ledger refuses the row.
export async function recordInItem(itemDir, kind, fields, key) {
  const { record, readLedger } = await import('../../tools/metrics/ledger.mjs');
  // A link at metrics/ or at the ledger must not carry the write out of the item folder.
  const realItem = fs.realpathSync(itemDir);
  for (const p of [path.join(itemDir, 'metrics'), path.join(itemDir, 'metrics', 'ledger.jsonl')]) {
    let real;
    try {
      real = fs.realpathSync(p);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    const r = path.relative(realItem, real);
    if (r.startsWith('..') || path.isAbsolute(r)) throw new Error('ledger path outside the item folder');
  }
  // Checked without the lock: a row already recorded is the normal case.
  if (readLedger(itemDir).rows.some((x) => x.kind === kind && x[key] === fields[key])) return null;
  try {
    return record(itemDir, kind, fields);
  } catch (err) {
    // Lost a race with another writer of the same row.
    if (err.message.startsWith(`duplicate ${kind}:`)) return null;
    throw err;
  }
}
