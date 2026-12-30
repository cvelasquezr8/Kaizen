// What a lesson file of lessons/ lacks. The lesson check and the close rules both ask it here, so that they say the same
// words. Text in, problems out: it reads no file and runs nothing when imported.
import { shellWord } from './compliance.mjs';

const NEEDED = ['- Cue:', '- Evidence:', '- Probe result:'];

// The library of lessons/: the files whose name starts with a date.
export const LESSON_FILE = /^\d{4}-\d{2}-\d{2}-.*\.md$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const NEXT_STEP = /^(?:script|hook|none):\s*\S/;
// A value of a file as it is printed.
const shown = (value) => shellWord(value.slice(0, 80));

// The ladder of the library, over its files as [{ name, text }]. keys: each cue key with the names that carry it, in the order
// of the names, so that the later lesson is the one whose name sorts later. problems: one text for each name that has one.
// A second lesson of one key names the next step of the ladder; a file whose key is no slug counts for no key.
export function ladder(files) {
  const keys = new Map();
  const problems = new Map();
  for (const { name, text } of [...files].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    // The last such line of a file counts.
    const value = (label) => lines.findLast((line) => line.startsWith(`- ${label}:`))?.slice(label.length + 3).trim();
    const key = value('Cue key');
    if (key === undefined) problems.set(name, 'lacks - Cue key:');
    // The value is not told: it may be anything, a secret too, and the line is logged.
    else if (!SLUG.test(key)) problems.set(name, 'has a cue key that is no slug');
    if (problems.has(name)) continue;
    const names = keys.get(key) ?? [];
    keys.set(key, [...names, name]);
    if (!names.length) continue;
    const step = value('Next step');
    if (!step) problems.set(name, `is lesson ${names.length + 1} of the key ${shown(key)} and lacks - Next step: script:, hook: or none: with a path, "to build" or a reason`);
    else if (!NEXT_STEP.test(step)) problems.set(name, 'has a next step that is not script:, hook: or none: with a text');
  }
  return { keys, problems };
}

// { lacks, adoption }, each the words that follow the name of the file, or null. lacks: the lines the file does not have.
// adoption: what a lesson that says it was adopted has not shown.
export function lessonProblems(text) {
  const body = text.replace(/^\uFEFF/, '');
  const absent = NEEDED.filter((key) => !new RegExp(`^${key}`, 'm').test(body));
  const lines = body.split(/\r?\n/).map((line) => line.toLowerCase());
  // The value of the last line of a key, undefined with no such line. A later line replaces an earlier one, as a lesson that
  // is probed again keeps what it said before, and the indented lines right below it are part of it, without their list mark.
  const last = (key) => {
    const at = lines.findLastIndex((line) => line.startsWith(`- ${key}:`));
    if (at < 0) return undefined;
    const end = lines.findIndex((line, i) => i > at && !/^\s+\S/.test(line));
    const below = lines.slice(at + 1, end < 0 ? undefined : end).map((line) => line.replace(/^\s*(?:[-*+](?:\s+|$))?/, ''));
    return [lines[at].slice(key.length + 3), ...below].join(' ').trim();
  };
  const [probe, control] = [last('probe result'), last('control')];
  // A probe line that is not there is told as a line the file lacks, and is no empty result.
  const unmet = last('decision')?.startsWith('adopted')
    ? [(probe === '' || probe?.startsWith('unprobed')) && 'a probe result', (!control || control.startsWith('not run')) && 'a control run'].filter(Boolean)
    : [];
  return {
    lacks: absent.length ? `lacks ${absent.join(', ')}` : null,
    adoption: unmet.length ? `is adopted without ${unmet.join(' and ')}` : null,
  };
}
