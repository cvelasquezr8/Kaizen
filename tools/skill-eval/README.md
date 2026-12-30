# skill-eval
Does a skill add anything over the core text alone? Runs each case with and without the skill through `claude plugin eval` and turns the passes into one verdict. No dependencies; Node 25+ (`--permission` blocks the network only from 25), Claude Code 2.1.269+. Runs are real model calls on the signed-in account.

```
node tools/skill-eval/skill-eval.mjs check <skill>
node tools/skill-eval/skill-eval.mjs run <skill> --out <new folder> --cap <usd> [--runs 5] [--model <id>] [--jobs 4] [--case <name>]
node tools/skill-eval/skill-eval.mjs calibrate <skill> --out <new folder> --cap <usd> [--runs 2] [--model <id>] [--jobs 4] [--case <name>]
node tools/skill-eval/skill-eval.mjs named <skill> --out <new folder> --cap <usd> [--runs 5] [--model <id>] [--jobs 4] [--case <name>]
node tools/skill-eval/skill-eval.mjs verdict <scored-result.json>...
node tools/skill-eval/skill-eval.mjs decide <skill> --answer no --quote "<owner words>"
node tools/skill-eval/skill-eval.mjs decide <skill> --answer run --result <scored-result.json>
node tools/skill-eval/skill-eval.mjs cost <skill> [--result <scored-result.json>...]
```
- `check`: every scored grader of every case against the hand-written answers: each `good*` must pass, each `bad*` must fail. With a hidden test, the untouched fixture must show the symptom and fail it, each `bad*` fix must hide the symptom and still fail it, each `good*` fix must pass it. Free. `run` does it first and refuses on a problem.
- `run`: builds a temporary plugin (the skill and its cases), runs it, keeps `aggregate-result.json`, `scored-result.json`, `report.html`, `traces/` and `workspaces/` (the files each run left) in `--out`, removes the temporary folders, prints the verdict. Always `--no-publish`. `--cap` is required, at most 15 USD; runs already started finish, so spend can pass it by up to `--jobs` runs. The cap is per call: subtract what earlier calls spent.
- `calibrate`: the no-skill arm alone, to learn whether the cases are too easy before paying for both arms.
- `named`: the skill arm alone, with the line "Use the <skill> skill." after each prompt. Only for a `rerun-named` verdict.
- `verdict`: adds up several result files of the same, unchanged cases, named runs included. Give each `scored-result.json` once: it refuses a result given twice, and a case with a hidden test whose runs hold no hidden score. It warns when the cases do not have the same number of runs.
- `run`, `calibrate` and `named` also write `kaizen: { skill, sha256 }` into `scored-result.json`: the skill and the hash of its `SKILL.md` text, with CRLF read as LF. It is the text of the copy that ran; `calibrate` runs no skill text, so it is that of the checkout as the run starts.
- `decide`: records the answer to "do we evaluate this text" (below). `cost`: estimates one comparison (below). Both free. Only `decide` takes `--answer` and `--quote`, and only `decide` and `cost` take `--result`.
- Exit: `0` done, whatever the verdict; `1` a case fails its check; `3` refused or failed.

## Decisions and cost
After a commit that changed `skills/<name>/SKILL.md` of a skill with cases, the close hook (rule `skill-eval`) asks for a decision about that exact text, naming the tool of the checkout that holds the commit when it has one; with a skill name or a path that a shell would read, it prints no command and says which name to fix. `decide` adds one line to `<user home>/.claude/kaizen/state/skill-eval.jsonl`, outside every repository: `{ schema, at, skill, sha256, answer: "no", quote }`, or `{ schema, at, skill, sha256, answer: "run", verdict, costUsd, usdPerRun, runs }` from the result. The hash is that of the text in the checkout of the tool that runs. Refused with exit 3 and nothing written: a name that is not exactly that of a skill folder, or has no cases, another answer, `no` with no words, `run` with no result, `--quote` with `--result`, and a result with no `kaizen` key, of another skill, of another text or with no graded run.

`cost <skill>`: the cost of one run times the 30 runs of a comparison, from the given results, or else the last `run` line of the skill: `cost <skill>: about <x.xx> USD (30 runs, <y.yyy> USD a run, from <date>)`, else `cost <skill>: unknown`, also when no run was paid for. A state file that is not there holds nothing; a line that cannot be read is an error that names it. So is a line of a skill and text that holds neither `no` with its words nor `run` with its verdict, until a later decision of that text.

## Cases
`evals/skills/<skill>/<case>/`: `prompt.md` (vendor frontmatter, then the request), `fixture/` (copied into the empty workspace), `graders/*.md`, `answers/good*.json` and `bad*.json` (a list of `{ "text" }` and `{ "tool", "input" }` steps, for the graders), `answers/good*/` and `bad*/` (changed files, laid over the fixture), `hidden/check.mjs`. Answers and hidden test are never copied into a run. Synthetic content only.

The hidden test decides the pass when a case has one: `check.mjs <workspace> cause|symptom` answers whether the cause is fixed or the symptom is gone: as its last act it prints `hidden:yes` and exits 0, or prints `hidden:no` and exits 1. It counts a throw from the code it calls as a no, and so a workspace file that does not load (syntax error, missing module, missing export, a throw at import): it then writes a `hidden:load-failed` line and node's error to stderr before the `hidden:no`. It loads files a model wrote, so it runs under `node --permission` with read access only, on a temporary local copy of the workspace that is an ES module package. The graders then become a secondary count. Without a hidden test, a run passes when every scored grader passes. A `tool_used: Skill` grader only counts how often the skill loaded. `check` supports `regex` and `tool_used` graders. The `cause-before-edit` count of the cases only says that the location of the cause was mentioned before the first edit, not that it was diagnosed.

`CORE.md` goes into the system prompt of both arms, so the difference is what the skill adds to the core.

## Verdict
Needs 15 graded runs in each arm (3 cases x 5 runs). A run lost to an error can be topped up with more runs: when an arm has more than 15 graded runs, the first 5 graded runs of each case by start time count, whatever the order of the files (a run's `startedAt`, else its result's), and the output says how many were left out; an arm with a case under 5 stays incomplete. If a graded run of an arm to be cut has no readable start time, that arm is counted in the order the files are given and the output says `warning: start times are missing, so the files were counted in the order given`.

Ungraded, so not counted, with the reason printed: a run that ended on an API error or never reached the model, and a run of a case with a hidden test that left no transcript or no files, or whose hidden test gave no answer (it could not start, a process ended early, a crash of the check's own code, a timeout). The reason of the last is node's first error line, kept in `scored-result.json`. A workspace file that does not load is not one of these: it is a failed repair, so the run is graded, does not pass and does not count as symptom gone; its first error line is kept there as `loadError` and printed as `failed, did not load:`. `check` reports such a file as a problem, in the fixture or in any answer. A batch the vendor stopped prints why.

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
