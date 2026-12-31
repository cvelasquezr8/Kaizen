# brain-impact

Asks a code impact map what a change touches, and compares its answer with the task table of a plan. The map is a separate program (`agentic-brain.mjs`) that reads the code of the projects; this tool only runs its `impact`, `search` and `status` commands. Everything it prints is a hint: nothing blocks, and Kaizen works without it. Node 20+, no dependencies (the program may ask for a newer Node).

## Turning it on and off

On: set the environment variable `KAIZEN_BRAIN` to the path of `agentic-brain.mjs`. Off: leave it unset or empty; then every command says so and does nothing else. Nothing is installed or configured by this tool. Where the program keeps its data is its own setting (`AGENTIC_BRAIN_HOME`), passed on as it is.

The commands here are for Bash. In PowerShell the variables are set and read like this:

```powershell
$env:KAIZEN_BRAIN = '<path of agentic-brain.mjs>'
node "$env:KAIZEN_ROOT\tools\brain-impact\brain-impact.mjs" status
```

## ask

```bash
node tools/brain-impact/brain-impact.mjs ask <environment> <target>... --out <file> [--repo [<project>=]<folder>]...
```

- 1 to 20 targets, each a file or a symbol, as the program takes them. For a first one, `search` (below) finds it by the words of the code, and `status` names the environments.
- `--out` receives `{ asked, environment, targets, answer }`, in the item folder by habit (`impact.json`). Its folder must exist: it is never created. The file is replaced in one step (indented JSON), and a failed ask leaves the earlier one. Only the fields the program is known to give are kept; of a variable, its name and places.
- `--repo`, repeated: a working copy of a project, named after its folder unless written `<project>=<folder>`. Says when the copy is at another commit than the one the program read. Without any, one line says that nothing was compared.
- The command waits 60 s. Past that it stops waiting and leaves the program running, since ending it in the middle of an update would make it start over each time.

| Line | What it means |
| --- | --- |
| `brain: not configured (KAIZEN_BRAIN); go on without it` | `KAIZEN_BRAIN` is unset or empty. Nothing was started or written. |
| `brain: used, <environment>: <project>@<branch> <commit>, ...; <n> files, <m> services; saved in <file>` | The answer is saved. It was read from those commits. |
| `brain: <project> is old: <reason>` | The program could not bring that project up to date; its part of the answer is from an earlier commit. |
| `brain: <project> reads <branch> <commit>, but <folder> is at <commit>: what is not on that branch is not seen` | The working copy and the code the program read differ. |
| `brain: the commit was not compared with a working copy (no --repo)` | No `--repo` was given. |
| `brain: <folder> is not compared: <why>` | git did not give the commit of that folder: `git was not found`, `git gave no answer in 10 s`, or its first error line (no repository, another owner, no commit). |
| `brain: <name> is not a project of the answer; <folder> is not compared` | No project of the answer has the name of that `--repo`; write `<project>=<folder>`. |
| `brain: no answer in 60 s; it goes on by itself, ask again later; go on without it` | Still working. A later ask finds it further on. |
| `brain: failed: <why>; go on without it` | It failed. `<why>` is, of what the program wrote as errors, its own last line (`agentic-brain: ...`, shown without that start), else the first line with `Error`, else the first line, 300 characters at most; with none, its exit code. When it ended well: `the answer is not JSON`, `the answer is of another schema (schema 1 is read)` or `the answer has a missing or wrong field: <name>`. Or what kept the answer from being saved. |
| `brain: failed: KAIZEN_BRAIN names no file: <path>; go on without it` | Nothing was started. |
| `...; the earlier answer of <time> is kept` | Added to `failed` when `--out` already holds an answer, which stays. |
| `brain: failed: the folder of --out does not exist: <folder>; go on without it` | Nothing was started. In Git Bash a UNC path in double quotes loses a backslash: use single quotes. |

## check

