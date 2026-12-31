# brain-impact

Asks a code impact map what a change touches, and compares its answer with the task table of a plan. The map is a separate program (`agentic-brain.mjs`) that reads the code of the projects; this tool only runs its `impact` command and reads the answer. Everything it prints is a hint: nothing blocks, and Kaizen works without it. Node 20+, no dependencies (the program may ask for a newer Node).

## Turning it on and off

On: set the environment variable `KAIZEN_BRAIN` to the path of `agentic-brain.mjs`. Off: leave it unset or empty. Nothing is installed or configured by this tool. Where the program keeps its data is its own setting (`AGENTIC_BRAIN_HOME`), passed on as it is.

## ask

```bash
node tools/brain-impact/brain-impact.mjs ask <environment> <target>... --out <file> [--repo [<project>=]<folder>]...
```

- 1 to 20 targets, each a file or a symbol, as the program takes them. For a first one, the program's own `node "$KAIZEN_BRAIN" search <environment> <word>...` finds it by the words of the code.
- `--out` receives `{ asked, environment, targets, answer }`, in the item folder by habit (`impact.json`). Its folder must exist: it is never created. The file is replaced in one step (indented JSON), and a failed ask leaves the earlier one.
- `--repo`, repeated: a working copy of a project, named after its folder unless written `<project>=<folder>`. Says when the copy is at another commit than the one the program read.
- The command waits 60 s. Past that it stops waiting and leaves the program running, since ending it in the middle of an update would make it start over each time.

| Line | What it means |
| --- | --- |
| `brain: not configured (KAIZEN_BRAIN); go on without it` | `KAIZEN_BRAIN` is unset or empty. Nothing was started or written. |
| `brain: used, <environment>: <project>@<branch> <commit>, ...; <n> files, <m> services; saved in <file>` | The answer is saved. It was read from those commits. |
| `brain: <project> is old: <reason>` | The program could not bring that project up to date; its part of the answer is from an earlier commit. |
| `brain: <project> reads <branch> <commit>, but <folder> is at <commit>: what is not on that branch is not seen` | The working copy and the code the program read differ. |
| `brain: <folder> is not a git repository with a commit; not compared` | A `--repo` folder that could not be compared. |
| `brain: <name> is not a project of the answer; <folder> is not compared` | No project of the answer has the name of that `--repo`; write `<project>=<folder>`. |
| `brain: no answer in 60 s; it goes on by itself, ask again later; go on without it` | Still working. A later ask finds it further on. |
| `brain: failed: <why>; go on without it` | It failed. `<why>` is, of what the program wrote as errors, its own last line (`agentic-brain: ...`, shown without that start), else the first line with `Error`, else the first line, 300 characters at most; with none, its exit code. Or what kept the answer from being saved. |
| `brain: failed: KAIZEN_BRAIN names no file: <path>; go on without it` | Nothing was started. |
| `...; the earlier answer of <time> is kept` | Added to `failed` when `--out` already holds an answer, which stays. |
| `brain: failed: the folder of --out does not exist: <folder>; go on without it` | Nothing was started. In Git Bash a UNC path in double quotes loses a backslash: use single quotes. |

## check

```bash
node tools/brain-impact/brain-impact.mjs check <plan.md> --impact <file> [--project <name>] [--repo [<project>=]<folder>]...
```

Reads the task table under `## Tasks` and its `Files` column (format: `tools/waves/README.md`) against the saved answer. `dropped` rows are left out, `done` ones count. Writes nothing. `--repo` is that of `ask`, against the commits of the saved answer, with the same lines.

A `Files` entry names a file of the answer when it is `project/path`, `path` alone, or a folder above either. A path alone is of `--project` when given, else of the only project of the answer that has it.

| Line | What it means |
| --- | --- |
| `brain: answer of <time> for <targets>, <environment>: <project>@<branch> <commit>...` | Always first: what the comparison is made with. Old projects follow. |
| `brain: no answer saved at <file>; plan as without a brain` | The file is missing or is no saved answer. |
| `brain: <name> is not a project of the answer (<projects>): no path written alone is read as its file` | `--project` names no project of the answer. |
| `No task table with a Files column under "## Tasks": nothing is compared.` | The plan has no such table. |
| `<task>: cannot read the files in "<cell>": <why>; its task is skipped` | The cell is not in the format of `tools/waves`. |
| `ambiguous: <path> is in <projects>; write project/path or pass --project` | The entry names nothing until it says which project. |
| `To check, no task names them (<n>):` | Files the change touches that no task names, at most 10: where to start, then what it reaches, what it passes through and what depends on it, nearest and surest first. |
| `<k> more; the whole list is in <file>` | Files not shown. The program's own cuts are added in words. |
| `No test covers (<n>):` | Files of the tasks for which no test was found: choose their validator with care. |
| `not in the answer, so not known: ...` | Entries of the tasks the answer says nothing about. |
| `Services to check: ...` / `Environment variables: ...` | Names only, never values. |
| `every file of the answer is in a task and has a test` | Nothing else to say. |

Each run of `check` with an answer ends with `These are hints: a call built at run time is not seen. The planner decides.`

Exit codes, both commands: 0, also with hints or a failed program; 2 for a wrong use (unknown command or option, a missing argument) or a plan that cannot be read.

## How to see that it was used

The `brain:` line, shown with the task table, and the saved `impact.json` in the item folder.

## Limits

- Only what the code says: a call built at run time, by a name in a variable or from configuration, is not seen.
- The answer is of the branch each project was added with, not of the working copy; `--repo` says when they differ.
- A run that stops waiting leaves its temporary folder (`brain-impact-*`) in the system temp folder, with what the program writes there.
- A Node too old for the program gives the first error line Node prints, which may not name the Node version as the cause.
- Letter case counts when paths are compared.

Test: `node --test tools/brain-impact/brain-impact.test.mjs` (scratch folders and a stand-in program).
