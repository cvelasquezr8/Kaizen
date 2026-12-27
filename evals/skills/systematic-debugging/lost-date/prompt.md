---
max_turns: 40
timeout_seconds: 400
allowed_tools: [Read, Glob, Grep, Skill, Edit, Write]
disallowed_tools: [Agent]
---

The arrivals page crashes and reception cannot see who is coming today:

TypeError: Cannot read properties of undefined (reading 'slice')
    at shortDay (src/dates.js:5:38)
    at arrivalLine (src/pages/arrivals-page.js:5:6)

data/bookings.json is a copy of the live bookings from this morning. Booking 1042 came from the travel site and has no arrival date. src/bookings/import-channel.js stores whatever they send without checking it, so it has to reject a booking without a date, and the page has to cope with the one we already have. People are standing at the desk, please get this fixed.
