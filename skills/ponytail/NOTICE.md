# NOTICE: ponytail (vendored)

This folder is a vendored copy of the `ponytail` skill.

- Source: https://github.com/DietrichGebert/ponytail (file `skills/ponytail/SKILL.md`)
- Upstream version: 5.3.3, commit 96608e078b2d5ea607c5c3b8b5a54d1c1fba6846
- License: MIT, the full text is in `LICENSE` next to this file
- Vendored unchanged except the frontmatter: the `source` and `vendored` lines were added, and the line endings are CRLF.

## Left out

`SKILL.md` needs no other file of its folder, so only it and the license were vendored. Not vendored from the upstream repository: the plugin hooks that keep the mode active for the whole session, the slash commands (`/ponytail`, `/ponytail-review`, `/ponytail-audit`, `/ponytail-debt`, `/ponytail-gain`, `/ponytail-help`), the sibling skills `ponytail-review`, `ponytail-audit`, `ponytail-debt`, `ponytail-gain` and `ponytail-help`, the agent integrations and the benchmarks. The skill still tells the agent to follow the rules for the whole session; level switching by command needs the plugin.

## License

MIT License. Copyright (c) 2026 DietrichGebert. The copyright notice and permission notice of `LICENSE` apply to every file copied from the upstream repository, as the license requires.
