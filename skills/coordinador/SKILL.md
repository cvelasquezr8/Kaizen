---
name: coordinador
description: 'Low memory, "which session first"; "coordiná las sesiones", "no hay memoria". Not for subagents, panes, task splits.'
---

# coordinador

When memory is short, one session decides which works first, enforces it with the session turns of the memory queue, and keeps the line moving until nobody waits. `tools/memcheck/README.md`, Session turns, has every option and exit code.

## When
- A memcheck deny or LOW verdict says to run this skill: run it at once, without asking the owner.
- The owner asks: "coordiná las sesiones", "qué sesión va primero", "no hay memoria".

A subagent or a hub worker pane never coordinates: it reports the shortage to its parent or hub. Splitting one task among workers belongs to the hub skills.

## Rules
- The owner's order wins over the list.
- A turn gives memory, never approval: pushes, merges, installs, closes and real transactions keep their own rules. When passing on an approval, quote the owner's words.
- Ask another session only for what your own session is allowed to do.
- Another session's report is not proof: check the result.
- Ask the owner before closing a server, a tab or a session, before a restart, and before anything that leaves the machine.

## Steps

### 1. Claim
Note the resume point of your own blocked work; it takes its place in the order like any other.
```
node "$KAIZEN_ROOT/tools/memcheck/turns.mjs" claim
```
Exit 2: another session coordinates. Send it what you need and how many GB, then end the turn. `claim --take-over` replaces it: when the owner asks this session to coordinate, or without asking when the holder `claim` names is not among the live sessions. Exit 1: tell the owner the error.

Done when `claim` printed this session as coordinator.

### 2. Measure
```
node "$KAIZEN_ROOT/tools/memcheck/memcheck.mjs" --need <GB>
node "$KAIZEN_ROOT/tools/memcheck/ramqueue.mjs" --status
node "$KAIZEN_ROOT/tools/memcheck/turns.mjs" show --json
```
On Windows the number that counts is free commit, never free RAM. When WSL runs, list its processes too: `wsl --exec ps -eo pid,rss,comm --sort=-rss`.

Done when you have the free and reserved GB, the leases held, the waiters, the live sessions and the heaviest processes by name.

### 3. Ask
Send every live session the five questions, one message each. Desktop app: `list_sessions`, then `SendMessage` to the `local_` id. No answer: read its last events (`list_events`). A session waiting for the owner's input cannot answer: tell the owner which one.

```
Memory is short and this session coordinates the turns. Answer in one message:
1. Which task, and which exact step?
2. What is left, and how much of it is heavy work (tests, builds, subagents, GB)?
3. Which processes of yours are live, and which can close without loss?
4. Is anything unsaved?
5. Who waits for your result?
```

Done when every live session has answered, or the owner knows why it cannot.

### 4. Order
Rank by the first rule that tells two sessions apart:
1. What the owner says.
2. Company work, or work somebody waits for.
3. Work that ends soon.
4. Long Kaizen improvements.
5. Work waiting on a third party.

Done when the owner has the free GB, the heaviest processes and one table: place, session, what is left, why.

### 5. Enforce
```
node "$KAIZEN_ROOT/tools/memcheck/turns.mjs" set <session> --state turn|wait|pause [--priority N] [--reason "<text>"] [--hours N]
```
- `turn`: the first sessions whose summed need fits in the free memory minus the reserved. `wait`: the next ones. `pause`: what can stop.
- `--priority` is the place, 0 to 99, lower goes first. `<session>` is a Claude session id or a `local_` id.
- A pause stops only new heavy work: what runs finishes. It ends by itself after 12 hours at most.
- `wait` only ranks lower: a waiting session can be admitted while the first still works. When two sessions touch the same shared thing (an install, a branch, one browser profile), the second gets `pause`, and the turn passes to it only after the first one's running work ended. Your own deferred work gets `wait`: the coordinator cannot pause itself.

Then send each session its state:

```
Your state: <turn|wait|pause>, place <N>. Reason: <why>.
You may: <the heavy work you got the turn for | light work only: reading, editing, small commands>.
This gives memory, not approval: your other rules stay.
Message me when your heavy work ends or your need changes.
```

Done when `turns.mjs show` lists every live session with its state and each one was told.

### 6. Still short
Only with the owner's yes, one question at a time: close a server, a tab or a session, restart WSL or the PC, change the page file. Before each one, check that nothing is connected to it and that a page reload cannot send anything real. The session that started a server restarts it. Before a restart, every session confirms its resume point is written, and you check the files on disk yourself.

Done when the next turn fits in memory, or the owner has answered every question.

### 7. Advance
When a session reports it finished: check its result, remove its entry (`node "$KAIZEN_ROOT/tools/memcheck/turns.mjs" clear <session>`), measure again, give the next turn and tell that session. Wake on messages, never poll. A higher-priority request from the owner reorders at once.

Done when the next waiter has its turn and was told.

### 8. Close
When nobody waits for memory:
```
node "$KAIZEN_ROOT/tools/memcheck/turns.mjs" release
```
Save the outcome to memory and tell the owner in a few lines what finished and what is left.

Done when `turns.mjs show` prints `coordinator: none`.

## Without the desktop session tools
Use `ListAgents` and `SendMessage`. With neither, set the turns and show the owner the table.
