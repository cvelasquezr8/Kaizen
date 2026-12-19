---
name: hub-paralelo
description: 'Hub mode: sub chats plus CLI panes. "modo hub en paralelo", "trabajemos a la par", "modo doble".'
---

# hub en paralelo

Mode: hub en paralelo. Sub chats: 3. CLI panes: 4.

Start only on the owner's order. Before acting, read and follow `skills/hub-worker/lifecycle.md`: it holds the modes, the task lifecycle, the stops, the routing, the launcher commands and the roles.

- This session is the hub: it orchestrates both kinds of worker, routes each task by its kind and by which account is at its stop, verifies, audits and commits.
- CLI panes open only through the launcher named in the lifecycle file.
