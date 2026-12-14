// Backfill: writes task, close and tag rows (backfilled=yes) for tasks closed before the ledger existed.
// Usage: node backfill.mjs --map <map.json> [--root <items-root>]   (exit 0 done, 1 error; root defaults to KAIZEN_ITEMS_ROOT)
// Map: {"items": [{"dir": "<folder under root>", "tasks": [{"task", "type"}], "tags": [{"agent", "task", "round"}]}]}
// Idempotent: a row already in a ledger counts 0 and writes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { record, readLedger, normalize } from './ledger.mjs';

const USAGE = 'usage: node backfill.mjs --map <map.json> [--root <items-root>]';

// The item folder must be a folder inside the root: no absolute path, no `..` escape, not the root itself.
function itemPath(root, dir) {
  const rootAbs = path.resolve(root);
  const itemDir = typeof dir === 'string' ? path.resolve(rootAbs, dir) : '';
  const rel = path.relative(rootAbs, itemDir);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`item folder is outside the root: ${dir}`);
  return itemDir;
}

// Every row goes through the ledger's own input rules; the whole map first, so a bad entry writes nothing.
function validate(map, root) {
  if (!Array.isArray(map?.items)) throw new Error('map must be {"items": [...]}');
  const seen = new Set();
  for (const { dir, tasks = [], tags = [] } of map.items) {
    if (!fs.statSync(itemPath(root, dir), { throwIfNoEntry: false })?.isDirectory()) throw new Error(`item folder not found: ${dir}`);
    const check = (what, kind, fields) => {
      try { normalize(kind, { ...fields, backfilled: 'yes' }); } catch (e) { throw new Error(`${dir} ${what}: ${e.message}`); }
    };
    for (const { task, type } of tasks) {
      check(`${task}`, 'task', { task, type });
      check(`${task}`, 'close', { task });
      if (seen.has(`${dir}\0${task}`)) throw new Error(`${dir} ${task}: duplicate task in the map`);
      seen.add(`${dir}\0${task}`);
    }
    for (const { agent, task, round } of tags) check(`${task} tag ${agent}`, 'tag', { agent, task, round });
  }
}

// 1 when a row was written, 0 when the ledger already had it.
function add(itemDir, kind, fields) {
  try {
    record(itemDir, kind, { ...fields, backfilled: 'yes' });
    return 1;
  } catch (e) {
    if (e.code === 'REFUSED' && e.message.startsWith('duplicate ')) return 0;
    throw e;
  }
}

export function backfill(map, root) {
  validate(map, root);
  let added = 0;
  for (const { dir, tasks = [], tags = [] } of map.items) {
    const itemDir = itemPath(root, dir);
    for (const { task, type } of tasks) {
      try {
        added += add(itemDir, 'task', { task, type }) + add(itemDir, 'close', { task });
      } catch (e) { throw new Error(`${dir} ${task}: ${e.message}`); }
    }
    for (const { agent, task, round } of tags) {
      try {
        // The ledger does not refuse a second tag row, so look for it here.
        // Compare the normalized round: "1" and 1 are the same tag.
        const want = normalize('tag', { agent, task, round });
        if (readLedger(itemDir).rows.some((r) => r.kind === 'tag' && r.agent === want.agent && r.task === want.task && r.round === want.round)) continue;
        added += add(itemDir, 'tag', { agent, task, round });
      } catch (e) { throw new Error(`${dir} ${task} tag ${agent}: ${e.message}`); }
    }
  }
  return added;
}

export function main(argv) {
  let mapFile;
  let root = process.env.KAIZEN_ITEMS_ROOT;
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1];
    if ((argv[i] === '--map' || argv[i] === '--root') && v !== undefined && !v.startsWith('--')) {
      if (argv[i] === '--map') mapFile = v; else root = v;
      i++;
    } else { console.error(USAGE); return 1; }
  }
  if (!mapFile || !root) { console.error(USAGE); return 1; }
  try {
    console.log(`${backfill(JSON.parse(fs.readFileSync(mapFile, 'utf8')), root)} rows added`);
    return 0;
  } catch (e) { console.error(`backfill: ${e.message}`); return 1; }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = main(process.argv.slice(2));
