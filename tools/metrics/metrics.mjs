#!/usr/bin/env node
// Factory metrics CLI. One command per task; this file only dispatches.
import { fileURLToPath } from 'node:url';
import { readSession, formatText, isOvercount } from './session.mjs';

const USAGE = 'usage: node metrics.mjs session <session-id|file.jsonl> [--claude-home <dir>] [--json] [--check-cost]';

async function session(args) {
  let claudeHome;
  let json = false;
  let check = false;
  let target;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--claude-home') claudeHome = args[++i];
    else if (args[i] === '--json') json = true;
    else if (args[i] === '--check-cost') check = true;
    else if (args[i].startsWith('--') || target) { console.error(USAGE); return 1; }
    else target = args[i];
  }
  if (!target || (args.includes('--claude-home') && !claudeHome)) { console.error(USAGE); return 1; }
  let s;
  try { s = await readSession(target, claudeHome ? { claudeHome } : {}); } catch (e) { console.error(e.message); return 1; }
  console.log(json ? JSON.stringify(s, null, 2) : formatText(s));
  return check && s.costCheck.some(isOvercount) ? 1 : 0;
}

export async function main(argv) {
  switch (argv[0]) {
    case 'session': return session(argv.slice(1));
    default: console.error(USAGE); return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
