---
name: hub-worker
description: 'Hub mode: one sub chat per task. "modo hub", "modo hub worker", "trabajemos con worker", "delegá a un worker".'
---

# hub worker

Mode: hub worker. Sub chats: 3. CLI panes: 0.

Start only when the owner orders a hub mode or names a worker session; a request for an ordinary worker subagent is not an order. Before acting, read and follow `skills/hub-worker/lifecycle.md`: it holds the modes, the task lifecycle, the stops, the routing, the launcher commands and the roles.

- This session is the hub: it plans, hands each task to its own sub chat (`start_session`), verifies the result, audits it, commits, then archives the sub chat (`archive_session`) and opens the next task.
- No CLI pane opens in this mode.
- Audits of each worker diff follow the task's risk tier (`method/judges.md`).
