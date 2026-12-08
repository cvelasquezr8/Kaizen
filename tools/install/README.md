# install
One-command installer for the Kaizen core, skills, agents, hooks and tools. No dependencies; Node 20+.

```
node tools/install/install.mjs [--target <dir>] [--overlay <dir>] [--plan] [--yes] [--uninstall]
```
- `--target <dir>`: default `<home>/.claude` (user scope). Project scope: `<project>/.claude`. An empty value is a usage error. The target itself may be a link.
- `--overlay <dir>`: a private folder with the owner layer (see Overlay below). An empty value, a folder that does not exist, a link, or use with `--uninstall` is a usage error.
- `--plan`: print one line per action (`write`, `replace`, `keep owner-edited`, `backup <path> -> <backup>`, `remove`, `core appended|refreshed|up to date`, `hook add <event> <command>`, `remove hook <event> <matcher|*> <command>`) and write nothing, not even folders. Exit 0.
- `--yes`: apply. Without `--yes` and without `--plan` the plan is printed, then `rerun with --yes to apply`, exit 2, nothing written.
- `--uninstall`: the reverse; needs `--yes` to apply or `--plan` to print.
- A usage error (unknown flag, missing or empty value, `--plan` with `--yes`) prints the usage line on stderr, exit 2.

The whole plan is built and checked before the first write, so every stop below (exit 1) leaves the target untouched, in plan mode too.

## What it owns
Paths below are relative to the target; the installer touches nothing else (never `<project>/.kaizen/`, never `~/.pi`).
- The core block of `CLAUDE.md` between the `kaizen-core` marker lines (same rules as the README "Core" step; bad markers print `core markers must be one start line followed by one end line, stopped`).
- `skills/<name>/**`, `agents/*`, `kaizen/hooks/**`, `kaizen/tools/**`.
- The three hook entries of `hooks/settings.snippet.json` in `settings.json`, added only when no hook has the same command.
- `kaizen/manifest.json`: version, time, a sha256 per owned file, every snippet hook command left in `settings.json` (added now or already there), the backups it made, `core` (`created`, `sep`, the exact separator the append put before the block, and `overlay: true` after an overlay install), `overlay` (the absolute overlay folder, when one was used) and `settings` (`created`). It is rewritten only when something in it changed, so a rerun writes nothing.

## Rules per owned file
| On disk | Action |
| --- | --- |
| missing | write |
| in the manifest and same as Kaizen | nothing |
| in the manifest and unchanged since install | replace |
| in the manifest and edited by you | keep, reported as `keep owner-edited` |
| not in the manifest (yours before the first install, even with the same bytes) | moved to a backup, then written |
| in the manifest but no longer shipped | removed if unchanged, else kept and reported |

Names that differ only in case count as the same file, and the manifest keeps the new spelling. A path moved by the retire step is not removed again.

Backups go to `kaizen/backups/<YYYYMMDD-HHMMSS>/<path>` and are never overwritten (an existing one stops the run before any write). `CLAUDE.md` and `settings.json` are backed up there before the first change. The agents `gentle-ai-explore` and `qa-runner-haiku` are retired: when present they are moved to the backups.

## Overlay
`--overlay <dir>` adds the private owner layer. The folder holds `owner-rules.md` (required, the owner text without the core block) and, each optional, `about-me.md`, `RTK.md` and `output-styles/**/*.md`. Nothing from it is ever copied into Kaizen.
- `CLAUDE.md` becomes the owner text plus the core block (same append and refresh rules as the Core step; an `owner-rules.md` that already has the marker lines gets the block refreshed in place). It is written only when it differs, so a rerun with the same overlay writes nothing. An existing `CLAUDE.md` is backed up first and the backup is recorded in the manifest.
- `about-me.md`, `RTK.md` and `output-styles/**` are copied to the same relative paths in the target and follow the "Rules per owned file" table.
- A rerun without `--overlay` only refreshes the core block of the owner text and leaves the overlay files and their records alone. A rerun with an overlay that no longer has a file removes that file when unchanged.
- Uninstall of an overlay install removes `CLAUDE.md` (a copy stays in the backups), then restores the backup recorded at install, so the owner's earlier file comes back byte for byte; with no recorded backup the install created the file and it is just deleted. The overlay files are removed like any owned file.

## Hooks on upgrade
A recorded hook command that left the snippet is removed from `settings.json` (after a backup) and from the manifest, and its script is removed when unchanged. When the owner edited the script, the script and the entry both stay.

## Stops (exit 1, nothing written)
- A link or junction at any existing path component below the target, up to the file (`<path> is a link, stopped`). It applies to install, plan, uninstall and restore.
- `settings.json` that is not a JSON object, or whose `hooks` is not an object of arrays: `settings.json hooks must be an object of arrays, stopped`.
- `--overlay` folder without `owner-rules.md` (`overlay has no owner-rules.md, stopped`), or with a link anywhere inside it (`<path> is a link, stopped`).
- A manifest whose `files` is not an object of path to sha256, whose `hooks` is not a list of `{event, command}`, or whose `backups` is not a list of `{path, backup}`: `manifest is invalid, stopped`.

## End of an install
The installer runs `checks/doctor.mjs` for the target and prints its output. Exit 0 when the doctor exits 0 or 3 (an adapter is unknown, normal in a scratch target), else the doctor's exit code. A file you edited and the installer kept makes the doctor report `BROKEN` (it differs from Kaizen), so that run exits 1. The doctor reads `<home>/.claude` only, so for a target that is not a `.claude` folder it is skipped (`doctor skipped: target is not a .claude folder`, exit 0).

## Uninstall
- Removes the manifest files that still match their hash (edited ones are kept and reported) and the empty folders left behind.
- Removes the core block and exactly the recorded separator; `CLAUDE.md` is deleted only when it is empty and the install created it, otherwise the rest is written back.
- Removes every `settings.json` hook entry whose command is recorded in the manifest and whose script the uninstall removed, whatever its matcher: a hook that points at a deleted script is dead. An entry whose script was kept (edited by you) stays. One line per removed entry: `remove hook <event> <matcher|*> <command>`. `settings.json` is deleted only when it ends up as `{}` and the install created it.
- Copies every recorded backup back to its original path when that path is free. The first backup of a path wins; a path in use, or already restored in this run, prints `restore skipped, <path> in use` and the backup stays.
- Removes the manifest last. Backups stay in `kaizen/backups`.

Test: `node --test tools/install/install.test.mjs` (a copy of Kaizen and a fresh target in temporary folders; never touches a real profile).
