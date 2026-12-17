# Reporte simple: <item name>
Read when: Templates for goal, brief, gaps, task table, audit
Written at item close as `PLAIN-REPORT.md`, next to the final report, in the owner's language; the headings below stay as written. Audience: anyone with no context. Plain words: no code, file paths, commands, internal ids or tool names. Each rule reuses the business doc of the `docs` skill (rule, worked example, glossary, claim tag); link that doc with descriptive text, never a bare path, and do not copy it. One auditor reads only this file and answers one question: does a reader with no context understand it? Each "no" is a finding.

## Qué se pidió y por qué
The request in the owner's words, quoted (put code, paths or ids in plain words, in brackets), then the problem it solves and who feels it. Two or three sentences.

## Flujo
A diagram from input to result, one box per step, named like the steps below:
```text
<input> -> <step 1> -> <step 2> -> <result>
```

## Pasos
1. <One action in plain words: who or what does it, and what changes.>

Numbered, in the order of the flow.

## Reglas de negocio
| Regla | Ejemplo con números reales | Fuente |
| --- | --- | --- |
| <One sentence.> | <Input, step, result: order of 120, 5% off over 100, pays 114.> | <Owner, data or carrier, with date. Tag.> |

At least one normal case and one edge case. Tag each rule VERIFIED, OWNER-SAID, ASSUMED or GAP.

## Antes y después
What the end user saw or did before, and what now. One line each.

## Pendientes y riesgos
- <Open item or risk>: what can happen, and who decides.

## Glosario
- <Term>: one-line definition. Every domain term used above, and each claim tag used.
