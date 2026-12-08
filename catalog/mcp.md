# MCP catalog

Information only: MCP servers and graph tools used in the setup and how an agent reaches them. Nothing here installs anything.
Evidence date: 2026-12-04 (767 transcripts, last 60 days). Use = tool calls.

| Name | Source | When to use | How | Use (2026-12-04) | Decision | Why |
| --- | --- | --- | --- | --- | --- | --- |
| `engram` | https://github.com/Gentleman-Programming/engram | Persistent memory: save decisions and task closes, search past work, recover context. Preferred adapter; when it is missing, `tools/memory-fallback` keeps the same project and topic keys (method/brain.md). | Install (its README): `brew install gentleman-programming/tap/engram`; Windows, Linux and source builds are in docs/INSTALLATION.md of the repo. Register: `engram setup claude-code`, then restart Claude Code. The server command is `engram mcp --tools=agent` | 1213 tool calls | keep | Preferred memory adapter; `tools/memory-fallback` is the fallback. Most used server after the browser. |
| `chrome-qa` | https://github.com/ChromeDevTools/chrome-devtools-mcp | Browser QA: navigate, click, fill, snapshot, console and network inspection. | Install (its docs): `claude mcp add chrome-devtools --scope user npx chrome-devtools-mcp@latest`; register it under the name `chrome-qa` instead to keep the tool names used here. To attach to an already running Chrome add the argument `--browser-url=http://127.0.0.1:9222` (the docs describe it as a running, debuggable Chrome instance, so Chrome must be started with remote debugging on that port). Needs Node.js LTS and current stable Chrome | 3699 tool calls | keep | Most used tool in the setup. |
| `context7` | https://github.com/upstash/context7 | Library and framework documentation; query it first, fall back to web search only when it has nothing. | MCP server, command `npx -y --package=@upstash/context7-mcp@2.2.5 -- context7-mcp` (taken from the local config; see https://github.com/upstash/context7 README for current steps) | Connection failed on 2026-12-04 (CONNECTION_CLOSED), calls not counted | keep | Preferred source for library docs; check the connection before relying on it. |
| `codegraph` | https://github.com/colbymchenry/codegraph | Code structure questions: callers, impact, architecture. | MCP server or CLI `codegraph` | 23 tool calls | replace | Replaced by graphify. |
| `graphify` | https://github.com/Graphify-Labs/graphify | Turn code, docs and PDFs into a queryable knowledge graph; ask structure and relation questions. | Install (its README, needs Python 3.11.5 to 3.14 and uv or pipx): `uv tool install graphifyy`, then `graphify install`. Build the graph once with `/graphify .` in the assistant, then use `graphify query "<question>"`, `graphify path "<A>" "<B>"` and `graphify explain "<X>"` | 0 (adopted as the replacement) | keep | Replaces codegraph and also covers docs and PDFs. |

Project-specific connectors (for example claude.ai connectors of an employer) are out of Kaizen scope; they belong to the project.
The `ccd_*` servers are built into the desktop app (`untouched`).
Postman MCP is a conditional prerequisite of the postman skills, not a globally kept server.
