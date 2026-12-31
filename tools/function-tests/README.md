# function-tests
Runs the three cases of a function of `checks/functions.json` and prints one line per case. No dependencies; Node 20+; needs `git`, and `claude` for the functions of a mod.

```
node tools/function-tests/function-tests.mjs --set <name> | --wave <n> | --function <id>
```
- `--set`: the functions of `cases/<name>.mjs`. `--wave`: every function of that wave in the contract. `--function`: one. Exactly one of the three, else usage and exit 2.
- Output: `ok <id> <case>` or `FAIL <id> <case>: <why>`, then `CASES <passed>/<total>`, in the order of the ids.
- A function in state `waits` is printed as `waits <id>` and is not counted. One in state `covered` (something outside Kaizen does it) is printed as `covered <id>` in the same way, and cases written for it are not run. A chosen function with no cases is `FAIL <id>: no cases` and counts as three cases that did not pass.
- Exit `0`: every case passed. `1`: a case failed or a chosen function has no cases. `2`: usage, an unknown set, wave or function (named), an id in two case files, a file that cannot be read or loaded, a contract with no `functions` object or a wiring with no `hooks` object (the file is named). The list of rules, `hooks/lib/hook-rules.json`, is the exception: one that is missing, cannot be read or is not JSON refuses each case that names a rule, with the file and the cause, and exits `1`.

## The three cases
- `due`: the hooks the wiring names are started on the due input. It passes when the proof is there, and the decision is `expect.due` when the case declares one. A list there passes with any one of its decisions, as for a rule that records in log mode and refuses in enforce mode.
- `quiet`: the same on the quiet input. It passes when the proof is absent and the decision is `expect.quiet`, `allow` unless the case says `deny`.
- `skipped`: the due input again, without the hook named in `removes`. It passes when that hook was wired for the call, was not started, and the proof is absent. A crash or a timeout fails it, as it fails any case.

The decision is the first of these that holds:
1. `deny`: a hook answers `permissionDecision: deny`, or `{"decision":"block"}` and exits 0, or exits 2 on any event but `PostToolUse`, `PostToolUseFailure`, `SessionEnd` and `InstructionsLoaded`.
2. `ask`: a hook answers `permissionDecision: ask`.
3. `would-deny`: the scratch guard log has a `would-deny` line.
4. `would-ask`: it has a `would-ask` line.
5. `allow`: none of the above.

A hook that ends with any code but 0 or 2 fails the case with its name and the first line of its stderr; when that line is a place (`file:3`), with the first line that starts with an error name. Anything a callback throws fails its case.

## What it proves and what it does not
It proves that the code and the wiring Kaizen ships, on a made-up input, produce the proof when due, not when quiet, and not without the hook. The hook started is the one `hooks/settings.snippet.json` names, so a hook that is not wired fails its due case.

It does not prove that a real session fires the hook, that the installed copy equals the repository, or that the input matches what Claude Code sends. A command case starts the script itself, so it does not prove that anything in a session runs that command.

## Case file
`cases/<set>.mjs`; its default export is an object keyed by function id. An id is in one file only.

The hook or the mod of a function is the first `hook:` or `mod:` component of its entry in the contract. A case whose `removes` or `mod` (its folder name) is another one, or whose entry lists neither, is refused and both are named.

