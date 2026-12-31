// The state file the item hook keeps for a session, one key for each item the session has named. The hook writes it and a guard
// reads it: its path and the reading live here, so both mean the same file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_BYTES = 64 * 1024; // a few ids and hashes: anything larger is not this file

export const sessionStateFile = (sid) => path.join(os.tmpdir(), 'claude-item-context', `${String(sid).replace(/[^\w-]/g, '_')}.json`);

// The ids of the items the session has named. It never throws: a guard that cannot read the file goes on as if no item was named.
export function sessionItems(sid) {
  if (!sid) return [];
  try {
    const file = sessionStateFile(sid);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return []; // only a regular file is opened: reading a pipe would never end
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return state && typeof state === 'object' && !Array.isArray(state) ? Object.keys(state) : [];
  } catch {
    return [];
  }
}
