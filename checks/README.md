# Kaizen checks
Read-only validators, no dependencies. Run each from the repo root with Node 20+.

| Script | Proves | Pass line |
|---|---|---|
| `check-core.mjs` | CORE.md size, headings, required rules, pointer table, CRLF, scope scan, catalog consistency | `CORE OK` |
| `check-catalog.mjs` | catalog tables match the owner decisions and the machine (skills, plugins, agents, MCP, hooks) | `CATALOG OK` |
| `check-method.mjs` | method docs, templates, ROADMAP, CHANGELOG (CHANGELOG.md plus changelog/*.md archives, each under the size cap), evidence: headings, triggers, phrases, links, scope scan | `METHOD OK` |
| `check-skills.mjs` | every skill folder: frontmatter, size, CRLF, scope scan, excluded names, links; a skill with a `vendored:` frontmatter field also needs `license`, `source`, `LICENSE` and `NOTICE.md` (test: `node --test checks/check-skills.test.mjs`) | `SKILLS OK` |
| `check-hooks.mjs` | every hook folder under `hooks/`: a guard has a test, `onFailure: "block"` in the snippet and a forced-failure test case; any other hook has a `// class: advisory - <reason>` header line (test: `node --test checks/check-hooks.test.mjs`) | `HOOKS OK` |

```
node checks/check-core.mjs --strict [root]
node checks/check-catalog.mjs
node checks/check-method.mjs [root]
node checks/check-skills.mjs [folder ...]
node checks/check-hooks.mjs [root]
```
`check-core.mjs`, `check-method.mjs` and `check-hooks.mjs` take an optional positional repo root; it wins over `KAIZEN_ROOT`.
Each exits 1 and prints a FAIL line on any failed check. `check-hooks.mjs` exits 3 when `hooks/settings.snippet.json` cannot be read.

## Environment overrides
- `KAIZEN_ROOT`: repo root (default: parent of `checks/`). Use it to test a copy.
- `KAIZEN_CATALOG_DIR`: catalog folder (default: `<root>/catalog`).
- `KAIZEN_THIRD_PARTY_JSON`: path to an external third-party skills list. Enables the own-vs-third-party comparison in `check-catalog.mjs`. Unset: prints `SKIP third-party comparison (set KAIZEN_THIRD_PARTY_JSON)` and continues. Set but missing, empty or invalid: FAIL.
- `KAIZEN_PLUGINS_JSON`: companion plugins list, required when the comparison is enabled (default `<list dir>/../config/claude/plugins.json`). Missing or invalid: FAIL.
- `KAIZEN_ALLOW_NO_PRIVATE_TERMS=1`: run without the private-terms file (see below).

`check-catalog.mjs` also reads `~/.claude` (skills, agents, settings, `.claude.json`), so it only passes on a machine set up as the catalog describes.

## Private terms
Company, client and person names must not appear in the repo, so the name scan loads them at run time from `checks/private-terms.local.txt`: one term per line, `#` comments, case-insensitive substring match. The file is git-ignored on purpose; each owner keeps their own. `check-core`, `check-method` and `check-skills` FAIL (`private-terms.local.txt missing or empty`) when it is missing or has no terms, so a fresh clone never passes a weaker scan unnoticed. Set `KAIZEN_ALLOW_NO_PRIVATE_TERMS=1` to print `NOTE no private-terms.local.txt: name scan uses generic patterns only` and run only the generic scans (emails, secrets, drive-letter and home paths, internal ids, private workspace paths).
