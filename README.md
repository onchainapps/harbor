# harbor

A workflow for building software with agents — greenfield or brownfield — that can be handed to **any** agent,
session, or cron entry and produce the same behaviour.

Not a framework. Not a plugin. One contract (`AGENTS.md`), one gate (`workflow/src/verify.ts`), one queue
(`tasks/*.md`), and the evidence for why it is shaped that way.

---

## The one idea

**Generation is cheap; verification is the constraint.** Every rule here follows from that. The workflow exists
to buy as much agent work as you can *cheaply and reliably verify* — and not one inch more.

Corollary: **the gate comes before the loop.** A scheduled agent with no verifier is a machine that manufactures
review work.

## Modes

| Mode | For | First move |
|---|---|---|
| `greenfield` | a new app | Day 0: skeleton + red test + frozen recipe (`AGENTS.md` §3) |
| `continue` | an existing repo | reclaim worktrees → name the canonical tree → freeze the gate (§4) |
| `rescue` | "this repo is a mess" | prune orphan worktrees first; 58 loose trees is a measured number from a real repo |

## Quickstart

```bash
export PATH="$HOME/.bun/bin:$PATH"

harbor help                                              # the CLI (bun link puts it on PATH)
harbor gate wild-west-client                             # run a gate
harbor gate wild-west-client --pr                        # evidence block for a PR body
harbor doctor --repo <path>                              # is this repo armed?
harbor slices                                            # what is queued
harbor new 07-thing "Thing that must happen"             # slice from the template
harbor lesson "what happened; what it cost; the rule"    # append to LESSONS.md

bun test && bunx tsc --noEmit                            # tests for the tooling
```

Without `bun link`, prefix everything with `bun workflow/src/cli.ts`.

**`harbor doctor` is the reason the CLI exists.** It is the executable half of `POINTERS.md`: it checks that the
gate is defined, that it has actually run recently and passed, that the repo-specific skills are present, and
that the **deny hook** exists. Exit 1 means *do not arm the loop*, and it says which dependency is missing.

A **recipe** is the gate: a JSON file, an ordered list of commands, an exit code, and a recorded verdict.
Anything a stranger can rerun is a gate. Anything else is a claim.

## Layout

```
AGENTS.md              the contract — every agent reads this first
POINTERS.md            external skills/tools: depend / adapt / reference / replace, and why
workflow/
  src/verify.ts        the gate — runnable today
  src/run.ts           slice runner: intake → worktree → agent → gate → PR      (next)
  src/intake.ts        queue reader that refuses bad work                       (next)
  src/ledger.ts        runs.jsonl: verdict, tokens, cost, review outcome        (next)
  recipes/             one gate definition per repo
  templates/slice.md   slice brief — one slice, one branch, one PR
  OPTIONS.md           the six factory families, mapped onto real tooling
  RECOMMENDATION.md    why Mold A, and the acceptance criteria for the pilot
  HANDOVER.md          how the workflow moves to another agent without a port
  CASE-wild-west.md    reconnaissance on the game repo
  WALKTHROUGH.md       "we're building a new app" — start to finish
research/              evidence base — 37 sources, cited by the design
fetch.ts               page → readable text, no Python
tasks/                 the queue (created per project)
```

## Conventions

1. **TypeScript + Bun.** Python only where a host system requires it (Hermes plugins are Python). Shell is
   tolerated for one-off plumbing, not for anything this repo keeps.
2. **`research/` is evidence.** Fetched sources in `raw/` are never edited; syntheses cite them.
3. **`workflow/` is executable.** Config and code, not prose about config and code.
4. **Every tool gets a test.** Silent parsing bugs are the failure mode; `bun test` is the guard.

## The five invariants

1. Gate before loop.
2. The loop never merges.
3. One slice, one worktree, one branch.
4. Small slices — over ~400 lines or ~5 files means split it.
5. A gate is evidence, not a claim.

## Why it looks like this

Every rule traces to a measured result in `research/2026-12-01-ai-software-factories/REPORT.md`:

- Agent PRs merge **67.9%** vs **87.1%** for humans; fully autonomous **55.1%** vs **86.2%** when a human touched
  the branch. Gates move that number; agent count does not.
- Experienced devs on their own repos were **19% slower** with AI in a randomized trial, while believing they
  were faster.
- **Half** of AI PRs that passed an automated grader would not have been merged by real maintainers.
- A fully automated factory ran four months with nobody reading code; the failure "required painstaking manual
  debugging to pinpoint."

## Status

- **`verify.ts`** — working and tested (pass / fail / `--pr` / `--json`, evidence written to `.harbor/evidence/`).
  Measured: `mirror-trader` gate = 567 tests, 0 fail, 28.5s.
- **`run.ts`, `intake.ts`, `ledger.ts`** — not built. Next three files, and only worth writing once a gate exists
  for the repo they will run against.
- Pilot: `mirror-trader` (green gate). Case notes: `workflow/CASE-wild-west.md`. Handover: `workflow/HANDOVER.md`.
- 2026-12-01: research complete, recommendation issued, gate implemented. Nothing scheduled yet.

## Naming

`harbor`: where ships leave from and come back to be inspected. The gate is the inspection.
