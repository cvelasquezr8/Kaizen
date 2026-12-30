// What a lesson file of lessons/ lacks. The lesson check and the close rules both ask it here, so that they say the same
// words. Text in, problems out: it reads no file and runs nothing when imported.
const NEEDED = ['- Cue:', '- Evidence:', '- Probe result:'];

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
