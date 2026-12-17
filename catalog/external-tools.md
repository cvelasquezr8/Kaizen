# External tools catalog

Tools Kaizen needs that do not ship in this repository. `tools/install/deps.json` is the only source of their checks, pinned versions, install commands, MCP registration and verify steps; this page says why each one is there and what happens without it, and never repeats a command or a version.
The installer lists them with `--plan` and installs the required and recommended ones with `--yes` (rules: `tools/install/README.md`, External tools). The doctor reports each one: a missing required tool is `BROKEN`, a missing recommended or optional tool is `MISSING` with the fallback below.
Evidence date: 2026-12-16 (usage over 14 days on one machine: rtk 13075 hook rewrites, chrome-qa 2567 tool calls, Engram 1080 tool calls, Codex 585 wrapper runs, gh 107 runs, context7 0 calls).
Plugins and third-party skills are not external tools: they come in only through the quarantine flow of `catalog/plugins.md` and `catalog/skills.md`.

| Name | Tier | Why | Fallback when missing | Doctor line |
| --- | --- | --- | --- | --- |
| `node` | required | The installer, hooks, tools and checks are Node scripts with no dependencies; its version range also covers the pinned chrome-qa server. | none: nothing of Kaizen runs; install it by hand (manual step) | `node` |
| `git` | required | Clone, work-unit commits and the Bash tool on Windows (Git Bash). | none: install it by hand (manual step; the installer never elevates) | `git` |
| `claude-code` | required | The guards rely on `onFailure: "block"`, which older versions ignore. | none: a crashed guard would let every call through | `claude-code` |
| `engram` | required | The memory MCP server: the memory rules (save after every decision, resume from memory) depend on it. | none: memory saves and resume fail | `engram` |
| `codex` | recommended | The second auditor, run only through `tools/codex-audit`. | the `validator` agent runs the second audit | `codex` |
| `rtk` | recommended | Condenses command output through its PreToolUse hook. | none needed: output is just not condensed | `rtk` |
| `gh` | recommended | GitHub work and git credentials. | no pull request or GitHub work; pushes need another credential | `gh` |
| `chrome-qa` | recommended | One shared QA browser per machine for live browser checks (the chrome-devtools MCP server attached to the running Chrome on its debugging port). | browser QA is skipped | `chrome-qa` |
| `context7` | optional | Library and framework documentation. | the web research agent covers library docs | `context7` |
| `ccstatusline` | optional | Quota and context in the status line. | quota stops rely on the usage card | `ccstatusline` |
