# Task table

## Task table
| Task | State | Validator | Expected | Files | Detail | Updated |
| --- | --- | --- | --- | --- | --- | --- |
| T1 Export header | pending | `npm test -- export.spec` | `12 passed, 0 failed` | src/export.js | S1; worker; depends on none; risk normal; RED/GREEN pending | 2026-12-04 |
| T2 Export footer | pending | `npm test -- footer.spec` | `3 passed, 0 failed` | src/footer.js | S2; worker; depends on T1; risk normal; RED/GREEN pending | 2026-12-04 |
| T3 Export totals | pending | `npm test -- totals.spec` | `4 passed, 0 failed` | src/totals.js | S3; worker; Depends on T1 and T2; risk high: public file format | 2026-12-04 |
| T4 Export docs | pending | `npm test -- docs.spec` | `1 passed, 0 failed` | docs/export.md | S4; worker; needs the release notes; risk normal | 2026-12-04 |
