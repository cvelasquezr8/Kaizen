# Technical doc outline

Path: `<item folder>/docs/<axis 1>/<axis 2>/technical.md` (the brain links it when one exists). Audience: developers. Evidence is mandatory.

```
# <Topic> (technical)
Axes: <axis 1> / <axis 2>. Updated: <date>.

## Purpose
<One sentence.>

## How it works
1. <Step, with the function or module that does it.>
2. <Step.>

## Key files
| Path | Role | Cited at |
| --- | --- | --- |
| `src/pricing.js` | Applies the discount | `src/pricing.js:42` |

## Decisions and why
- <Chosen option>: <reason and the evidence seen>. Rejected: <option>, because <reason>.

## Limits and risks
- <Known limit, input it does not handle, risk if it changes.>

## Tests
- Covered by: <test file or suite>. Run: `<exact command>`.

## Open gaps
- <G1>: link to the `gaps.md` entry.
```
