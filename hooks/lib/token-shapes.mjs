// Token shapes shared by the sensitive-path guard and the commit guard. The patterns are built from pieces so this file
// holds no literal token prefix. tokenClass(text) returns the class of the first shape found, or null; the match itself
// is never returned, so a caller cannot log it by accident.
const START = '(?<![A-Za-z0-9])'; // a shape starts at a word edge: "task-force-..." is not a key
const SHAPES = [
  ['github-token', new RegExp(`${START}gh[pousr]_[A-Za-z0-9]{36}`)],
  ['github-pat', new RegExp(`${START}github_pat_[A-Za-z0-9_]{22,}`)],
  ['api-key', new RegExp(`${START}s${'k'}-[A-Za-z0-9_-]{20,}`)],
  ['aws-key', new RegExp(`${START}AK${'IA'}[0-9A-Z]{16}`)],
  ['slack-token', new RegExp(`${START}xox[bp]-[0-9A-Za-z-]{10,}`)],
  ['private-key', new RegExp(`${'-'.repeat(5)}BEGIN [A-Z ]*PRIVATE KEY`)],
];

export const tokenClass = (text) => SHAPES.find(([, re]) => re.test(text))?.[0] ?? null;
