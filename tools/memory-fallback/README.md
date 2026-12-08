# memory-fallback
File-based memory for when the Engram MCP server is missing or fails. Same project names and topic keys as Engram (`odd/<feature>/tasks`, `harness/...`), stored as markdown files. No dependencies; Node 20+.

```
node tools/memory-fallback/memory-fallback.mjs save   --project <p> --title <t> --type <type> [--topic-key <k>] (--content-file <path> | --content <text>)
node tools/memory-fallback/memory-fallback.mjs search --project <p> <query>
node tools/memory-fallback/memory-fallback.mjs get    --project <p> (--topic-key <k> | --id <file id>)
```
- Root folder: `KAIZEN_MEMORY_DIR` when set, else `~/.kaizen/memory`. One folder per project, one file per memory: `<root>/<project>/<id>.md`.
- File: frontmatter (`title`, `type`, `topic_key`, `date`) then the body. Files are written with CRLF; reading accepts CRLF or LF, and UTF-16 (BOM) or UTF-8 (BOM) files are decoded, so a file edited by hand or a `--content-file` made by a Windows shell redirect is fine.
- `save` with `--topic-key` is an upsert. The file name is `<key slug>-<12 hex of the key's sha256>.md` (`odd/feat-x/tasks` becomes `odd-feat-x-tasks-<hash>.md`), so keys that differ only in `/`, `-` or `.` (`a-/b` and `a/-b`) never share a file. The exact key lives in the `topic_key` frontmatter line and decides which file `save` and `get` use, whatever the file is called; a second save with the same key replaces the content (atomically) and updates `date`. Without a key every save adds a file (`<title slug>-<timestamp in ms>-<random>.md`). Files are created exclusively, so parallel saves never overwrite each other. `--content-file` may use LF or CRLF. `--` ends the options (`search --project p -- --text`); an option value that starts with `--` is a value.
- `search` matches the query, case-insensitive, in the title, the topic key and the body, and prints `<file>` and `<title>` per match (`no matches` when none). `get` prints the whole file (LF); a missing memory exits 1.
- Names are validated: a project is a canonical id, lowercase letters, digits and `-` starting with a letter or digit, and not a Windows reserved name (`con`, `prn`, `aux`, `nul`, `com1`-`com9`, `lpt1`-`lpt9`); a topic key is `[a-z0-9._-]` segments joined by `/` (no `..`, no `--`) and every accepted key round-trips save, get and search; the type is letters, digits, `_`, `-`; the title is one line.
- Secret-shaped text is refused, nothing is written and the secret is never echoed: private key blocks, secret-key-prefixed tokens, GitHub tokens (classic and fine-grained), Slack tokens, JWTs, Google API keys, AWS key ids and AWS secret keys, and key and value pairs for `password`, `secret`, `token`, `api_key`, `apikey`, `private_key` in `key=value`, `key: value`, JSON and YAML form (the value on the same line). The check covers the title and the body.
- Exit: `0` ok, `1` not found or a read/write error, `2` usage error, invalid name or refused content.

Method: `method/brain.md`, Memory. Engram stays the preferred adapter; use this fallback when its MCP server is missing or fails, and say so in the reply.

Changes from the first version: project ids are now canonical lowercase (no uppercase, `.` or `_`), and memory files are named by a hash of the key, so a folder written by the first version still reads by `--id` and by `search`, and `get --topic-key` finds old files too (it matches the frontmatter), but its project folder must be renamed to lowercase by hand.

Test: `node --test tools/memory-fallback/memory-fallback.test.mjs` (scratch folders only; never touches `~/.kaizen`).