A function served by hooks:
```js
export default {
  F44: {
    event: 'PreToolUse',            // the wiring event
    tool: 'Bash',                   // the name the matchers are tried against when the input has no tool_name
    removes: 'danger-guard',        // the hook the skipped case leaves out: its script name without .mjs
    expect: { due: 'deny' },        // optional, due may be a list; quiet is 'allow' unless it says 'deny'
    rule: '<entry>/<rule>',         // optional: the rule that has to make the proof
    files: (s) => {},               // optional, before the hooks
    env: (s, kind) => ({}),         // optional, only the variables listed under Isolation; kind as for input
    input: (kind, s) => ({}),       // the hook input; kind is 'due' or 'quiet'
    proof: (r, s) => false,         // true when the proof is there
  },
};
```
- `s`: `home`, `temp`, `guardHome` and `repo` (the scratch folders), `env` and `write(rel, text)`. A relative path is inside `home`; an absolute one must be inside the case's scratch folder. A callback cannot write those folders, or `root` that holds them, again; it may add keys of its own.
- `r`: `hooks` (each started hook with `name`, `exit`, `stdout`, `stderr`), `guardLog` and `runLog` (the lines of the scratch `logs/guards.jsonl` and `logs/runs.jsonl`). The decision is read before `proof` runs, so what `proof` takes out of `r` does not change it.
- `rule` names a rule that `hooks/lib/hook-rules.json` of the checkout lists under that entry; any other, and a `rule` on a command or a mod case, is refused. After a due proof is found, `proof` is asked again on a copy of `r`, made before its first call, without the guard log lines whose `guard` and `rule` are those and without the refusal lines of that rule on stderr. The case fails when the proof is still there (`the proof stays without <entry>/<rule>`) and when the rule left no line (`<entry>/<rule> left no line`); with a wrong decision both are said. Nothing is started again; quiet and skipped are judged as without `rule`.
- A refusal line has to have the form `<hook>: <reason>: <command>`, with the `reason` of its guard log line. It is taken out only when the longest logged reason it begins with is one of the named rule alone; a line two rules could have written stays, and so does one of another form, so the case fails. A proof about a reason two rules share reads the guard log.
- The matchers are tried against `tool_name` of the input, else `tool`; for `SubagentStop` against `agent_type` of the input.
- `files`, `env`, `input`, `args` and `proof` may be async. They run in the runner's own process, with its environment. As a command, the runner first removes the caller's `GIT_*` variables from its own process, so a plain `git` there works in the folder it is given; `runFunctions` called from code leaves them. Pass `s.env`, the scratch environment, to every program they start (`git`, a helper), as in `execFileSync('git', args, { cwd: s.repo, env: s.env })`. `s.env` is a copy; changing it changes nothing for the hooks.

A function served by a mod:
```js
  F54: { mod: 'skills/edit-collision', due: '<test name>', quiet: '<test name>' },
```
`mod` is exactly `skills/<name of the contract's mod>` from the repository root, with either slash; anything else, as an absolute path, one with `..` or a value that is not a text, is refused. `due` and `quiet` are tests of the mod's own host (`claude plugin test`), run once for both; a name that did not run, or has a failed line, fails, with up to 300 characters of what the host printed under that line. A host that ends by a signal, or with a code other than 0 or 1, fails both; so does one that ends with 1 and printed neither a `(fail)` line nor the closing line of a whole run, as `Ran 2 tests across 1 file.` `skipped` runs the host on a scratch copy (links followed, so nothing is written to the source) whose `hooks/hooks.json` names no module, and passes when it exits 1 within the limit with `names none in "modules"`.

A function served by a command, a script that acts when it is run:
```js
  F16: {
    command: 'tools/<folder>/<script>.mjs',  // or 'checks/<script>.mjs'
    args: (kind, s) => [],                   // its arguments, strings; kind is 'due' or 'quiet'
    skips: '<rule>',                         // the rule the skipped case leaves out
    exit: { due: 0, quiet: 0 },              // optional; the code the command must end with, 0 when not said
    expect: { due: 'would-deny' },           // optional, as for a hook; so are files and env
    proof: (r, s) => false,                  // r: command (exit, stdout, stderr), guardLog and runLog
  },
```
- The case is about `tool:<folder>` for a script of `tools/`, or `check:<script name>` for one of `checks/`, which the function lists in any place. Folder and name are those of the script's real path, so a link does not make a script count as another tool's. An entry that also has `event`, `removes` or `mod` is refused, and so is one whose `skips` is not a text with something in it.
- The script is a `.mjs` file of `tools/` or `checks/` of this checkout, named by a relative path with `/`. One with `..`, one a link leads out of its folder and one that is not there are refused, and nothing is started.
- It is started by its real path, with the Node that runs the runner and an argument list, in the scratch repository.
- Ending with another code than the case declares fails it: `ended with <code>, expected <code>`, then the first reason of its stderr.
- An uncaught error fails it whatever code the case declares. It is seen by the last line Node prints on stderr, `Node.js v<version>`. So a script that relays the stderr of a crashed child as its last output is failed too, and one that catches its own error and ends with the declared code is not. A crash goes unseen when the case declares code 1 and another process that still holds the stderr prints after that line.
- The decision is `deny` or `ask` when the scratch guard log has such a line, else 3 to 5 of the list above, from that log alone: what the command prints and how it ends decide nothing.
- `skipped` runs the due input with `KAIZEN_TEST_SKIP_RULE=<rule>`, and passes when the command ends with the code of quiet and leaves no proof. The command leaves out that one rule, and reads the variable only with `KAIZEN_GUARD_TEST=1`.

