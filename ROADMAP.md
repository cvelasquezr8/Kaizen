# Roadmap
Read when: Future plans

Not now, except the parts marked built. This file keeps the owner's intent on record.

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

## Risk-adaptive workflow (agreed 2026-12-13, partly built)
Owner proposal, debated by two models until they agreed, then approved by the owner. Built: the risk flag, the environment questions with confirmed-risk validators and the discovery challenge step (2026-12-15), and the owner-interaction counts in the weekly report (2026-12-14). Rule retirement has its principle in the improve loop (2026-12-15); its mechanism and the evaluation lab are not started.
- Risk flag per task, normal or high: objective triggers (money, auth, sensitive data, migrations, irreversible operations, external services, timeouts, per-environment config) plus uncertainty read from claim tags. It only goes up; normal never removes a Done means control.
- Pre-mortem: environment risks become questions with mandatory evidence (URL origin per environment, timeout per layer, real latency where authorized). An environment GAP blocks a high task. A confirmed, reproducible risk becomes an executable validator before delivery; otherwise a residual-risk entry with evidence for the owner. Never raise a timeout without finding the correct behavior; no production access.
- Discovery challenge step: triggered questions against the VERIFIED rules a task rests on; VERIFIED records environment and date.
- Owner-interaction counts in the weekly report: automatic, no model in the loop; "avoidable" is marked by the owner or another auditor. Never a score of the owner.
- Rule retirement in the improve loop: principle now, mechanism later; retiring needs evidence and the owner's OK; security controls are never retired for finding nothing.
- Evaluation lab: after skill evals; old vs new Kaizen on a few real cases first; real incidents are candidates.

## Owner words
- Stage 1: "un buscardor o un agente ... que sepa de todo el negocio"
- Stage 2: "en un futuro poder crear algo como esto https://github.com/Gentleman-Programming/gentle-dot ... rust seria lo ideal creo pero en un futuro por el momento no pero que quede constancia ... el asistente usara el mismo harness que usamos para codificar"
- Risk-adaptive workflow: "decirme si estas de acuerdo ... si tienes buenos puntos agregalo al plan"; approval: "ok todo aprobado"
