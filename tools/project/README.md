# project

Writes the store of the hooks, scripts and skills that belong to one project of this machine. The store is `<user home>/.claude/kaizen/projects/`, one for every profile; `hooks/lib/project-store.mjs` reads it. It is never in a repository, and nothing else copies it anywhere: there is no backup and no sync. Node 20+, no dependencies; only `check` starts git.

```bash
node tools/project/project.mjs link --project <dir> --id <id>
node tools/project/project.mjs add --project <dir> --type hook|script|skill --name <name> --from <file or folder> --quote "<owner words>" [--event <event>] [--matcher <text>] [--timeout <seconds>]
node tools/project/project.mjs remove --id <id> [--name <name>]
node tools/project/project.mjs list [--id <id>]
node tools/project/project.mjs check --repo <dir>
```

A stored item is code that runs with the rights of the user. Run `add` only with the words of the owner, and give them in `--quote`. The command keeps them in the record; it cannot know that they are real.

## Projects

- `link` registers a folder under a project. A new id makes the project; a known one gets one more folder, such as a second clone. An id or a name is 1 to 63 of `a-z`, `0-9` and `-`, and does not start with `-`.
- It records the real path of the folder. When `.git` is directly in the folder it also records the common git folder, so every worktree of that repository belongs to the project. A subfolder of a repository is a project of its own and never stands for the whole repository.
- A folder already recorded for the same id changes nothing. When a repository was made in it since it was linked, linking it again adds the common git folder.
- Refused: a folder that is not there; one recorded as folder or common git folder of another project (both would match, and then neither is used); a drive or share root; a folder that holds the user home or the store; the store and any folder inside it.

## Items

- `add` takes a folder that is a recorded folder, or has a recorded common git folder. Being inside a recorded folder is not enough: the refusal names the project it lies inside and prints the `link` line to run.
- What is stored are bytes, read and written one file at a time, so no alternate stream comes along. At most 100 files and 1 MB per item.
- Refused in the source: a link, anything named `.git`, a source inside the store, anything that is not a plain file or folder, and an empty file. A named pipe on the WSL share looks like an empty file and opening it stops the share, so no file of size 0 is opened.
- The entry file has a fixed name. A hook is run from `<name>.mjs` and must be `.mjs`; a script from the one top file named `<name>`, with any extension. A single file given with `--from` is stored under that name with its own extension; a folder must already hold it. A skill is a folder with a `SKILL.md` at its top that has a name and a description.
- A hook needs `--event` (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`, `SubagentStart`) and may take `--matcher` and `--timeout` (1 to 25 seconds). The three are refused for a script or a skill.
- The copy, not the source, is scanned with `tools/skill-scan`. A CRITICAL finding stores nothing; a WARN is shown and the item is added.
- The same name again replaces the record, with its new time and words. The same name with another type is refused: remove it first.
- `remove --id <id> --name <name>` takes the record out first and then deletes that item's folder. `remove --id <id>` takes out a project that has no items.
- `list` shows per project its folders, and per item its type, name, event, state (`ok`, `missing`, `changed`, `link`) and folder.

## What the writing commands refuse

`link`, `add` and `remove` are refused in a worker pane (`KAIZEN_ROLE=worker` or a `.claude-worker` profile), when a folder of the store or above it holds a `.git`, and when the registry cannot be read in its form, which then stays as it is. The `project-write` rule of `hooks/install-gate` also denies them to a subagent. These are cooperative controls: a script that imports the module, or that writes the files of the store itself, is not stopped.

Writes take a lock under `<store>/.work`, go to a temporary file and are renamed into place. A write that fails puts the old folder back.

## check

`check --repo <dir>` compares every file of every recorded item with every file git tracks in that repository, with CRLF read as LF. A tracked file that is missing from the working tree is read from the index. Files that are empty or only white space are not compared, and a tracked file of size 0 is not opened. It prints `PROJECT STORE CLEAN` and exits 0, or one `PROJECT STORE HIT` line per stored file and tracked file, and exits 1. With no store it is clean. A registry with a problem, a stored file that cannot be read, or a git that fails is one line and exit 1, never clean. It writes nothing.

Limits: a copy that was edited is not caught, nor is an untracked one. Windows git refuses a repository on the WSL share, so `check` cannot compare one there.

Exit codes: 0 done, 1 refused or failed, 2 usage.

Test: `node --test --test-reporter=tap tools/project/project.test.mjs`. Every case uses a scratch user home; the real store is never touched.
