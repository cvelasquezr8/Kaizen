# risk-tier

Computes the review tier of a change from a git diff, so review depth follows risk. Node 20+, no dependencies.

```bash
node tools/risk-tier/risk-tier.mjs --repo <dir> --base <ref> [--head <ref>] [--raise <medium|high>] [--json]
```

Output: `TIER <low|medium|high> candidate <id>`, then one `reason: <text>` line per hit. `--json` prints `{tier, candidate, reasons}`.

- With `--head`, the change is `<base>..<head>` (base must be an ancestor, else exit 2) and `<id>` is the full sha of `<head>`.
- Without `--head`, the change is the working tree against `<base>`, untracked files included. `<id>` is the sha256 of `git diff --binary <base>` taken through a temporary copy of the index, so the real index is never changed.
- Changed paths come from `git diff --no-renames --name-only`: a rename lists the old and the new path.
- Git is started with the words of `hooks/lib/safe-git.mjs`, and a submodule is told by its two commits, so no second git runs inside it; a folder that only looks like a bare repository is not read. A run with no `--head` reads the work tree with the filters of the repository; the close hook always gives `--head`.

Tiers:

| Tier | When |
| --- | --- |
| high | a changed path or an added line matches `HIGH_PATH_PATTERN` or `HIGH_LINE_PATTERN` (the review's two grep patterns), or a changed path is sensitive |
| low | no high hit and every changed path has extension `.md .txt .json .jsonc .yml .yaml .toml .ini .csv`, except `package.json`, `package-lock.json`, `*.lock`, `tsconfig*.json` |
| medium | everything else |

`--raise medium|high` makes the tier the higher of the computed one and the flag (adds `reason: raised by plan` when it changed). `--raise low` or any other value exits 2.

Sensitive paths (`sensitiveKind` of `hooks/lib/path-policy.mjs`) are never read: a changed one is high and excluded from the content diff; an untracked one exits 3.

Candidate without `--head`: the sha256 of `git diff --binary <base>` over the temporary index, with prefixes `a/` and `b/`, no color, no external diff, no textconv, submodules told by their commits and 3 lines of context pinned, so no local git setting (`diff.context` included) changes it.

Paths: a changed or untracked path that is not valid UTF-8, or holds a control character (tab included), a byte order mark or a Unicode line or paragraph separator, exits 2 with `path is not valid UTF-8` or `path has a control or separator character`. Every path of both lists is checked before any untracked file is added to the temporary index. Git environment variables that change pathspecs or the index are ignored, whatever their letter case.

Reasons: `sensitive path <p>`, `high-risk path <p>`, `high-risk added line in <p>:<line>` (one per matching added line; text after a carriage return or Unicode line separator is scanned too), `not docs or config: <p>`, `docs and config only`, `raised by plan`. The path list is the union of tracked and untracked changes. `--repo` may be any folder inside the repository (it is resolved to the top level); caller pathspec variables (`GIT_LITERAL_PATHSPECS` and the like) are ignored. A repeated option exits 2 (`--help` and `-h` are one option), and so does a `--head` that is not a 40-hex sha.

Exit codes: 0 printed, 1 git failure, 2 usage or input error (including `nothing to judge`), 3 sensitive untracked file.

The module exports `computeTier({repo, base, head, raise})` (throws an error with `exitCode`), `HIGH_PATH_PATTERN` and `HIGH_LINE_PATTERN`.

Test: `node --test --test-reporter=tap tools/risk-tier/risk-tier.test.mjs`
