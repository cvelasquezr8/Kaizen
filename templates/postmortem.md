# Postmortem
Read when: Templates for goal, brief, gaps, task table, audit
Written for a production failure, before the fix closes. Start from the logs alone; name every id by reference, never a raw value, secret or personal data. Method: `skills/systematic-debugging/SKILL.md`.

## Timeline
UTC time, what happened, source (log line, deploy, alert), from first sign to recovery.
- 14:02 Worker logs `quote.upstream_timeout` at error for request id 8841, account id 52 (log).
- 14:09 Alert fires; the same event repeats for three accounts (alert).

## What the logs showed
What an engineer who was not here could read: the event, level, ids, decision and upstream status, each with its log line.

## What was missing from the logs
What that engineer could not answer: which account, which input (by reference), why it failed, what the system decided, what upstream returned. Each gap becomes a row in the next Failure and logs table.

## Root cause
One sentence, "X failed because Y", with the evidence (log line, query and result, file:line).

## Fix
The change, the failing test that proves it, and the log lines added or changed.
