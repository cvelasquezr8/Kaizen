# Roadmap
Read when: Future plans

Not now. Nothing here is built or scheduled. This file keeps the owner's intent on record.

## Stage 1
A search tool or an agent that knows the whole business of a domain.
- Answers business questions from the project brain, the graph (graphify) and memory.
- Cites its evidence and tags every claim (`method/discovery.md`, Claim tags).
- Starts as a read-only agent or a search over the brain; no new harness needed.
- Needs: brain with two docs per topic (`method/docs.md`), a built graph, a gap register that stays current.
- Done when a business person gets a correct, cited answer without opening code.

## Stage 2
A desktop assistant in the style of gentle-dot (https://github.com/Gentleman-Programming/gentle-dot).
- Idea: a Rust core, so it runs light and native.
- It reuses the same Kaizen harness used for coding: lanes, planning gate, judges, brain.
- Depends on Stage 1 working first.
- Not started and not decided. Revisit only when the owner asks.

## Proposal under review: risk-adaptive workflow (not approved)
Owner proposal of 2026-12-13. Registered only; evaluated only on the owner's order.
- Gap it targets: both auditors check code against the same spec in the same dev environment, so a missing environment fact (URLs, config, timeouts per layer) passes every audit.
- First read, smallest set: environment-parity and timeout prompts in the `## Risks` pre-mortem, plus where each validator ran (local, dev, staging, prod).
- Then: a hard-trigger risk flag per task (money, auth, sensitive data, destructive migration, external call or timeout, per-environment config), not new lanes.
- Then: owner-interaction episodes in metrics (avoidable questions, corrections), with unknown recorded as unknown, never zero.
- Deferred: apprentice-expert agents (overlaps discovery), a reproducible evaluation lab (after skill evals), composite efficiency scores.

## Owner words
- Stage 1: "un buscardor o un agente ... que sepa de todo el negocio"
- Stage 2: "en un futuro poder crear algo como esto https://github.com/Gentleman-Programming/gentle-dot ... rust seria lo ideal creo pero en un futuro por el momento no pero que quede constancia ... el asistente usara el mismo harness que usamos para codificar"
- Proposal under review: "decirme si estas de acuerdo ... si tienes buenos puntos agregalo al plan"
