#!/usr/bin/env bash
# S7: the method docs carry the metrics-row and tag sentences.
cd "$(dirname "$0")/../.." || exit 1
rc=0
chk() {
  grep -qF -- "$2" "$1" || { echo "FAIL $1: $2"; rc=1; }
}
for f in method/execution.md skills/executing-plans/SKILL.md; do
  chk "$f" 'Every agent description starts with `[Tn/rk]`.'
  chk "$f" 'Record a `task` row with type and estimate at plan approval.'
  chk "$f" 'Record a `close` row at task close.'
done
chk skills/requesting-code-review/code-reviewer.md 'Start the auditor description with `[Tn/rk]`.'
chk method/planning.md 'Put the `Estimate:` line from `metrics estimate --header` in the plan header.'
[ "$rc" -eq 0 ] && echo "S7 OK"
exit "$rc"
