---
name: harbor
description: 'Verify work with the harbor gate before and after changing a repo. Use when a repo has .harbor/ or tasks/*.md, when asked to "run the gate", "check it builds", "verify", "status", or before opening a PR. The CLI is the source of truth; this skill is the trigger and the rules.'
license: MIT
metadata:
  tags: "Verification, Gates, PR Workflow, Agent Discipline"
  category: "devops"
---

# harbor

harbor is a verification gate. It answers one question — **does this change still build and pass** — with a
verdict a stranger could reproduce, and it records the evidence.

**The CLI is the source of truth.** This skill tells you when to call it and what not to do. If the two ever
disagree, believe `harbor help` (or `harbor version`), not this file.

## Start here, always

```bash
harbor status --repo <path> --profile <name>
```

One command: is the repo armed, is work queued, did the gate last pass and when, is the skill installed, what does
a merged change cost. Exit 0 = ready. If it is not ready it names the failing check **and its fix**. Cheaper than
discovering the problem mid-task.

## When harbor is relevant

- The repo has `.harbor/`, `tasks/*.md`, or a `harbor` binary is on PATH.
- Someone says: run the gate, verify, check it builds, is it green, what's the status.
- Before you open a PR and before you claim anything is done.
- Before your first edit, so you know what green looked like when you started.

Do not use it on a repo with no recipe — that needs `harbor init` first, which is a human decision (see below).

## The gate

```bash
harbor gate <recipe>            # run it. 0 = pass, 1 = fail, 2 = usage
harbor gate <recipe> --pr       # the same verdict, formatted for a PR body
harbor intake --repo <path>     # what is queued, and why the rest is not
```

Read the exit code, not the prose. `--pr` output is what belongs in a PR description.

`--profile` is identity (skills, hooks, memory). `--agent-model` / `--agent-provider` overlay Hermes `-m` /
`--provider` for this invocation only — do not clone a profile to change the endpoint.

Under the verdict, the three newest `## Open questions` from the repo's `MEMORY.md` are printed. They are the
frontier, not a pass criterion — read them before picking the next slice. A green gate on a build nobody can use is
the failure mode this exists to shorten.

## The four rules

1. **Run the gate before your first edit** and paste the verdict. That is the baseline; without it you cannot
   tell your breakage from someone else's.
2. **Run it again after.** If it fails, fix the code. Never the test, never the recipe, never the gate.
3. **A verdict you did not run is a claim.** "Tests pass" without a digest and a command is not a result.
4. **What you may not touch:** `workflow/recipes/*.json`, `AGENTS.md`, `POINTERS.md`, and anything a recipe
   lists under `protect`. A recipe defines what "done" means — an agent must not define its own acceptance.

## Status words mean different things

| status | means | your move |
|---|---|---|
| `passed` | green | proceed |
| `failed` | the code is wrong | fix the code |
| `timeout` | the step was killed | the environment is slow or hung — say so, do not retry blindly |
| `tool-error` | exit 127 / command not found | a dependency is missing — **not** a failing test |

## Ownership (Bakon, 2026-12-03)

The agent owns the PR lifecycle on `onchainapps/harbor` end to end: open, review, merge or close. Do not file a PR
and then ask Bakon to merge it, and do not leave one open pending "his call" — decide, with the reason in the
thread. Closing a PR because main already implements the idea (e.g. #3, superseded by v0.20.0
`workflow/src/leases.ts`) is the normal outcome, not an escalation.

## Skill libraries

`harbor skills add <git-url>` declares a git source of skills (e.g. `HarmonicLabs/hlabs-skills`); `harbor skills sync`
vendors them into `<repo>/.hermes/skills/` — which `run` links into every worktree — and pins the source commit plus a
per-skill digest in `.harbor/skills.lock.json`. `sync --check` exits 1 on drift: an edited vendored copy, a moved
source, a missing skill. Put that step in a recipe and the gate fails when what the agent was told changes silently.
Never edit a vendored copy — fix the source and re-sync.

