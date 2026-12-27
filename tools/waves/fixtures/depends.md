# Dependencies

| Task | State | Files | Depends | Detail |
|---|---|---|---|---|
| T1 Landed | done | a.js | | est 500 min |
| T2 Cancelled | **dropped** (not needed) | b.js | T99 | after T99 |
| T3 Waits for finished work only | pending | c.js | T1, T2 | est 10 min |
| T4 Waits for two | pending | d.js | `T3` and T5 | est 20 min |
| T5 Waits for nobody | pending | e.js | - | opened last week; est 30 min |
| T6 Waits for a list | pending | f.js | | after T3, T4 and T5; est 40 min |
| T7 Waits for a landed one | pending | g.js | none | After T1. Then the audits; est 5 min |
