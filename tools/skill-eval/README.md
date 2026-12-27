# skill-eval
Does a skill add anything over the core text alone? Runs each case with and without the skill through `claude plugin eval` and turns the passes into one verdict. No dependencies; Node 24+ (`--permission`), Claude Code 2.1.269+. Runs are real model calls on the signed-in account.

```
node tools/skill-eval/skill-eval.mjs check <skill>
node tools/skill-eval/skill-eval.mjs run <skill> --out <new folder> --cap <usd> [--runs 5] [--model <id>] [--jobs 4] [--case <name>]
node tools/skill-eval/skill-eval.mjs calibrate <skill> --out <new folder> --cap <usd> [--runs 2] [--model <id>] [--jobs 4] [--case <name>]
node tools/skill-eval/skill-eval.mjs named <skill> --out <new folder> --cap <usd> [--runs 5] [--model <id>] [--jobs 4] [--case <name>]
node tools/skill-eval/skill-eval.mjs verdict <scored-result.json>...
```
- `check`: every scored grader of every case against the hand-written answers: each `good*` must pass, each `bad*` must fail. With a hidden test, the untouched fixture must show the symptom and fail it, each `bad*` fix must hide the symptom and still fail it, each `good*` fix must pass it. Free. `run` does it first and refuses on a problem.
- `run`: builds a temporary plugin (the skill and its cases), runs it, keeps `aggregate-result.json`, `scored-result.json`, `report.html`, `traces/` and `workspaces/` (the files each run left) in `--out`, removes the temporary folders, prints the verdict. Always `--no-publish`. `--cap` is required, at most 15 USD; runs already started finish, so spend can pass it by up to `--jobs` runs.
- `calibrate`: the no-skill arm alone, to learn whether the cases are too easy before paying for both arms.
- `named`: the skill arm alone, with the line "Use the <skill> skill." after each prompt. Only for a `rerun-named` verdict.
- `verdict`: adds up several result files of the same, unchanged cases, named runs included.
- Exit: `0` done, whatever the verdict; `1` a case fails its check; `3` refused or failed.

## Cases
`evals/skills/<skill>/<case>/`: `prompt.md` (vendor frontmatter, then the request), `fixture/` (copied into the empty workspace), `graders/*.md`, `answers/good*.json` and `bad*.json` (a list of `{ "text" }` and `{ "tool", "input" }` steps, for the graders), `answers/good*/` and `bad*/` (changed files, laid over the fixture), `hidden/check.mjs`. Answers and hidden test are never copied into a run. Synthetic content only.

The hidden test decides the pass when a case has one: `check.mjs <workspace> cause|symptom` exits 0 when the cause is fixed or the symptom is gone. It loads files a model wrote, so it runs under `node --permission` with read access only. The graders then become a secondary count. Without a hidden test, a run passes when every scored grader passes. A `tool_used: Skill` grader only counts how often the skill loaded. `check` supports `regex` and `tool_used` graders.

`CORE.md` goes into the system prompt of both arms, so the difference is what the skill adds to the core.

## Verdict
Needs 15 graded runs in each arm (3 cases x 5 runs). A run that ended on an API error is not counted.

| Result, first match | Verdict |
|---|---|
| fewer runs | `incomplete` |
| 2 or fewer passes in both arms | `floor`: no verdict, too hard or wrong grader |
| 13 or more passes without the skill | `too-easy`: replace the easy case once |
| skill loaded in under 10 runs | `rerun-named`: 15 more runs with `named`, then the next two rows |
| ... named runs gain 6 or more over the no-skill arm | `merge` into the core or a method file |
| ... named runs gain less | `retire-named`: retire |
| gain of 6 or more | `keep` |
| gain of 1 or less | `retire` |
| gain of 2 to 5 | `unresolved` |

A high baseline hides a gain: with 10 passes without the skill, `keep` is out of reach. Calibrate first.

## Limits
- Native Windows has no sandbox, so a run cannot get a shell: skills that need to run commands cannot be tested here.
- Only the skill under test is added to the built-in list, so it loads more often than in a real session.

Tests: `node --test tools/skill-eval/skill-eval.test.mjs` (the vendor command is a fake; no model call).
