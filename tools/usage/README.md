# usage
Keeps the last known usage limits of a Claude Code account in a file of its profile, so another program can show them. No dependencies; Node 20+.

## Status line recorder
```
node tools/usage/record-statusline.mjs [-- <status line command>]
```
A status line command for Claude Code. Claude Code gives the status line the limits of the account (`rate_limits.five_hour` and `rate_limits.seven_day`, each with `used_percentage` and `resets_at`) after the first model response of a session, so recording them costs no model turn.

- Reads the status line JSON on standard input. When it holds `rate_limits`, writes the usage file; otherwise the file is left as it is.
- With a command after `--`, runs it with the same input and passes its output and exit code on. It runs in the shell Claude Code starts a status line in: on Windows Git Bash (PowerShell when there is no bash), elsewhere `/bin/sh`. The words after `--` are joined with spaces, so give a command with quotes or spaces of its own as one argument. With no command it prints nothing.
- It never ends with an error of its own, and the command runs whatever happened to the recording.
- It does not set itself up: it records only where a profile names it as its status line command.

## The usage file
`<config folder>/kaizen/state/usage-claude.json`, where the config folder is `CLAUDE_CONFIG_DIR`, else `.claude` under the home folder.
```json
{ "schema": 1, "windows": {
  "five_hour": { "usedPercent": 41.5, "resetsAt": "2099-01-01T05:00:00.000Z", "readAt": "2098-12-31T23:10:00.000Z" },
  "seven_day": null } }
```
- Times are ISO 8601 in UTC. `readAt` is the time of the reading of that window; `resetsAt` is `null` when the reading named no reset time. A window never read is `null`.
- A window the input does not name, or whose `used_percentage` is not a number, keeps its earlier reading, unless its reset time has passed; then it becomes `null`.
- The file is written through a temporary file renamed in place, so a reader never sees half of it. A file that is not JSON is replaced.
- The config folder must exist; `kaizen/state` inside it is created.
- `usage-file.mjs` exports `configDir(env, home)`, `usageFile(dir)` and `writeUsage(dir, windows, now)`; every writer of the file goes through `writeUsage`.

## Messages
One line on standard error, exit code of the wrapped command (0 with none):
- `record-statusline: input is not JSON`: nothing is written.
- `ts=<time> level=warn event=usage_write_failed session_id=<id> path_hash=<hash>`: the config folder is missing or the file cannot be written. `path_hash` is the start of the SHA-256 of the usage file path; the path itself is never printed. The earlier file stays.
- `record-statusline: the wrapped command did not start`: there is no shell to run it.

## Tests
```
node --test tools/usage/record-statusline.test.mjs
```
The tests use scratch folders only.
