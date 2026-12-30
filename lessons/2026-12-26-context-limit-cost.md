# Lesson: the context limit is the owner's choice, not a proven cost or quality rule

- Date: 2026-12-26
- Cue key: limit-without-probe
- Cue: a context limit of 200k tokens was adopted and pinned by a check with no probe behind it, although the board line for that change said to "probe it on the same task before adopting it".
- Signal: an owner correction: the limit had to be probed before it counted as adopted.
- Lesson: state the context limit as the owner's choice. Do not claim that it saves cost or protects quality until a probe shows it.
- Change: `method/runtime.md`, Handoff: the limit line gives its reason, and one guidance line sends unrelated requests to a new or cleared session.
- Evidence: two pairs of runs on one task with the worker model, scored on ten small rulings and on hidden tests. One arm handed off near 200k and finished in a fresh session; the other carried on to about 280k. Every run kept all ten rulings and passed the hidden tests. Cached tokens read per run: about 3.3M with the handoff, about 4.0M without it. Input, output and cache writes were about 0.26M per run in both arms. The arm without the handoff also read about 75k tokens of extra padding that the handoff arm never read.
- Probe result: no quality difference in either pair; the handoff itself lost nothing. The handoff arm read about 17 percent fewer cached tokens and was about 3 percent cheaper by the recorded cost, but with the extra padding the cost effect is not isolated. Without padding, the one control run with a handoff cost about 50 percent more than the one without. Neither the quality claim nor the cost claim is shown.
- Control: two runs below the limit, one with a handoff and one without, both kept all ten rulings and passed the hidden tests, so the checks work when context is not the issue. Outcome: accept.
- Label: confounded: the cost effect is not isolated, because one arm also read extra padding.
- Confidence: low for a cost effect, which is not isolated, and low for quality. Limits: one task, one model, one point (near 200k against about 280k), padding by file reading, which is cleaner than the history of real work. For quality the task was likely too easy to lose a ruling (ceiling effect), so the probe cannot separate "no effect" from "not measurable".
- Cost: per run, 10 to 26 minutes from the first message to the last (about 3 to 6 of them active) and about 0.26M tokens of input, output and cache writes in both arms, plus the cached reads above. Owner questions: UNKNOWN.
- Decision: adopted. The limit is the owner's choice: he kept 200k after the probe and raised it to 600k the same day. Nothing between about 280k and 600k was probed.
- Why: so nobody defends the limit on quality or cost grounds, or retests it the same way. A new test needs equal reading in both arms, and a harder task or another model.