```bash
node tools/brain-impact/brain-impact.mjs check <plan.md> --impact <file> [--project <name>] [--repo [<project>=]<folder>]...
```

Reads the task table under `## Tasks` and its `Files` column (format: `tools/waves/README.md`) against the saved answer. `dropped` rows are left out, `done` ones count. Writes nothing. `--repo` is that of `ask`, against the commits of the saved answer, with the same lines. With `KAIZEN_BRAIN` unset or empty nothing is compared.

A `Files` entry names a file of the answer when it is `project/path`, `path` alone, or a folder above either. A path alone is of `--project` when given, else of the only project of the answer that has it. An entry can read both ways (`api/` with a project `api` and a folder `api/` in another): with `--project`, or when the files of the answer are of one project, the reading inside that project wins if a file fits it; otherwise it is ambiguous.

| Line | What it means |
| --- | --- |
| `brain: answer of <time> for <targets>, <environment>: <project>@<branch> <commit>...` | Always first: what the comparison is made with. Old projects follow. |
| `brain: not configured (KAIZEN_BRAIN); go on without it` | As for `ask`: nothing is compared. |
| `brain: no answer saved at <file>; plan as without a brain` | The file is missing or is no saved answer. |
| `brain: <name> is not a project of the answer (<projects>): no path written alone is read as its file` | `--project` names no project of the answer. |
| `No task table with a Files column under "## Tasks": nothing is compared.` | The plan has no such table. |
| `<task>: cannot read the files in "<cell>": <why>; its task is skipped` | The cell is not in the format of `tools/waves`. |
| `ambiguous: <path> is in <projects>; write project/path or pass --project` | The entry names nothing until it says which project. |
| `To check, no task names them (<n>):` | Files the change touches that no task names, the targets included, at most 10: where to start, then what it reaches, what it passes through and what depends on it, nearest and surest first. |
| `<k> more; the whole list is in <file>` | Files not shown. The program's own cuts are added in words. |
| `The brain found no test, one run as a command is not seen (<n>):` | Files of the tasks for which the program saw no test and no task that names them names a test file (`.test.`, `.spec.`, `test_*`, `*_test.*`, or a folder `test`, `tests`, `__tests__`): choose their validator with care. |
| `not in the answer, so not known: ...` | Entries of the tasks the answer says nothing about. The tests it names are known. |
| `Services to check: ...` / `Environment variables: ...` | Names only, never values. |
| `every file of the answer is in a task and has a test` | Nothing else to say. Not printed when a target is only in the start of the answer and has no test there. |

Every list shows 10 at most and counts the rest.

Each run of `check` with an answer ends with `These are hints: a call built at run time is not seen. The planner decides.`

## search and status

```bash
node tools/brain-impact/brain-impact.mjs search <environment> <word>...
node tools/brain-impact/brain-impact.mjs status
```

The program's own commands, run with the same 60 s wait: `search` finds files by 1 to 12 words of the code, `status` lists each environment and project with its state. What the program prints is shown as it is and nothing is saved. With no configuration, a failure or no answer in time, the one line is that of `ask`.

Exit codes, all commands: 0, also with hints or a failed program; 2 for a wrong use (unknown command or option, a missing or extra argument) or a plan that cannot be read.

## How to see that it was used

The `brain:` line, shown with the task table, and the saved `impact.json` in the item folder.

## Limits

- Only what the code says: a call built at run time, by a name in a variable or from configuration, is not seen.
- A test that runs a program as a command is not seen as its test.
- The answer is of the branch each project was added with, not of the working copy; `--repo` says when they differ.
- A run that stops waiting leaves its temporary folder (`brain-impact-*`) in the system temp folder, with what the program writes there.
- A Node too old for the program gives the first error line Node prints, which may not name the Node version as the cause.
- Letter case counts when paths are compared.

Test: `node --test tools/brain-impact/brain-impact.test.mjs` (scratch folders and a stand-in program).
