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
- The hook entries of `hooks/settings.snippet.json` in `settings.json`: the three advisory hooks, the `judge-tripwire` SubagentStop advisory hook (60 s timeout, no `onFailure`), the `instructions-log` InstructionsLoaded advisory hook (5 s timeout, no `onFailure`) and the six guards (`danger-guard`, `sensitive-path-guard` with the judge rules, `commit-guard`, `install-gate`, `codex-guard`, whose one rule is critical and denies in every mode, and `publish-guard`; each with `onFailure: "block"` and a 15 s timeout). The installer never creates the judge store (`~/.kaizen`) and uninstall never touches it. An entry is added only when no hook has the same command; when a guard entry (`onFailure: "block"`) already runs a snippet command, only its `timeout` is set to the snippet value and the plan prints `hook update <event> <command> timeout <old> -> <new>`.
- `kaizen/guards.json` (every guard in `log` mode except `codex-guard` and `publish-guard`, which ship as `enforce`; copied from `hooks/guards.default.json`) and, when the clone has a `checks/private-terms.local.txt`, `kaizen/private-terms.txt` (a copy; its content is never printed). A `kaizen/guards.json` that already exists and is not in the manifest is yours: it is kept as it is (`keep existing kaizen/guards.json`), never replaced. An edited one is kept like any owner-edited file, so switching a guard to `enforce` survives upgrades and uninstall.
- Kaizen hook entries that run from another folder (a clone path, an older install) are replaced by the installed ones: an entry whose command is `node "<any folder>/hooks/<name>/<name>.mjs"` for a hook of the snippet, in the same event, is removed (`remove hook ...`) and the installed entry added, so exactly one entry per Kaizen hook remains. Every other entry is left as it is. The removed entries are recorded in the manifest (`replaced`: event, position, group) and uninstall puts them back (`restore hook <event> <command>`).
- A vendored skill that an enabled plugin also provides is not written: with `enabledPlugins` holding `ponytail@ponytail` as `true`, `skills/ponytail` is skipped (`skip skills/ponytail: provided by plugin ponytail@ponytail`); with the plugin off the vendored copy is written.
- `env.KAIZEN_ROOT` of `settings.json`: the clone the installer runs from (forward slashes), so the hooks find it. It is set only when the key is absent (`set env KAIZEN_ROOT <value>`) and recorded in the manifest; a value that is already there is yours and is kept (`keep existing env KAIZEN_ROOT`, not recorded). A recorded value that is still ours follows the clone when it moves; one you changed is kept and the record dropped (`keep owner-edited env KAIZEN_ROOT`). Other `env` keys are never touched.
- `kaizen/manifest.json`: version, time, a sha256 per owned file, every snippet hook command left in `settings.json` (added now or already there), the backups it made, `core` (`created`, `sep`, the exact separator the append put before the block, and `overlay: true` after an overlay install), `overlay` (the absolute overlay folder, when one was used), `settings` (`created`), when an overlay set one, `outputStyle` (`value`, `hadPrevious`, `previous`) and, when the install set it, `env` (`KAIZEN_ROOT`, the value it wrote). It is rewritten only when something in it changed, so a rerun writes nothing.

