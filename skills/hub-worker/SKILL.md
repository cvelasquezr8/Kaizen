---
name: hub-worker
description: Hub and worker session mode, on the owner's order only. Use when the owner says "trabajemos con worker", "modo hub", "delegá a un worker" (mode Solo orquestar), "trabajemos a la par" or "modo doble" (mode A la par); also to switch mode or when the worker nears its quota.
---

Two sessions of the owner work as one team: this session is the hub, his CLI session on his other account is the worker. Start it only on the owner's order, never on your own, and only when he names a worker SESSION (another Claude session or account), not an ordinary subagent. Rules of the roles: `method/execution.md`, Hub and worker session.

## Owner words
1. "Quisiera que esta manera de trabajar no sea extraña para nosotros, si te digo vas a trabajar con un worker, ya sepas como es la conunicacion como es el liderazgo ... me gustaria hacerlo parate del kaizen, ojo no siempre vamos a trabajar asi lo haremos cuando tengamos suficiente cuota o tokens yo te dare la orden"
2. "si la otra session se queda sin cuota nos quedamos hasta un 95% ... se parara en un punto seguro para que sepas hasta donde se quedo y puedas continuar desde ahi ... no que dependas del worker"
3. "hay veces en las cuales tendras que trabajar a la par ... seras el hub y un worker a la vez orquestando ... a la otra seccion no podras a trabajar a opus si no a sonnet"
4. "aveces para ahorrar tokens solo quiero que orquestes y valides, pero cuando tengo ambos tokesn quiero que trabajes a la par"
5. "tu eres el hub, te debe de hacer caso a ti, el es el worker solo debe seguir tus ordenes"
6. "para la siguiente vez debemos de abrir CLI con bypass permission, con sonnet y en esfuerzo en high, anotalo no quiero estar aceptando cada cli que abramos"

## Modes
| Mode | Order | Hub does |
| --- | --- | --- |
| Solo orquestar (default when the owner names none) | "trabajemos con worker", "modo hub", "delegá a un worker" | Plans, assigns, audits with Opus, decides, commits. Executes no task. |
| A la par | "trabajemos a la par", "modo doble" | Same, plus executes its own tasks through its own worker subagents on files the worker session does not touch. |

- The worker SESSION is not the `worker` agent role: its own subagents follow the roles of `method/execution.md` (they never commit or decide).
- The owner switches any time ("ahora a la par", "volvé a solo orquestar"). Confirm the active mode in one line.
- Switch automatically only toward saving: hub near its stop drops to Solo orquestar and tells the owner; worker at 95% means the hub continues alone from the worker's handoff.

## Roles
- Hub (this session, Opus): plans, decides, answers the worker, runs the Opus audits (validator, finding-verifier, review-validator) on the worker's diffs, owns git, keeps the board.
- Worker (the other session, Sonnet only): implements through its own Sonnet subagents and Codex, never decides, reports to the hub by SendMessage.
- Chain of command: the worker takes every work decision from the hub (approvals, design, priorities, scope). Owner decisions go hub, owner, hub. The worker asks the owner directly only for changes to the owner's config (settings.json, CLAUDE.md or core install, permissions), in one line, as the harness requires.

## Setup
1. Find the worker with ListAgents, or the owner names it. When the hub opens a new worker CLI, it starts it in bypass permissions, Sonnet, high effort (owner words 6): `claude --model sonnet --effort high --permission-mode bypassPermissions -n "<item> <task> worker" '<first prompt>'`. A worker in another permission mode holds every cross-session message from bypass-mode sessions until the owner releases it.
2. Send the first message from this template, filled in:

```
You are the worker; I am the hub. Follow my orders; take every work decision from me.
Board: <path of STATUS.md and feature document>
Rules: Kaizen method; Sonnet only; never stage, commit or push (the hub commits); never decide design or scope.
Mode: <Solo orquestar | A la par>. Files you own: <paths>.
Report to me by SendMessage, one short report per task close: status, files changed,
"N reported, M unique, K confirmed", tags [Tn/rk], open questions. Blocking questions only otherwise.
Quota: stop at 95% of your own quota at a safe point (nothing half-edited, work logged, diff left for the hub),
write a handoff file in the item folder with the exact resume point, and tell me.
Start every agent description with [Tn/rk].
```

## Quota
- Worker stops when either of its windows (5-hour or weekly) reaches 95%, at a safe point, and writes the handoff file. The hub continues from that file, never from the worker's memory.
- The hub stops at the core values (90% of the 5-hour window, 96% of the weekly window) unless the owner sets another number for that run.

## Audits
- The hub runs the audits of the risk tier on the worker session's diffs (`method/judges.md`): an Opus validator, plus Codex through the codex-audit wrapper at medium and high. When the worker session wrote the code with Codex, Codex cannot audit it; the second auditor is the `critic` fallback of `method/judges.md`.
- The worker session reports the auditors' counts the hub gives it.

## Metrics
Every agent description starts with `[Tn/rk]`. Record ledger rows with `tools/metrics` (`method/execution.md`, Metrics rows) so both sessions are measured. The worker session records its own row with `node tools/metrics/metrics.mjs record <item-dir> session id=<its session id>` and tags its agents `[Tn/rk]`.
