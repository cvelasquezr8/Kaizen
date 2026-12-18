# Project overrides
Read when: Templates for goal, brief, gaps, task table, audit
Copy to `.kaizen/overrides.md` in the project root and fill it in; rules here apply only to that project. Add other sections below.

## Logger conventions
Every Failure and logs table in a production plan follows these.
- Logger: the library, and how a module gets its logger.
- Levels: when to use debug, info, warn, error and fatal.
- Id fields: the exact field names for who and what, such as `account_id`, `request_id`, `correlation_id`, `payload_hash`.
- Redaction: what is never logged or is masked (secrets, personal data), and where that is enforced.
- Where logs go: the sink, the retention, and how to query them.