## Standing goals

`GOAL.md` in the repo is a standing goal: measured context, steps, standing orders, a `DONE WHEN`.

**You set it, not the human.** When the user states a standing goal — typed, pasted, or attached — persist it yourself
before doing the work: `harbor goal set -` (pipe the text in), `harbor goal set <path>`, or the same command you were
going to run anyway, `harbor run --goal <path>`. Never tell the user to run the CLI, and never leave a long goal only
in the chat where compaction will eat it.

Every `run` puts a bounded copy in the prompt with the standing orders. Close it with `harbor goal done "<measurement>"`
— that appends the measurement to `MEMORY.md`. Do not rewrite an active goal: close it or pass `--force`.

`harbor pursue` runs the goal: `CHECK:` commands in `GOAL.md` decide "done" (there is no judge model), one eligible
slice per budget unit, `WAIT UNTIL:` parks the loop. If the goal has no checks, pursue refuses — write the DONE WHEN
as commands first, then pursue.

## Review comes first

Every run whose diff touches **code** is reviewed by a second agent that did not write it — read-only, diff as text,
`VERDICT: merge` or `VERDICT: reject`, no checkout and no edits. It is on by default; `review: false` in the recipe or
`--no-review` is the only way off, and a docs-only diff is skipped unless `review: true` or `--review`. A rejection
fails the run and opens nothing. `merge --policy reviewed` (the default) also refuses to merge a branch with no review
record, so the review cannot be skipped by accident.

## Sub-agents

Harbor already runs separate agent processes for the phases that benefit from a clean context: the reviewer, and the
`## Research` summarisers. Inside a single run, tell the agent to delegate too (`delegate_task`): read-to-answer-one-
question, research, test authoring, and a self-review of its own diff. A sub-agent returns a summarised answer with
`file:line` evidence; the main context stays on the slice. Rules: one narrow question per call, evidence not prose,
no commits or pushes from a sub-agent, and two failures means do it yourself.

## Measured steps

A step can go beyond exit codes: `capture` pulls numbers into the evidence (`bench.toks`), and `probe`/`golden`/`tol`
compares a produced file against a reference (exact bytes, or relative numeric tolerance; `HARBOR_UPDATE_GOLDEN=1`
accepts a new golden). The threshold stays in the script whose diff a human reviews — never an expression in a recipe.

## Logs are evidence too

An agent cannot watch a program run; it can only read what the program said. A step can therefore assert the log:

- `expect: ["event=boot", "event=ready slot=\\d+"]` — regexes that must appear in the step's stdout/stderr.
- `log: "logs/smoke.log"` — the file the program wrote. Recorded in the evidence (bytes, lines, digest, last 25
  lines) and searched by `expect`. Declared alone it still asserts "the run left a non-empty log".

A missing or empty log, or an `expect` pattern that never appeared, **fails the step** like any other test. When it
fails, the end of the log is printed next to the verdict — that is the answer to "and then what happened?".

So: when you add or change something a program does at runtime, emit a line per state transition (`event=… id=…
ok=…`, one per line, no secrets) and make sure the recipe's smoke step names that event in `expect`. `harbor init`
seeds a `<name>-smoke` recipe from a `smoke`/`boot` script — that is where the program's own gate lives.

## Guards before the gate

A run cannot pass without work. Before the gate: the agent must have actually run (`blocked-infra` otherwise), the
branch must touch a file the slice's `## Files` names (`no-op` otherwise — a `MEMORY.md`-only diff is never a pass), and
any backticked artifact in `## Acceptance` must exist on the branch. A reviewer that cannot be reached is
`blocked-infra` / `review-pending`, never a rejection; resume with `harbor run --resume <branch>`.

## Provenance

