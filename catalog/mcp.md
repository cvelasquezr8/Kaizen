# MCP catalog

Information only: MCP servers and graph tools used in the setup and how an agent reaches them. Nothing here installs anything.
Evidence date: 2026-12-04 (767 transcripts, last 60 days). Use = tool calls.

| Name | Source | When to use | How | Use (2026-12-04) | Decision | Why |
| --- | --- | --- | --- | --- | --- | --- |
| `engram` | https://github.com/Gentleman-Programming/engram | Persistent memory: save decisions and task closes, search past work, recover context. Required external tool: the doctor reports it `BROKEN` when missing. `tools/memory-fallback` keeps the same project and topic keys (method/brain.md) only as an emergency file fallback (not yet practiced). | Installed and registered by the installer (`tools/install/deps.json`; tier and fallback in `catalog/external-tools.md`); `node tools/install/install.mjs --plan` prints the exact commands | 1213 tool calls | keep | Required memory server (the memory rules depend on it). Most used server after the browser. |
| `chrome-qa` | https://github.com/ChromeDevTools/chrome-devtools-mcp | Browser QA: navigate, click, fill, snapshot, console and network inspection. One shared QA browser per machine: every agent session and every live test attaches to the same Chrome (one `--user-data-dir` the owner names, remote debugging on port 9222) by default; never create another browser profile, user-data-dir or browser MCP config for a test. | Installed and registered by the installer (`tools/install/deps.json`; tier and fallback in `catalog/external-tools.md`); `node tools/install/install.mjs --plan` prints the exact commands | 3699 tool calls | keep | Most used tool in the setup. |
| `context7` | https://github.com/upstash/context7 | Library and framework documentation; query it first, fall back to web search only when it has nothing. | Installed and registered by the installer (`tools/install/deps.json`; tier and fallback in `catalog/external-tools.md`); `node tools/install/install.mjs --plan` prints the exact commands | Connection failed on 2026-12-04 (CONNECTION_CLOSED), calls not counted | keep | Preferred source for library docs; check the connection before relying on it. |
| `codegraph` | https://github.com/colbymchenry/codegraph | Code structure questions: callers, impact, architecture. | MCP server or CLI `codegraph` | 23 tool calls | replace | Replaced by graphify. |
| `graphify` | https://github.com/Graphify-Labs/graphify | Turn code, docs and PDFs into a queryable knowledge graph; ask structure and relation questions. | Install (its README, needs Python 3.11.5 to 3.14 and uv or pipx): `uv tool install graphifyy`, then `graphify install`. Build the graph once with `/graphify .` in the assistant, then use `graphify query "<question>"`, `graphify path "<A>" "<B>"` and `graphify explain "<X>"` | 0 (adopted as the replacement) | keep | Replaces codegraph and also covers docs and PDFs. |

Project-specific connectors (for example claude.ai connectors of an employer) are out of Kaizen scope; they belong to the project.
The `ccd_*` servers are built into the desktop app (`untouched`).
Postman MCP is a conditional prerequisite of the postman skills, not a globally kept server.