## Rules per owned file
| On disk | Action |
| --- | --- |
| missing | write |
| in the manifest and same as Kaizen | nothing |
| in the manifest and unchanged since install | replace |
| in the manifest and edited by you | keep, reported as `keep owner-edited` |
| in the manifest, no longer matching it, and an older Kaizen copy (the clone's git history held exactly these bytes at the same path) | backed up, then replaced |
| not in the manifest (yours before the first install, even with the same bytes) | moved to a backup, then written |
| in the manifest but no longer shipped | removed if unchanged; an older Kaizen copy is backed up, then removed; else kept and reported |

An older Kaizen copy is Kaizen's own file, not an owner edit, so a copy that no longer matches the manifest is not kept for that reason alone. The proof is the clone's git history: the installed bytes, or the same bytes with every CRLF turned into LF, are a version of the file at the same path in any commit reachable from a branch, tag, remote or `HEAD` (merges included). The path is the repo path of the installed one: `kaizen/hooks/` is `hooks/`, `kaizen/tools/` is `tools/`, `skills/` and `agents/` as they are; overlay files and `kaizen/guards.json` have none. Git runs once per install, only when some file would otherwise be kept, with a 20 s limit. Without git, without history, with a broken repository, or for a copy that is uncommitted or never was a version at that path, the recorded hash decides and the file stays `keep owner-edited`. The backup of an older copy is not recorded for restore.

Names that differ only in case count as the same file, and the manifest keeps the new spelling. A path moved by the retire step is not removed again.

Backups go to `kaizen/backups/<YYYYMMDD-HHMMSS>/<path>` and are never overwritten (an existing one stops the run before any write). `CLAUDE.md` and `settings.json` are backed up there before the first change. The agents `gentle-ai-explore` and `qa-runner-haiku` are retired: when present they are moved to the backups.

## Overlay
`--overlay <dir>` adds the private owner layer. The folder holds `owner-rules.md` (required, the owner text without the core block) and, each optional, `about-me.md`, `RTK.md` and `output-styles/**/*.md`. Nothing from it is ever copied into Kaizen.
- `CLAUDE.md` becomes the owner text plus the core block (same append and refresh rules as the Core step; an `owner-rules.md` that already has the marker lines gets the block refreshed in place). It is written only when it differs, so a rerun with the same overlay writes nothing. An existing `CLAUDE.md` is backed up first and the backup is recorded in the manifest.
- `about-me.md`, `RTK.md` and `output-styles/**` are copied to the same relative paths in the target and follow the "Rules per owned file" table.
- Output style: the overlay names one with the `outputStyle` key of a `settings.json` fragment in its folder (only that key is honored; every other key prints `ignore settings key <key>`; a fragment that is not an object, or whose `outputStyle` is not a non-empty string, stops with `overlay settings.json must be an object whose outputStyle is a non-empty string, stopped`), or else with its only `output-styles/*.md` (files in subfolders do not count): the `name:` line of the frontmatter (same line only, without a trailing ` #comment` or surrounding quotes), and when there is no name, the file name without `.md`, which is Claude Code's default style name. When it names one, `outputStyle` is set in the target `settings.json` (backed up first, like any `settings.json` change) and the manifest records `outputStyle: {value, hadPrevious, previous}`: `previous` is the old value exactly as it was (any JSON value) and `hadPrevious` is false when the key was absent. A manifest from an earlier version has only `previous`, where `null` means there was none. A rerun with no change writes nothing. If the owner changed `outputStyle` since, a rerun keeps it and prints `keep owner-edited outputStyle`. When the overlay's style file was kept because the owner edited it, `outputStyle` is not changed either, and the run prints `keep outputStyle <current> (style file owner-edited)`: it never names a style that no installed file defines. An overlay run that no longer names a style puts `previous` back (or deletes the key when `hadPrevious` is false) and prints `restore outputStyle <previous|(none)>` when the value is still ours, or keeps the owner's value and prints `keep owner-edited outputStyle`; either way the record is dropped. A rerun without `--overlay` leaves the setting and its record alone.
- A rerun without `--overlay` only refreshes the core block of the owner text and leaves the overlay files and their records alone. A rerun with an overlay that no longer has a file removes that file when unchanged.
- Uninstall of an overlay install removes `CLAUDE.md` (a copy stays in the backups), then restores the backup recorded at install, so the owner's earlier file comes back byte for byte; with no recorded backup the install created the file and it is just deleted. The overlay files are removed like any owned file.

## Hooks on upgrade
A recorded hook command that left the snippet is removed from `settings.json` (after a backup) and from the manifest, and its script is removed when unchanged. When the owner edited the script, the script and the entry both stay.

## Stops (exit 1, nothing written)
- A link or junction at any existing path component below the target, up to the file (`<path> is a link, stopped`). It applies to install, plan, uninstall and restore.
- `settings.json` that is not a JSON object, or whose `hooks` is not an object of arrays: `settings.json hooks must be an object of arrays, stopped`.
- `settings.json` whose `env` is not an object, or whose `env.KAIZEN_ROOT` is not a string: `settings.json env must be an object of strings, stopped`.
- `--overlay` folder without `owner-rules.md` (`overlay has no owner-rules.md, stopped`), or with a link anywhere inside it (`<path> is a link, stopped`).
- A manifest whose `files` is not an object of path to sha256, whose `hooks` is not a list of `{event, command}`, or whose `backups` is not a list of `{path, backup}`: `manifest is invalid, stopped`.

## External tools
`deps.json` (next to the installer) declares the tools Kaizen needs that this repository does not ship; `catalog/external-tools.md` says why each one is there. It is generic: no account, home or other owner value. The loader (`deps.mjs`) refuses the whole file, before anything runs, when an entry lacks a field, a name repeats, a pinned version is not exact `x.y.z` (or `x.y.z.w`) or is below its minimum, a channel is unknown, an install command does not carry its pin, an argument holds anything outside `A-Z a-z 0-9 @ . _ : / = + { } -`, or Engram is not required.

Each entry: `name`, `tier` (`required`, `recommended`, `optional`), `why`, `fallback` (not for required tools), `check` (a command and a minimum version, a list of version ranges, or the name of a user-scope MCP entry), `pinned`, `install` per platform (`win32`, `linux`), and optionally `configure` (MCP registration), `verify`, `doctor` and `manual` (steps printed, never run). Channels:
- `npm`: `npm install -g <package>@<pinned>`.
- `github-release`: the asset and its checksums file from `https://github.com/<repo>/releases/download/<tag>/`, downloaded with curl, the sha256 compared before anything is extracted, then `tar -xf` and the binary copied to `~/.local/bin` (a file already there is backed up first). On Windows that folder is added once to the user `Path` in `HKCU\Environment`, in the value's own kind (`REG_SZ` or `REG_EXPAND_SZ`, `%VAR%` entries kept) after a backup of the old value; programs started before your next sign-in do not see it. On Linux a `manual` line says when the folder is not on `PATH`. x64 only; another architecture prints `unsupported <tool>: ...`.
- `winget` (always with `--scope user`) is accepted by the loader but no tool uses it today.
- `manual`: the steps are printed (Node and Git on every platform: the installer never elevates). A missing required manual tool is a failure.

Selection: every required and recommended tool; an optional `deps.local.json` in the `--overlay` folder can `add` optional tools, `skip` recommended ones and give `values` per tool (for example a second Codex home, printed in that tool's `manual` lines; values never enter a command). It stops the run before any write (exit 1) when it names an unknown tool, skips a required one, adds a non-optional one, holds a non-string value, or has a key that looks like a secret (`token`, `secret`, `password`, `apikey`, `credential`).

Lines, after the Kaizen lines and only on the user scope (the target is `<home>/.claude`):
- `present <tool> <version>`: the check passed at the minimum or above; nothing runs for it.
- `install <tool>: <command>`, `upgrade <tool> <have> -> <pinned>: <command>`, `configure <tool>: claude mcp add -s user <name> -- ...` (only when no user-scope entry of that name exists; an existing one is yours and is never changed), `verify <tool>: <command>`.
- `unsupported <tool>: <reason>` (no entry for this platform or architecture).
- `manual <tool>: <step>`, last: logins, keys and machine steps you do yourself.

`--plan` runs only read-only commands (the checks, `npm root -g`, `reg query`). `--yes` first applies the Kaizen actions, then per tool and independently: install or upgrade when the binary is missing or older, register the MCP entry when it is absent (also for a binary that is already there), then verify. MCP verify is `claude mcp get <name>`: `Connected` passes, `Failed` or a non-zero exit fails, `Not checked` (Claude Code checks only from a trusted folder) prints `unchecked <tool>` and is not a failure. Timeouts: 30 s per check, 300 s per download, 900 s per install, 120 s per registration or verify. A failed recommended or optional tool prints `failed <tool>: <reason>`, an MCP entry this run added for it is removed again, and the run goes on. A failed required tool prints `failed <tool>: <reason>` and `not attempted: <tools>`, the remaining tool installs stop, the Kaizen install stays, and the run ends with exit 5. A rerun on a set-up machine runs only the checks.

Run record: when a tool command changed something, `kaizen/backups/<stamp>/external-tools.json` lists what this run installed or upgraded (with the previous version), the MCP entries it added, the files it backed up and the user `Path` before and after, each with a fingerprint. `node tools/install/deps.mjs --rollback-plan <record>` prints the exact undo commands and runs none: it undoes an item only while its fingerprint still matches (a tool you changed since, a replaced MCP entry or binary, or a `Path` whose value or kind changed is printed as `keep <item>: changed since the install`). `--uninstall` never touches external tools.

Tests never reach a real machine: the layer runs only on the real user scope with no `NODE_TEST_CONTEXT` (set by `node --test`), or when `KAIZEN_DEPS_FAKE` names a fake file (tests only). The fake file gives the platform, the scratch home (under the temp folder, never your home, and physically the parent of the target: a target that is a link or junction is refused) and the recorded result of every command; a command it does not list answers 127, and every write stays in that home.

## End of an install
The installer runs `checks/doctor.mjs` for the target and prints its output. Exit 0 when the doctor exits 0, 3 or 4 (3: an adapter is unknown, normal in a scratch target; 4: only liveness failed, components with no run evidence yet, which a fresh install cannot fix), else the doctor's exit code. Exit 5: a required external tool failed in this run, or the doctor exits 5 (a required external tool is missing) when the external-tools layer ran; for any other target the doctor's 5 counts as 0, like 3 and 4. A file you edited and the installer kept makes the doctor report `BROKEN` (it differs from Kaizen), so that run exits 1. The doctor reads `<home>/.claude` only, so for a target that is not a `.claude` folder it is skipped (`doctor skipped: target is not a .claude folder`, exit 0).

## Uninstall
- Removes the manifest files that still match their hash (edited ones are kept and reported) and the empty folders left behind.
- Removes the core block and exactly the recorded separator; `CLAUDE.md` is deleted only when it is empty and the install created it, otherwise the rest is written back.
- Removes every `settings.json` hook entry whose command is recorded in the manifest and whose script the uninstall removed, whatever its matcher: a hook that points at a deleted script is dead. An entry whose script was kept (edited by you) stays. One line per removed entry: `remove hook <event> <matcher|*> <command>`. `settings.json` is deleted only when it ends up as `{}` and the install created it.
- Puts `outputStyle` back when the install set it and it still has our value: the recorded `previous` value exactly, or the key is deleted when there was none (`settings.json` is then deleted too if the install created it and nothing else is left). A value the owner changed is kept and printed as `keep owner-edited outputStyle`; with `settings.json` gone it prints `outputStyle not restored: settings.json missing`.
- Removes `env.KAIZEN_ROOT` (`remove env KAIZEN_ROOT`) when it still holds the value the install recorded, and an `env` left empty with it (`settings.json` is then deleted too if the install created it and nothing else is left). A value you changed is kept and printed as `keep owner-edited env KAIZEN_ROOT`; one that was already there before the install is yours and stays.
- Keeps `kaizen/logs/**` and `kaizen/state/**` as they are: the hooks' decision log and run records are the audit trail of what they did, deleting them cannot be undone, and a reinstall continues them. Delete the `kaizen` folder by hand to drop them.
- Copies every recorded backup back to its original path when that path is free. The first backup of a path wins; a path in use, or already restored in this run, prints `restore skipped, <path> in use` and the backup stays.
- Removes the manifest last. Backups stay in `kaizen/backups`.

Test: `node --test tools/install/install.test.mjs` (a copy of Kaizen and a fresh target in temporary folders; never touches a real profile).