## Wiring
The matcher rule is the whole name, `^(?:<matcher>)$`; no matcher or `*` takes every name. It is the rule `checks/liveness.mjs` applies to the same file (`compile`). `<KAIZEN_HOME>` becomes the parent of the hooks folder. A wired command must start `node`; it is started with an argument list through the Node that runs the runner, never through a shell. The hooks of one call start together, in the scratch repository.

## Isolation
Each case has a new folder under the system temp folder, removed when the case ends, also after a failure.
- `HOME`, `USERPROFILE` (on Windows also `HOMEDRIVE`, `HOMEPATH`), `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP`, `TMPDIR`, `CLAUDE_CONFIG_DIR` and `KAIZEN_GUARD_HOME` point into that folder.
- Every `KAIZEN_*`, `CLAUDE*`, `GIT_*`, `XDG_*`, `ENGRAM_*`, `CODEX_*`, `ANTHROPIC_*` and `OneDrive*` variable of the caller is removed, so are `NODE_OPTIONS` and every variable whose name holds `PASS`, `PWD`, `SECRET`, `TOKEN`, `KEY` or `CREDENTIAL`, all in any letter case. The other variables, `PATH` among them, are kept.
- The runner sets `KAIZEN_GUARD_TEST=1` and `KAIZEN_MEMCHECK_FAKE_FREE_GB=32`, so no case waits for real memory. It sets `KAIZEN_TEST_SKIP_RULE` only in the skipped case of a command. A case may set another free memory, and the early stop time of the memory queue.
- `CLAUDE_PROJECT_DIR` is the scratch repository, as for a session started there. A case may not change it.
- The scratch repository has no remote. git gets an empty global and system config and does not look for a repository above the case folder.
- `hooks/guards.default.json` is the `guards.json` of the scratch guard home. A case that changes it is refused.
- A case may set only `KAIZEN_ITEMS_ROOT`, `KAIZEN_ROOT`, `KAIZEN_RAMQUEUE_USER_HOME`, `KAIZEN_RAMQUEUE_OWNER_PID`, `KAIZEN_WATCHDOG_STALL`, `KAIZEN_WATCHDOG_EVERY`, `KAIZEN_WATCHDOG_WAIT`, `KAIZEN_MEMCHECK_FAKE_FREE_GB` and `KAIZEN_MEMCHECK_EARLY_STOP_MS`. The first three are paths and must stay inside the case folder, also through `..` and links. The last two are plain numbers, the first in GB (`1`, `0.5`) and the second in whole milliseconds; a value of another shape is refused.
- A hook input's `hook_event_name`, when present, must be the case's `event`, and its `session_id`, when present, may hold only letters, digits, `_` and `-`.
- `cwd`, `transcript_path` and `agent_transcript_path` of a hook input, when present and not empty, must be absolute paths inside the case folder.
- The `logs` folder of the scratch guard home, and `guards.jsonl` and `runs.jsonl` in it, must not lead outside the case folder, for a hook case and a command case. A hard link there is not seen.
- An argument of a command that is an absolute path (Windows, UNC or POSIX form, or one that starts with one letter and a colon), alone or after `=`, must be inside the case folder; one with a `..` part is refused. No other argument is judged: a path inside a longer text or joined to a flag (`-C/x`), or a relative one through a link, can lead the command outside.
- A refused case starts no hook and no command. The command text of an input is never run. The runner calls no model.

This is a guard against mistakes, not a sandbox: a case file is code of this repository and can do what the runner can, and `tool_input` is not judged, so a path or a `git -C` in it can lead a hook outside.

