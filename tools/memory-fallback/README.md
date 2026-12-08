# memory-fallback
File-based memory for when the Engram MCP server is missing or fails. Same project names and topic keys as Engram (`odd/<feature>/tasks`, `harness/...`), stored as markdown files. No dependencies; Node 20+.

```
node tools/memory-fallback/memory-fallback.mjs save   --project <p> --title <t> --type <type> [--topic-key <k>] (--content-file <path> | --content <text>)
node tools/memory-fallback/memory-fallback.mjs search --project <p> <query>
node tools/memory-fallback/memory-fallback.mjs get    --project <p> (--topic-key <k> | --id <file id>)
```
- Root folder: `KAIZEN_MEMORY_DIR` when set, else `~/.kaizen/memory`. One folder per project, one file per memory: `<root>/<project>/<id>.md`.
- File: frontmatter (`title`, `type`, `topic_key`, `date`) then the body. Files are written with CRLF; reading accepts CRLF or LF, so a file edited by hand is fine.
- `save` with `--topic-key` is an upsert: the file name derives from the key (`odd/feat-x/tasks` becomes `odd--feat-x--tasks.md`), so a second save with the same key replaces the content and updates `date`. Without a key every save adds a file (`<title slug>-<timestamp>.md`). `--content-file` may use LF or CRLF.
- `search` matches the query, case-insensitive, in the title, the topic key and the body, and prints `<file>` and `<title>` per match (`no matches` when none). `get` prints the whole file (LF); a missing memory exits 1.
- Names are validated: a project is letters, digits, `.`, `_`, `-` starting with a letter or digit (no `..`, no path separators, no absolute path); a topic key is `[a-z0-9._-]` segments joined by `/` (no `..`, no `--`); the type is letters, digits, `_`, `-`; the title is one line.
- Secret-shaped text is refused, nothing is written and the secret is never echoed: private key blocks, secret-key-prefixed tokens, GitHub tokens, Slack tokens, AWS key ids and `password=` / `api_key=` style assignments with a value. The check covers the title and the body.
- Exit: `0` ok, `1` not found or a read/write error, `2` usage error, invalid name or refused content.

Method: `method/brain.md`, Memory. Engram stays the preferred adapter; use this fallback when its MCP server is missing or fails, and say so in the reply.

Test: `node --test tools/memory-fallback/memory-fallback.test.mjs` (scratch folders only; never touches `~/.kaizen`).