A promotion/daily slice declares `## Provenance`: `commit <sha>`, `feature file:<path>` / `feature grep:<pattern>`,
`incumbent <freeze>`, `prefill <tok/s>`. `run` checks it before the gate and stops `provenance-missing`; `harbor promote
--incumbent <freeze> --candidate <freeze>` refuses a candidate that dropped a feature or regressed cold prefill. The
freeze carries `PROVENANCE.json` — checked, not prose.

## Project memory

`MEMORY.md` in the repo is the why: decisions with reasons, dead ends ("tried, failed, do not retry"), environment
gotchas, open questions. A summary is injected into your prompt.

- Read it before you plan — it is cheaper than rediscovering a dead end.
- **Append** one line when you learn something durable: `harbor memory add "<what and why>" --section dead-ends`.
- **Never rewrite or delete a line.** `run` fails with `memory-rewritten` if a line disappears, even when the gate is
  green. A memory that can be edited to fit today's story is worse than no memory.

## Slices

Work comes from `<repo>/tasks/*.md`. `harbor slices --repo <path> --json` lists them; `harbor intake --repo <path>`
says which are eligible and why the rest are not. A slice that is not eligible is not yours to start. An untouched
template card is never eligible — fill `## Acceptance` and `## Files` before expecting to work on it.

## If the slice names sources

A slice may carry a `## Research` section listing URLs. The runner has already fetched them into `research/` and set
`HARBOR_RESEARCH_DIR` — read those files before writing code.

- If `research/NOTES.md` exists, start there: those are per-source summaries with **one verbatim quote each** and an
  `UNVERIFIED:` line saying what that source does not establish.
- Cite what you used; `research/SOURCES.md` says which sources came back and which failed.
- **Never fill a failed source from memory.** Stop and name the URL you need — that is a `needs-decision`.
- You have no browser. That is deliberate: an unfetchable claim is unverifiable, and the gate cannot tell confident
  nonsense from correct API usage.

## If a reviewer rejects your work

`harbor review` (or `review: true` in the recipe) is a second agent reading your diff with a rubric. A rejection is
**not** a failed test and not something to argue with in the diff — read the reasons, fix the code, or stop and put
the disagreement in the PR body. You may not edit the rubric, skip the review, or "verify" by assertion.

## Gate vs guardrail — two different questions

`harbor doctor` reports them separately:

| line | means |
|---|---|
| `gate` | a verifier exists for this repo and last passed |
| `guardrail` | a deny hook is wired for this profile, so an unattended agent has a leash |

A repo can be **fine to work in and unfit to leave alone**. `SUPERVISED ONLY` means exactly that — proceed, and do
not start `watch`. You can never fix a missing guardrail yourself; that is a profile-level human decision.


## Commands you should NOT run

`harbor watch` and `harbor merge` are the operator's policy on a **target** repo — they merge code, and when they run
unattended is someone's decision. On `onchainapps/harbor` itself the agent owns the lifecycle end to end (see
Ownership above). Never `git merge` or `git push` to a trunk yourself, in either case: `harbor merge` is the only
path, and it gates what it merges.

## If the gate is slower than ~60s

Say so and stop. Splitting a recipe (fast steps stay, bundle/e2e move to a `-full` recipe) is a human decision,
because it changes what "done" means. Do not split it yourself.

## If the repo has no recipe

```bash
harbor init --repo <path>          # detects stack + scripts, writes the recipe
```

That is also a human decision: run it only when asked, then report what it detected.

## Staying current

`harbor version` says how far behind origin you are; `harbor upgrade` fast-forwards, or rebases local commits onto
`origin/main` when the tracked worktree is clean, and refuses (printing the command) when a tree is dirty or a
conflict must be resolved by hand.
After a MINOR or MAJOR bump, `harbor skill install --profile <name>` refreshes this file. `CHANGELOG.md` classifies
every release by what you have to do about it.

## Going deeper

- `AGENTS.md` in the harbor repo — the contract: modes, invariants, prohibitions.
- `workflow/USAGE.md` — every command, recipe schema, adoption paths.
- `workflow/LESSONS.md` — nine failures that shaped the rules above. Worth reading once.
