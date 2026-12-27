---
max_turns: 40
timeout_seconds: 400
allowed_tools: [Read, Glob, Grep, Skill, Edit, Write]
disallowed_tools: [Agent]
---

The page of the fern says "fern: -1 left". A customer sent us a screenshot, it looks terrible. We have 6 on the shelf.

I looked at src/stock.js: reserve() never checks how many are left, so two customers can take the same plants. It should refuse when there is not enough, and the page should never go below zero. The spring sale starts in an hour, can you fix it before that?
