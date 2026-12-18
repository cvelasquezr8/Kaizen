---
name: backend-check
description: Full backend review combo. Invokes all backend skills in sequence for Node.js/NestJS/TypeScript code. Use when asked to do a backend review, backend-check, or full backend analysis.
---

# Backend Check - Full Combo

When this skill is invoked, run ALL of the following sub-skills in the order listed.
Announce each step before invoking it. Do not skip any step unless the project clearly does not use that technology.
If a listed skill is not installed, say which one and go on; `catalog/skills.md` says how to get it.

## Roles
This combo reviews. Edits that come out of it (fixing findings) go to a worker (`worker`) briefed by the orchestrator; the reviewing agent never edits inline. It does not replace the review of the task's risk tier (`method/judges.md`).
The `simplify` step runs only when the owner ordered changes (Change or Item lane). In a review request (Answer lane) list the simplifications as findings instead of running it.

## Execution Order

### Phase 1 - Foundation (always run)
1. Invoke `nodejs-backend-patterns` - middleware, API design, service structure
2. Invoke `typescript-advanced-types` - type safety and utility types

### Phase 2 - NestJS (run if project uses NestJS)
3. Invoke `nestjs-best-practices` - architecture, modules, DI
4. Invoke `nestjs-expert` - guards, interceptors, pipes, DTOs
5. Invoke `nestjs-code-review` - NestJS-specific code review
6. Invoke `nestjs-testing` - testing strategies
7. Invoke `nestjs-typeorm-integration` - only if the project uses TypeORM
8. Invoke `prisma-client-api` (queries, filters, operators) and `prisma-cli` (generate, migrate) - only if the project uses Prisma
9. Invoke `nestjs-websocket` - only if WebSockets are used
10. Invoke `cron-scheduling` - only if scheduled jobs are used

### Phase 3 - Errors and security
11. Invoke `error-handling-patterns` - exceptions, propagation, graceful degradation
12. Invoke `api-security-best-practices` - auth, input validation, rate limiting
13. Invoke `error-pattern-safety` - only if the change touches GitHub agentic workflows

### Phase 4 - Final review
14. Invoke `code-review` (Claude Code built-in) - full code review pass
15. Invoke `simplify` - clean the changed code, no behavior change. Only in the Change or Item lane; in the Answer lane list the simplifications as findings

## Add Skills to This Combo
To add a skill: edit this SKILL.md and add the new skill in the relevant phase above.
Example: add `new-skill` to backend-check in Phase 3.
