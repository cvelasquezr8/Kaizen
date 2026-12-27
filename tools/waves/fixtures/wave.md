# Wave table

## Wave 1

| Task | State | Risk | Files | Validator | Expected | Detail |
|---|---|---|---|---|---|---|
| T1 Export tool | in progress | medium | tools/export/ (new folder: export.mjs, export.test.mjs, README.md) | `node --test tools/export/export.test.mjs` | `# fail 0` | pane; est 90 min |
| T2 Import options | pending | medium | `tools/import/import.mjs`, README.md (one line) | `node --test tools/import/import.test.mjs` | `# fail 0` | pane; est 45 min |
| T3 Report header | pending | low | tools/report/report.mjs, README.md | `node checks/check.mjs` | `OK` | est 30 min |
| T4 Export docs | pending | low | docs/export.md | `node checks/check.mjs` | `OK` | after T1; est 60 min |
| T5 Discovery | in progress | low | none | report has a cause | `DONE` | est 45 min |
| T6 Bookkeeping | in progress | low | item folder only | `node checks/check.mjs` | `OK` | sub chat |
| T7 Threat page | pending | low | docs/PAGE.md (new), hooks/README.md (one pointer line) | `node checks/check.mjs` | `OK` | est 20 min |
