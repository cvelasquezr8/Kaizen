# usage
Keeps the last known usage limits of a Claude Code account in a file of its profile, so another program can show them. No dependencies; Node 20+.

## Status line recorder
```
node tools/usage/record-statusline.mjs [-- <status line command>]
```
A status line command for Claude Code. Claude Code gives the status line the limits of the account (`rate_limits.five_hour` and `rate_limits.seven_day`, each with `used_percentage` and `resets_at`) after the first model response of a session, so recording them costs no model turn.

- Reads the status line JSON on standard input. When it holds `rate_limits`, writes the usage file, except in the case of the next point; otherwise the file is left as it is.
- Claude Code also runs a status line with no new response, for example on a permission mode change, and such a run can carry old figures. So the recorder remembers per session the `cost.total_api_duration_ms` of the last response it recorded, and a run of that session with the same value leaves the usage file as it is. This assumes the field moves only with a response: it is documented as the time spent waiting for API responses, but the documentation does not promise that.
- With a command after `--`, runs it with the same input and passes its output and exit code on. It runs in the shell Claude Code starts a status line in: on Windows Git Bash (PowerShell when there is no bash), elsewhere `/bin/sh`. The words after `--` are joined with spaces, so give a command with quotes or spaces of its own as one argument. With no command it prints nothing.
- It never ends with an error of its own, and the command runs whatever happened to the recording.
- It records only where a profile names it as its status line command. `install.mjs` sets that up: see [Installing the recorder](#installing-the-recorder).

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

## The sessions file
`<config folder>/kaizen/state/usage-sessions.json` holds, for the 32 sessions recorded last, the value the recorder compares.
```json
{ "schema": 1, "sessions": { "<session_id>": { "marker": 81234, "at": "2098-12-31T23:10:00.000Z" } } }
```
- A run with no `session_id` or no such value in its input is always recorded.
- It is written after the usage file, through a temporary file renamed in place. One that is missing or not JSON counts as empty. A failure to read or write it stops nothing and prints nothing.
- `usage-file.mjs` exports `sessionsFile(dir)`, `sessionMarker(dir, session)` and `storeMarker(dir, session, marker, now)`.

## Messages
One line on standard error, exit code of the wrapped command (0 with none):
- `record-statusline: input is not JSON`: nothing is written.
- `ts=<time> level=warn event=usage_write_failed session_id=<id> path_hash=<hash> cause=<code>`: the config folder is missing or the file cannot be written. `path_hash` is the start of the SHA-256 of the usage file path; the path itself is never printed. `cause` is the code of the system error, such as `ENOENT`, `EACCES`, `EPERM`, `EISDIR` or `ENOTDIR` (the config folder is not a folder), else `other`; the message of the error is never printed, since it can hold the path. The earlier file stays.
- `record-statusline: the wrapped command did not start`: there is no shell to run it.

## Known limits
- Two runs that overlap can lose one reading. A rerun with no new response does not write it again; the next response of a session of the account does.
- On Windows without Git Bash the wrapped command runs through PowerShell, which reports the failing exit code of a program it runs as 1.

## Recording by a session
```
node tools/usage/record.mjs set --home <config folder> [--five-hour <percent> <reset time>] [--seven-day <percent> <reset time>]
```
For a session where no status line runs, such as one of the desktop app: the session gives the figures the app shows it, and the command writes them to the usage file of the profile. Its arguments are its only input: it reads no login file and starts no model turn. It neither reads nor writes the sessions file.

- `--home` is the config folder of the profile: an existing folder that holds a file `settings.json`. No folder is created for it.
- `--five-hour` and `--seven-day` name a window, each with a percent and a reset time. Give one or both.
- A percent is a plain decimal number from 0 to 100, such as `41.5`, with no `%` sign.
- A reset time is an ISO 8601 date and time with its zone (`Z` or `+hh:mm`/`-hh:mm`), such as `2099-01-01T15:00:00-05:00`, later than now. It is stored in UTC.
- The time of the reading is now. A window not named keeps its value and its old `readAt`, unless its reset time has passed; then it becomes `null`.
- What it is given is written, also when the percentage is lower than the stored one.

Success is one line on standard output, exit 0: `USAGE RECORDED windows=<names written>`, the names in the order `five_hour,seven_day`.

A failure is one line on standard error. With exit 2 the input was refused and nothing was written, even when another window was good:
- `record: usage: set --home <config folder> [--five-hour <percent> <reset time>] [--seven-day <percent> <reset time>]`: another subcommand, no `--home`, an unknown or repeated option, a missing value or no window.
- `record: not a Claude config folder`
- `record: bad percent`
- `record: bad reset time`: not such a time, or not after now.

With exit 1 the command could not do its work, and the earlier usage file stays:
- `record: read failed cause=<code>`: looking up `settings.json` in the config folder failed for another reason than a missing file, such as no permission to enter the folder (`EACCES`, `EPERM`). Nothing is written.
- `record: write failed cause=<code>`: the usage file cannot be written.

`<code>` is the code of the system error, else `other`; neither the message of the error nor a path is printed.

## Installing the recorder
```
node tools/usage/install.mjs --apply <config folder>...
node tools/usage/install.mjs --remove <config folder>...
node tools/usage/install.mjs --check <config folder>...
```
Sets the recorder as the status line of one or more profiles, and undoes it. A config folder is one that holds `settings.json`; only the `statusLine` key of that file changes. To undo it: `node tools/usage/install.mjs --remove <config folder>`.

- `--apply` saves the `statusLine` value each profile has, then sets `statusLine.command` to `node "<root>/tools/usage/record-statusline.mjs"`, followed by `-- ' <earlier command>'` when there was one. The other keys of `statusLine` are kept, and a `statusLine` with no `type` gets `"type": "command"`; the saved value does not get it. A `statusLine` of another type is refused. A folder whose command is already the recorder of this root, alone or followed by ` -- `, is left as it is.
- The space in front of the earlier command is for Git Bash, which rewrites an argument that starts with a path before a Windows program receives it. The shell that runs the command skips the space.
- `<root>` is the Kaizen folder the command runs from. `--apply` refuses it, before it reads any folder, when:
  - its path holds a double quote, `$`, a backtick, a line break, or a backslash that does not separate folders: the path is written inside double quotes, where a shell would not keep them;
  - it is a linked git worktree: that is removed once its work is done, and every session would then name a missing file;
  - its `tools/usage/record-statusline.mjs` is not a file.
- The saved value goes to `<config folder>/kaizen/state/statusline-before.json` as `{ "schema": 1, "had": true, "statusLine": { ... } }`, with `had` false and `statusLine` null when the profile had none. Nothing else of `settings.json` is copied there. A file of any other content counts as no saved value.
- Two profiles that share their state folder through a link cannot both be installed, since one saved file would hold the value of one of them only. Folders of one command line that lead to one saved file are refused. Separate runs are not compared, so do not apply a second profile that way.
- `--remove` puts the saved value back, or removes the key when there was none, and deletes the saved file. It undoes a recorder of any root. When the status line was changed since and is no longer a recorder command, it is refused, and both files stay as they are.
- `--check` passes a folder whose status line has `"type": "command"` and runs the recorder of this root, when the recorder is a file. It writes nothing.
- `--apply` and `--remove` read every folder before they write any, so one refused folder leaves all of them as they were. A read or write that fails later stops there: the folders already done keep their change and have their line.

The settings file is rewritten with the indent, the line ends, the closing line end, the byte order mark and the key order it had; a new `statusLine` key goes last. So `--apply` followed by `--remove` gives a file in the usual form back byte for byte. That is the form `JSON.stringify` writes: one value per line with one indent, or all on one line with no spaces. A file in any other form is still handled, and its line ends with ` reformatted`: it was written in the usual form, so byte-for-byte restoring does not hold for it. A linked settings file is written where the link leads, and stays a link.

Known limits of the command:
- `--check` judges the text of the status line: it does not run it.
- The command is written for a POSIX shell, on Windows that of Git Bash. Without Git Bash the status line runs in PowerShell, where an earlier command that holds a single quote does not reach the recorder intact.
- A number too big for JavaScript to keep exactly loses digits when the settings file is rewritten; the line of that folder then ends with ` reformatted`.

Success is on standard output, exit 0, one line per folder:
- `applied <folder> saved=<hash>`: the first 16 hex characters of the SHA-256 of the JSON text of the saved value, `none` when there was none.
- `unchanged <folder>`
- `removed <folder>`
- `--check` prints one line when every folder passes: `USAGE RECORDER OK profiles=<n>`.

A refusal or a failure is on standard error, exit 1:
- `install: the path of the checkout holds a character a status line cannot carry`
- `install: run --apply from the main checkout`
- `install: the recorder file is missing`
- `install: <folder>: no settings file`
- `install: <folder>: settings.json is not valid JSON`: also when it holds no object.
- `install: <folder>: wrapped by another root, run --remove first`: also for any other command that names the recorder and is not the recorder command of this root.
- `install: <folder>: the status line is not of type command`
- `install: <folder>: shares its saved file with another folder`
- `install: <folder>: no saved value`
- `install: <folder>: the status line is not the recorder`
- `install: <folder>: not applied`: from `--check`, one line per folder that does not pass.
- `install: <folder>: read failed cause=<code>` or `write failed cause=<code>`. A failed write leaves the file it would have replaced as it was. The cause `readback` is a temporary file that did not read back as written.
- `install: <folder>: restored, the saved file could not be deleted cause=<code>`: from `--remove`. The status line is already back; only `statusline-before.json` is left in that folder, and it can be deleted by hand.
- `install: failed cause=<code>`: any other error.

`<folder>` is the folder as it was typed. No other path, no value of a file and no message of a system error is printed. Any other command line prints `install: usage: --apply|--remove|--check <config folder>...` and exits 2.

## Tests
```
node --test tools/usage/record-statusline.test.mjs
node --test tools/usage/record.test.mjs
node --test tools/usage/install.test.mjs
```
The tests use scratch folders only.
