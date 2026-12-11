# codex-guard
PreToolUse guard for `Bash` and `PowerShell` (`tool_input.command`). Codex runs only through `tools/codex-audit/codex-audit.mjs`, because on Windows a bare `codex exec` raises a UAC prompt (elevated sandbox in `config.toml`) and the unelevated sandbox fails when `PATH` holds the WindowsApps folder; the wrapper adds the fix (`-c windows.sandbox="unelevated"`, `-c approval_policy="never"`, a clean `PATH`). Agents forget those flags, so this guard blocks the direct call. It parses the command with `hooks/lib/shell-parse.mjs` (so `env`, `bash -c`, `powershell -Command`, `$( )` and a folder or `.exe` in the name are read too) and never runs it.

## Rule
One rule, `codex-direct`, `critical`: it denies in every mode, with no hatch and no allowlist. The reason is fixed text (never the command) and the `Recover:` line gives the wrapper path, computed from the guard's own location (`hooks/` and `tools/` sit side by side).

| Denied | Allowed |
| --- | --- |
| `codex` with no subcommand (interactive), or a prompt (`codex "fix it"`) | `node <...>/codex-audit.mjs ...` (its name is `node`, its script is not a codex script) |
| `codex exec`, `e`, `review`, `resume`, `fork`, with any global options before it (`-m x -c k=v -s ...`) | `codex --version`, `-V`, `-h`, `--help`, also after a subcommand (`codex exec --help`) |
| the same behind `env`, `VAR=x`, `bash -c`, `$( )`, `powershell -Command`, a full path, `.exe` or `.ps1` | management commands: `login`, `logout`, `mcp`, `plugin`, `sandbox`, `features`, `cloud`, `help` and the rest of the list in the script |
| the same through a package runner (`npx`, `pnpx`, `bunx`, `pnpm dlx`, `yarn dlx` with `codex`, `@openai/codex`, `codex@<version>`) or `node <codex.js, codex.mjs, codex or a file under @openai/codex/>` | text that only mentions codex (`echo codex exec`, `grep "codex exec"`, a commit message) |
| a line with a command the parser cannot read (`env --`, `sudo`, `ssh`, `xargs`), when its whole text has `codex` as a word of its own (also `codex.exe`, `@openai/codex`, `codex@<version>`) (fail closed; `auditor=codex` as an argument, `--auditor=codex` and `codex-audit` do not count) | `npx @openai/codex login`, `node codex.js --version` |
| anything after `--` (`codex -- --help` is a prompt), and any subcommand not in the management list | |

## Behavior notes
- `--help`, `-h`, `--version` and `-V` before any `--` allow the call. The first argument that is not an option is the subcommand. Global options that take a value (`-c`, `-m`, `-s`, `-C`, `-p`, `-a`, `--enable`, ...) skip their value; `--opt=value` takes none. A bare `--` means a prompt follows.
- shortcut: the management command list is from `codex --help` of the installed version; a new management command is denied until it is added in `codex-guard.mjs`.
- A subagent is denied the same way. A `# kaizen-allow codex-direct: ...` first line does not unlock it.

## Known limits
- `codex cloud ...` is allowed because it runs remotely, not through the local sandbox.
- shortcut: in PowerShell a quoted bare word (`'codex' exec x`, without `&`) is denied like the call it would be in bash, because the parser does not say whether the command word was quoted; upgrade when it does.
- Whenever the parser cannot read part of the command (`env --`, `sudo`, `ssh`, `timeout`, `xargs`, nesting past its depth limit, an undecodable `-EncodedCommand`, a command name built at run time), the whole raw text is checked, and `codex` counts only as a word of its own (after the start, a space, a quote, a backtick, `/`, `\` or `;|&(`; before the end, a space, a quote, a backtick, `;|&)`, an extension `.exe`, `.cmd`, `.bat`, `.ps1`, `.js`, `.mjs`, or `@<version>`). `-codex` and `codex-audit` do not count, and `=codex` counts only as a shell assignment at command position (`X=codex; $X exec x`, `export X=codex; ...`), so `sudo ls; echo auditor=codex` and `xargs echo auditor=codex` pass.
- Known false deny: a `codex` mention in text (a quoted message, a grep pattern, a path) on a line that also has a command the parser cannot read (`sudo ls; git commit -m "fix codex exec flags"`). Fail closed wins; run the two commands apart. The same goes for an assignment of the word at command position (`FOO=codex; ls`, `echo hi; A=codex`). A command built at run time that never spells the word, is not seen.

## Test
`node --test hooks/codex-guard/codex-guard.test.mjs`. It spawns the guard with a temporary `KAIZEN_GUARD_HOME` and no `guards.json` (log mode), so a deny there proves the rule is critical. It covers the deny and allow corpora, one test per rule variant, the hatch, and the forced-failure case.
