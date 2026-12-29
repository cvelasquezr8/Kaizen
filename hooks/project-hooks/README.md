# project-hooks
Runs the hooks that belong to one project of this machine, and lists the skills and scripts of that project. They are stored in the user home (`~/.claude/kaizen/projects/`) and are written only by `tools/project`; this hook only reads the store.

Why: something that repeats inside one project can then act there and in no other, without becoming part of Kaizen or of the repository of the project.

- Events: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart` and `SubagentStart`, no matcher, timeout 30, no `onFailure`. It always exits 0: a failure of its own is one line on stderr and nothing on stdout.
- With no store it does nothing but its line in the run log.
- The project is the one of the folder where the session started (`CLAUDE_PROJECT_DIR`), not of the current folder. With that variable unset nothing runs and one line says so. A folder that matches two projects equally gets none, with a line that names them.
- A hook runs only when its stored folder still is what was recorded. One that is `changed`, `missing` or behind a `link` is skipped with a line.
- The hooks of one event run side by side, each as `node <item folder>/<name>.mjs`, with the input byte for byte, the same current folder and the same environment, less the `GIT_` variables except `GIT_CONFIG...`.

## What is taken from a hook
| The hook | `PreToolUse` | `UserPromptSubmit`, `SessionStart` | `PostToolUse`, `SubagentStart`, `Stop` |
| --- | --- | --- | --- |
| exit 2 | a deny, its reason is stderr | dropped, with a line | dropped, with a line |
| exit 0, JSON `permissionDecision` `deny` or `ask` | taken with its reason | dropped, with a line | dropped, with a line |
| exit 0, JSON `additionalContext` | taken | taken | taken |
| exit 0, plain text | nothing | taken as text | nothing |
| exit 0, `{...}` that does not parse, or JSON that is no object | skipped, with a line | skipped, with a line | skipped, with a line |
| any other exit, or a signal | skipped, with a line | skipped, with a line | skipped, with a line |

- Every other field (`allow`, `defer`, `updatedInput`, `updatedToolOutput`, `decision`, `continue`, `systemMessage`, ...) is dropped, and one line names the hook and the fields. A deny that comes with a changed input stays a deny. JSON for another `hookEventName` is skipped.
- On `Stop` with `stop_hook_active` true the hooks run and nothing they say is forwarded, so none can keep a conversation going.
- A deny wins over an ask. Each reason and text starts with `[project hook <name>]`, in the order of the registry. Together they are at most 9,000 characters, and a cut is said.

## Matchers
The matcher is compared with `tool_name` on `PreToolUse` and `PostToolUse`, with `source` on `SessionStart` and with `agent_type` on `SubagentStart`. On `UserPromptSubmit` and `Stop` it is ignored.
- None, empty or `*`: everything.
- Only letters, digits, `_`, `-`, spaces, `,` and `|`: an exact name, or a list of names split by `|` or `,`.
- Anything else: a regular expression, not anchored. One that does not compile skips its hook, with a line.

## Skills and scripts
At the start of a session and of a subagent the text begins with one line per skill and script of the project whose folder is as recorded: type, name, one line about it (the `description` of a `SKILL.md`, the first comment line of a script) and the path of the file to read. At the start of a session one more line names the items, hooks too, that are not as recorded, and says how to add or remove them. A list that is too long loses whole lines, which are counted.

## Limits
- Time: a hook has its recorded `timeoutS`, or 10 s, at most 25 s. At the limit it is killed and skipped, and the call goes on. Only the hook is ended: a process it started is not ended by this hook, not waited for, and may keep running. A hook may write at most 1 MB.
- A project hook is code that runs with the rights of the user, and no guard sees what it does.
- It is no protection against a hostile author. Whoever can write the store by hand can make a hook run; the hash only says that a file is still the one that was recorded.
- A skill of a project is listed, not loaded: it is not in the `/` menu, and the model may ignore it.
- The hooks run for the calls of subagents too.

## A hook that denies everything
The project command still passes, so it removes the hook:

```bash
node "<KAIZEN_HOME>/tools/project/project.mjs" remove --id <id> --name <name>
```

Type the path in full, with no variable. The line may have a `cd <folder>` before it and nothing else: with one more command, a pipe, a wrapper such as `bash -c` or a path built by the shell, the hooks see the line. A variable assignment, a redirect to or from a file, a heredoc or a here-string on the line also gives it to the hooks, while `2>&1`, `>/dev/null`, `2>/dev/null` and, in PowerShell, `2>$null` do not. If the command cannot run, delete the folder of the hook under `~/.claude/kaizen/projects/` by hand, outside the session: a hook that is missing does not run.

## Run log
One line per call in `kaizen/logs/runs.jsonl`: session, tool use id, milliseconds, verdict, and with a project its id, how many hooks ran and the skipped ones with the reason. Never a command, a prompt, a text or a path.

## Test
```bash
node --test hooks/project-hooks/project-hooks.test.mjs
```
