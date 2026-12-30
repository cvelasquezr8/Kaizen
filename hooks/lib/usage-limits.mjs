// The limits a session stops at and the reader of the usage file of its profile, shared by the quota stop of a new worker
// (../quota-guard) and by the session rule of the handoff (../task-close-check/session-rules.mjs).
import fs from 'node:fs';
import { configDir, usageFile } from '../../tools/usage/usage-file.mjs';

// Tokens of context a session hands off at: the line `Context limit:` of method/runtime.md.
export const CONTEXT_LIMIT = 600_000;

const FIVE_HOUR_LIMIT = 90;
const WEEKLY_LIMIT = 96;
const MAX_AGE_MINUTES = 15; // an older reading says too little about what is used now
const MINUTE_MS = 60_000;

// minutes: how long a window lasts.
export const WINDOWS = [
  { key: 'five_hour', label: '5-hour', limit: FIVE_HOUR_LIMIT, minutes: 5 * 60 },
  { key: 'seven_day', label: 'weekly', limit: WEEKLY_LIMIT, minutes: 7 * 24 * 60 },
];

// The windows of the usage file of this profile. No file, or one that is not JSON or has another form, holds no reading.
// Any other read error is thrown to the hook that asked.
export function readWindows() {
  try {
    return JSON.parse(fs.readFileSync(usageFile(configDir()), 'utf8'))?.windows ?? {};
  } catch (e) {
    if (e.code === 'ENOENT' || e instanceof SyntaxError) return {};
    throw e;
  }
}

// Why the reading of one window does not count at `now`, or nothing when it does. A reset time that is null or cannot be
// read is not a past one.
export function staleness(reading, now) {
  if (typeof reading?.usedPercent !== 'number') return 'is missing';
  if (Date.parse(reading.resetsAt) <= now) return 'is from a window that has reset';
  const age = now - Date.parse(reading.readAt);
  if (Number.isNaN(age)) return 'has no readable time';
  if (age < 0) return 'has a time in the future';
  // rounded up, so a reading just over the limit is never said to be as old as the limit
  if (age > MAX_AGE_MINUTES * MINUTE_MS) return `is ${Math.ceil(age / MINUTE_MS)} minutes old`;
  return null;
}