## Limits
- At most four functions run at a time; the cases of one function run in order.
- A case has one limit of 60 s, counted from before its `git init`; each run of a mod's host counts as its case. Each launch gets the time left. At the limit a hook, command or host is ended with its child processes, by process id, and the case fails with `timeout`.
- `files`, `env`, `input`, `args` and `proof` that have not answered by the limit, or answer after it, fail the case with `timeout`. One still waiting is given up on, not stopped: a callback that blocks without returning holds the run, and one that leaves a timer or a handle open keeps the command from ending after it prints.
- Outside Windows the process group of a hook or command also ends when it does. A process that left the group is not reached. Nor, on Windows, is a child whose parent had already ended: when it does not hold the case folder, it passes unnoticed and stays alive.
- The removal of a case folder is tried for about 10 s. A folder that stays fails the case with `a process still holds the scratch folder`, after the reason the case already had, if any. Windows keeps a folder a process runs in; elsewhere the folder goes and such a process lives on unnoticed.
- Interrupting the runner does not end what it started or remove its folders.
- The cases of F08 need a system temp folder with no `.git` in any folder above it: the project store refuses a folder inside a git tree, and the three cases fail with that reason.

## Tests
```
node --test --test-reporter=tap tools/function-tests/function-tests.test.mjs
```
They use stand-in hooks, wiring, contract, case files and mods; a few run the cases of `cases/rare.mjs`, on the shipped hooks or on a copy of them. One test of a mod needs `claude`; the others put a stand-in for it first on the `PATH`. Tests replace `casesDir`, `wiringFile`, `contractFile`, `hooksRoot` and `timeoutMs` through `runFunctions(ids, options)`.

## Switching a rule to enforce
`switch-rule.mjs` turns one rule of one guard home from `log` to `enforce`, only when its count says READY. A rule that blocks by mistake stops valid work in every session of that home.

```
node tools/function-tests/switch-rule.mjs <guard>/<rule> --home <guard home>
```
- `--home` is required and has no default: a folder with a `guards.json`, as `~/.claude/kaizen`.
- The count is the one of `node hooks/lib/guard-report.mjs --ready` on that home, taken again right before the file is replaced. No option skips it.
- It sets that one rule in `guards.json` and leaves every other byte as it was, replacing the file by a rename; the new file and the copy keep the mode of the old one. A rule with no entry gets one; a guard with no entry gets one in `log` mode with only that rule in `enforce`.
- Before writing it starts the guard on the new file, in a scratch guard home and on an empty input: a rule the guard does not have, or a file it cannot load, is refused, and so is a guard that does not record that run in the scratch run log under its own name. When the home has a `hooks/` folder, the guard is the installed one, `<home>/hooks/<guard>/<guard>.mjs`, and it alone decides: a guard that is not there is refused. Else it is the one of this checkout. The line `asked: <path>` names it.
- A hook that is no guard has its rules listed in `lib/hook-rules.json`, under its entry of `guards.json`: give that entry as `<guard>`. The file is the one of the same `hooks/` folder, installed or of this checkout. For an entry it lists no hook is started: the listed names are its rules, and the new `guards.json` must still load on a scratch guard home. The line `asked: <path>` names the list. An installed copy with no `hook-rules.json` switches only rules of its guards; any other name is refused until it is installed again. A list that cannot be read (a link to a file that is gone too), is not an object of lists of names, or has a name the command cannot take, refuses every switch, also of a guard. A listed entry is also refused when the rule does not load as `enforce` on the scratch guard home.
- It prints the count, the copy of the old file (`guards.<date>-<time>.json`, beside it, never over another file), the command that puts the copy back, in PowerShell or bash, and the final mode. The copy is the whole file: putting it back also undoes any later change.
- Refused (exit `1`, and `1` always means `guards.json` is as it was): a rule not READY, an unknown guard or rule, a rule already in `enforce`, a `guards.json` that is missing, cannot be read, is a link, or that the guards cannot load (a byte order mark is enough), or one that changed while the command ran. Exit `2`: wrong options, or a `--home` that is no folder. Exit `3`: `guards.json` was replaced and could not be read back; use the way back it prints.
- The check for another writer is not a lock: a write in the instant between that check and the rename is lost.

Tests, which use only scratch guard homes:
```
node --test --test-reporter=tap tools/function-tests/switch-rule.test.mjs
```
