---
name: frontend-check
description: Full frontend review combo. Invokes all frontend/UI skills in sequence. Use when asked to do a frontend review, frontend-check, or full UI/UX analysis.
---

# Frontend Check - Full Combo

When this skill is invoked, run ALL of the following sub-skills in the order listed.
Announce each step before invoking it. Do not skip any step unless not applicable.
If a listed skill is not installed, say which one and go on; `catalog/skills.md` says how to get it.

## Roles
This combo reviews. Edits that come out of it (fixing findings) go to a worker (`worker`) briefed by the orchestrator; the reviewing agent never edits inline. It does not replace the review of the task's risk tier (`method/judges.md`).
The `simplify` step runs only when the owner ordered changes (Change or Item lane). In a review request (Answer lane) list the simplifications as findings instead of running it.

## Execution Order

### Phase 1 - Foundation (always run)
1. Invoke `frontend-design` - core frontend design principles
2. Invoke `typescript-advanced-types` - type safety

### Phase 2 - React and Next.js (if used)
3. Invoke `react-performance` - rendering, memoization, lazy loading
4. Invoke `nextjs-best-practices` - App Router, server components, data fetching

### Phase 3 - Components and styling
5. Invoke `shadcn` - only if the project has components.json
6. Invoke `tailwind-design-system` - only if Tailwind is used

### Phase 4 - UI review
7. Invoke `web-design-guidelines` - Web Interface Guidelines compliance on the UI code. It replaces the excluded `web-design-reviewer`; if the app is running, also inspect the rendered page with the browser QA tool (`chrome-qa`, `catalog/mcp.md`).
8. Invoke `design:accessibility-review` - WCAG 2.1 AA. Optional, desktop app only: skip silently if the `design` plugin is missing.
9. Invoke `design:ux-copy` - microcopy, errors, empty states. Optional, desktop app only: skip silently if the `design` plugin is missing.

### Phase 5 - Final review
10. Invoke `code-review` (Claude Code built-in) - final code review
11. Invoke `simplify` - clean the changed code, no behavior change. Only in the Change or Item lane; in the Answer lane list the simplifications as findings

## Add Skills to This Combo
To add a skill: edit this SKILL.md and add it in the relevant phase.
Example: add `new-skill` to frontend-check in Phase 4.
