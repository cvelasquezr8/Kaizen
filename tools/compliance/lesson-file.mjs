// What a lesson file of lessons/ lacks. The lesson check and the close rules both ask it here, so that they say the same
// words. Text in, problems out: it reads no file and runs nothing when imported.
const NEEDED = ['- Cue:', '- Evidence:', '- Probe result:'];

// { lacks, adoption }, each the words that follow the name of the file, or null. lacks: the lines the file does not have.
// adoption: what a lesson that says it was adopted has not shown.
export function lessonProblems(text) {
  const body = text.replace(/^\uFEFF/, '');
  const absent = NEEDED.filter((key) => !new RegExp(`^${key}`, 'm').test(body));
  const lines = body.split(/\r?\n/).map((line) => line.toLowerCase());
  // A later line replaces an earlier one, as a lesson that is probed again keeps what it said before.
  const last = (key) => lines.findLast((line) => line.startsWith(`- ${key}:`))?.slice(key.length + 3).trim() ?? '';
  const [probe, control] = [last('probe result'), last('control')];
  const unmet = last('decision').startsWith('adopted')
    ? [(!probe || probe.startsWith('unprobed')) && 'a probe result', (!control || control.startsWith('not run')) && 'a control run'].filter(Boolean)
    : [];
  return {
    lacks: absent.length ? `lacks ${absent.join(', ')}` : null,
    adoption: unmet.length ? `is adopted without ${unmet.join(' and ')}` : null,
  };
}
