# function-tests
Runs the three cases of a function of `checks/functions.json` and prints one line per case. No dependencies; Node 20+; needs `git`, and `claude` for the functions of a mod.

```
node tools/function-tests/function-tests.mjs --set <name> | --wave <n> | --function <id>
```
- `--set`: the functions of `cases/<name>.mjs`. `--wave`: every function of that wave in the contract. `--function`: one. Exactly one of the three, else usage and exit 2.
- Output: `ok <id> <case>` or `FAIL <id> <case>: <why>`, then `CASES <passed>/<total>`, in the order of the ids.
- A function in state `waits` is printed as `waits <id>` and is not counted. A chosen function with no cases is `FAIL <id>: no cases` and counts as three cases that did not pass.
- Exit `0`: every case passed. `1`: a case failed or a chosen function has no cases. `2`: usage, an unknown set, wave or function (named), an id in two case files, or a file that cannot be read or loaded.

## The three cases
- `due`: the hooks the wiring names are started on the due input. It passes when the proof is there, and the decision is `expect.due` when the case declares one.
- `quiet`: the same on the quiet input. It passes when the proof is absent and the decision is `expect.quiet`, `allow` unless the case says `deny`.
- `skipped`: the due input again, without the hook named in `removes`. It passes when that hook was wired for the call, was not started, and the proof is absent. A crash or a timeout fails it, as it fails any case.

The decision is `deny` when a hook answers `permissionDecision: deny`, or a `PreToolUse` hook exits 2; else `would-deny` when the scratch guard log has a `would-deny` line; else `allow` (an `ask` answer counts as `allow`). Exit 2 of any other event is not a deny: the proof reads it from the exit code. A hook that ends with any code but 0 or 2 fails the case with its name and the first line of its stderr.

## What it proves and what it does not
It proves that the code and the wiring Kaizen ships, on a made-up input, produce the proof when due, not when quiet, and not without the hook. The hook started is the one `hooks/settings.snippet.json` names, so a hook that is not wired fails its due case.

It does not prove that a real session fires the hook, that the installed copy equals the repository, or that the input matches what Claude Code sends.

## Case file
`cases/<set>.mjs`; its default export is an object keyed by function id. An id is in one file only.

A function served by hooks:
```js
export default {
  F44: {
    event: 'PreToolUse',            // the wiring event
    tool: 'Bash',                   // the name the matchers are tried against
    removes: 'danger-guard',        // the hook the skipped case leaves out: its script name without .mjs
    expect: { due: 'deny' },        // optional; quiet is 'allow' unless it says 'deny'
    files: (s) => {},               // optional, before the hooks
    env: (s) => ({}),               // optional, only the variables listed under Isolation
    input: (kind, s) => ({}),       // the hook input; kind is 'due' or 'quiet'
    proof: (r, s) => false,         // true when the proof is there
  },
};
```
- `s`: `home`, `temp`, `guardHome` and `repo` (the scratch folders) and `write(rel, text)`. A relative path is inside `home`; an absolute one must be inside the case's scratch folder.
- `r`: `hooks` (each started hook with `name`, `exit`, `stdout`, `stderr`), `guardLog` and `runLog` (the lines of the scratch `logs/guards.jsonl` and `logs/runs.jsonl`).
- For `SubagentStop` the matcher name is `agent_type` of the input, not `tool`.
- `files`, `env`, `input` and `proof` may be async. They run in the runner's own process, with its environment: a `git` command there needs its own settings.

A function served by a mod:
```js
  F54: { mod: 'skills/edit-collision', due: '<test name>', quiet: '<test name>' },
```
`mod` is the folder from the repository root. `due` and `quiet` are tests of the mod's own host (`claude plugin test`), run once for both; a name that did not run or did not pass fails. `skipped` runs the host on a scratch copy whose `hooks/hooks.json` names no module, and passes when it exits 1 with `names none in "modules"`.

## Wiring
The matcher rule is the whole name, `^(?:<matcher>)$`; no matcher or `*` takes every name. It is the rule `checks/liveness.mjs` applies to the same file (`compile`). `<KAIZEN_HOME>` becomes the parent of the hooks folder. A wired command must start `node`; it is started with an argument list through the Node that runs the runner, never through a shell. The hooks of one call start together, in the scratch repository.

## Isolation
Each case has a new folder under the system temp folder, removed when the case ends, also after a failure.
- `HOME`, `USERPROFILE` (on Windows also `HOMEDRIVE`, `HOMEPATH`), `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP`, `TMPDIR`, `CLAUDE_CONFIG_DIR` and `KAIZEN_GUARD_HOME` point into that folder.
- Every `KAIZEN_*`, `CLAUDE*`, `GIT_*` and `XDG_*` variable of the caller is removed. The other variables, `PATH` among them, are kept.
- The runner sets `KAIZEN_GUARD_TEST=1` and `KAIZEN_MEMCHECK_FAKE_FREE_GB=32`, so no case waits for real memory.
- The scratch repository has no remote. git gets an empty global and system config and does not look for a repository above the case folder.
- `hooks/guards.default.json` is the `guards.json` of the scratch guard home. A case that changes it is refused.
- A case may set only `KAIZEN_ITEMS_ROOT`, `KAIZEN_RAMQUEUE_USER_HOME`, `KAIZEN_RAMQUEUE_OWNER_PID`, `KAIZEN_WATCHDOG_STALL`, `KAIZEN_WATCHDOG_EVERY` and `KAIZEN_WATCHDOG_WAIT`. The first two are paths and must stay inside the case folder, also through `..` and links.
- A refused case starts no hook. The command text of an input is never run. The runner calls no model.

This is a guard against mistakes, not a sandbox: a case file is code of this repository and can do what the runner can, and the paths inside a hook input (`cwd`, `transcript_path`, `tool_input`) are not checked.

## Limits
- At most four functions run at a time; the cases of one function run in order.
- Each hook, and each run of a mod's host, has 60 s. At the limit it is ended with its child processes, by process id, and the case fails with `timeout`.
- A process whose parent had already ended (Windows), or that left the hook's process group (elsewhere), is not reached. While it lives in the case folder, Windows keeps the folder and the runner says so on stderr.
- Interrupting the runner does not end what it started or remove its folders.

## Tests
```
node --test --test-reporter=tap tools/function-tests/function-tests.test.mjs
```
They use stand-in hooks, wiring, contract, case files and a stand-in mod (which needs `claude`). Tests replace `casesDir`, `wiringFile`, `contractFile`, `hooksRoot` and `timeoutMs` through `runFunctions(ids, options)`.
