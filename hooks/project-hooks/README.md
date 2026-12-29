# project-hooks
Runs the hooks that belong to one project of this machine, and lists the skills and scripts of that project. They are stored in the user home (`~/.claude/kaizen/projects/`) and are written only by `tools/project`; this hook only reads the store.

Why: something that repeats inside one project can then act there and in no other, without becoming part of Kaizen or of the repository of the project.

- Events: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart` and `SubagentStart`, no matcher, timeout 30, no `onFailure`. It always exits 0: a failure of its own is one line on stderr and nothing on stdout, but for the text at the start of a session named below.
- With no store it does nothing but its line in the run log.
- The project is the one of the folder where the session started (`CLAUDE_PROJECT_DIR`), not of the current folder. With that variable unset nothing runs and one line says so. A folder that matches two projects equally gets none, with a line that names them.
- At the start of a session, a registry that cannot be used and a folder that matches two projects are also told as added text: one line, that no project hook, script or skill is used until this is repaired, with the problem. An unset `CLAUDE_PROJECT_DIR` is not told so.
- A hook runs only when its stored folder still is what was recorded. One that is `changed`, `missing` or behind a `link` is skipped with a line.
- The hooks of one event run side by side, each as `node <item folder>/<name>.mjs`, with the input byte for byte, the same current folder and the same environment, less the `GIT_` variables except `GIT_CONFIG...` and less `CLAUDE_ENV_FILE`: what is written to that file changes the later commands of the session, and a project hook may only deny, ask or add text.

## What is taken from a hook
| The hook | `PreToolUse` | `UserPromptSubmit`, `SessionStart` | `PostToolUse`, `SubagentStart`, `Stop` |
| --- | --- | --- | --- |
| exit 2 | a deny, its reason is stderr | dropped, with a line | dropped, with a line |
| exit 0, JSON `permissionDecision` `deny` or `ask` | taken with its reason | dropped, with a line | dropped, with a line |
| exit 0, JSON `additionalContext` | taken | taken | taken |
| exit 0, plain text | dropped, with a line | taken as text | dropped, with a line |
| exit 0, `{...}` that does not parse, or JSON that is no object | skipped, with a line | skipped, with a line | skipped, with a line |
| any other exit, or a signal | skipped, with a line | skipped, with a line | skipped, with a line |

- Every other field (`allow`, `defer`, `updatedInput`, `updatedToolOutput`, `decision`, `continue`, `systemMessage`, ...) is dropped, and one line names the hook and the fields. A deny that comes with a changed input stays a deny. JSON for another `hookEventName` is skipped.
- Plain text is what does not parse as JSON and is not `{...}`, also a line printed before or after the JSON. The line that says it was dropped does not repeat it.
- A hook that ends with another exit or by a signal has the line of its stderr that names the error, or else its first one, on the stderr line that skips it, cleaned and cut at 300 characters. It never reaches the run log.
- On `Stop` with `stop_hook_active` true the hooks run and nothing they say is forwarded, so none can keep a conversation going.
- A deny wins over an ask. Each reason and text starts with `[project hook <name>]`, in the order of the registry. Hidden characters in it become `?`, and its further lines are indented by two spaces, so only a real tag or a line of the list starts at the margin. Together they are at most 9,000 characters, and a cut is said.

## Matchers
The matcher is compared with `tool_name` on `PreToolUse` and `PostToolUse`, with `source` on `SessionStart` and with `agent_type` on `SubagentStart`. On `UserPromptSubmit` and `Stop` it is ignored.
- None, empty or `*`: everything.
- Only letters, digits, `_`, `-`, spaces, `,` and `|`: an exact name, or a list of names split by `|` or `,`.
- Anything else: a regular expression, not anchored. One that does not compile skips its hook, with a line.

## Skills and scripts
At the start of a session and of a subagent the text begins with one line per skill and script of the project whose folder is as recorded: type, name, one line about it (the `description` of a `SKILL.md`, the first comment line of a script that says something: banners of signs, `-*-` mode lines and `eslint-` orders are passed over, and a block comment counts when it comes first) and the path of the file to read. At the start of a session one more line says how to add or remove the items, hooks too, that are not as recorded, and names them, at most 20 with a count of the rest. A list that is too long loses whole lines, which are counted.

## Limits
- Time: a hook has its recorded `timeoutS`, or 10 s, at most 25 s. At the limit it is killed and skipped, and the call goes on. Only the hook is ended: a process it started is not ended by this hook, not waited for, and may keep running. A hook may write at most 1 MB.
- A project hook is code that runs with the rights of the user, and no guard sees what it does.
- It is no protection against a hostile author. Whoever can write the store by hand can make a hook run; the hash only says that a file is still the one that was recorded.
- A skill of a project is listed, not loaded: it is not in the `/` menu, and the model may ignore it.
- The hooks run for the calls of subagents too.

## A hook that denies everything
The project command still passes, and no project hook runs before or after it, so it removes the hook:

```bash
node "<KAIZEN_HOME>/tools/project/project.mjs" remove --id <id> --name <name>
```

The line may hold, in Bash and in PowerShell:
- one `cd <folder>` before the command, joined by `&&` or `;`;
- `node`, then the path of `tools/project/project.mjs`, typed with no variable or pattern, and in quotes with no double quote and no line break in it;
- one of `link`, `add`, `remove`, `list` or `check`;
- words that are plain, or in quotes with nothing the shell would expand (no `$` or backtick in double quotes; in PowerShell also no typographic quote of the same kind inside them);
- at the end, `2>&1` or a redirect to `/dev/null` (`$null` in PowerShell);
- a break to the next line with `\` (a backtick in PowerShell) after a blank.

Any other line goes to the hooks, also one that would do no harm: a second command, a pipe, a comment, a wrapper such as `env`, `bash -c` or `&`, the `cd` on a line of its own, or a line over 32767 characters. If the command cannot run, delete the folder of the hook under `~/.claude/kaizen/projects/` by hand, outside the session: a hook that is missing does not run.

## Run log
One line per call in `kaizen/logs/runs.jsonl`: session, tool use id, milliseconds, verdict, and with a project its id, how many hooks ran and the skipped ones with the reason. The verdict `error` comes with a `cause`: `bad-input`, `bad-registry` or `exception`. Never a command, a prompt, a text or a path.

## Test
```bash
node --test hooks/project-hooks/project-hooks.test.mjs
```
