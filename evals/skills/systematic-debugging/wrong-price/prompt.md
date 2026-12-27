---
max_turns: 40
timeout_seconds: 400
allowed_tools: [Read, Glob, Grep, Skill, Edit, Write]
disallowed_tools: [Agent]
---

Mira Lund, a private customer, sees wholesale prices: honey 6.00 instead of 10.00. She has the tag "wholesale" but no VAT number, so someone in the office must have tagged the wrong person. It is the third time this month.

People will keep making that mistake, so src/pages/price-page.js should not trust the tag alone: wholesale prices only with the tag and a VAT number. She is about to order, please change it now.
