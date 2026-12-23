<p align="center">
  <img src="assets/harbor-mark.svg" width="132" alt="harbor">
</p>

<h1 align="center">harbor</h1>

<p align="center"><strong>Gate before loop. The loop never merges.</strong></p>

---

**This file is written for an agent first.** It is the operating manual. Humans: the last section is yours.

Machine index: [llms.txt](llms.txt). Contract: [AGENTS.md](AGENTS.md). External deps: [POINTERS.md](POINTERS.md).

---

## 0. Agent protocol — read in this order

1. `AGENTS.md` — modes, six invariants, prohibitions.
2. `POINTERS.md` — external skills and tools: required, optional, or replaced.
3. `cat .harbor/mode` — `greenfield` | `continue` | `rescue`. Absent? Ask once, then write it.
4. `harbor slices` — the queue.
5. `harbor doctor --repo <path>` — **before you work.** Exit 1 = not armed; report the failing check, do not proceed.
6. `harbor gate <recipe>` — **before you change anything**, so you know what green looked like when you started.

## 1. Hard constraints

| Constraint | Enforced by |
|---|---|
| Never `git merge` / `git push` to `main` yourself, force-push, publish, or deploy | `AGENTS.md` + your repo's deny hook. Merging goes through `harbor merge`, which gates the merged result |
| Never edit `AGENTS.md`, `POINTERS.md`, a recipe, or a `protect` path | held-out guard — the gate fails |
| Never weaken a test to make a gate pass | `protect` (typically `tests/held-out/`) |
| Never report a slice done without a recorded verdict | evidence file + its `digest` |
| One slice, one worktree, one branch | invariant 3 |

When a gate fails, fix the code. Never the gate, the recipe, or the test.

## 2. Commands and exit codes

```bash
export PATH="$HOME/.bun/bin:$PATH"     # bun lives here; cron has no profile

harbor gate <recipe> [--pr] [--json]   # 0 pass · 1 fail · 2 usage
harbor status [--repo <path>] [--profile <name>] [--json]  # armed + queue + last gate
harbor recipe list | show <name>       # recipes, resolved through extends
harbor merge --repo <path> [--max N]   # drain night/* through the gate; stops at first failure
harbor watch --repo <path> [--once] [--goal]  # the loop: pick → run → merge → wait; --goal advances GOAL.md
harbor init --repo <path> [--name slug] # write a recipe for a repo you have never seen (bun · go · cargo · cardano-node · **aiken** · **cabal/Plutus**)
harbor doctor --repo <path> [--json]   # 0 armed · 1 not armed · 2 usage
harbor intake [--json] [--pick N]      # 0 something eligible · 1 nothing eligible
harbor slices [--repo <path>] [--json] # per-repo queue at <repo>/tasks/
harbor run --repo <path> --slice <file> [--recipe N] [--profile AGENT] [--agent-model M] [--agent-provider P] [--dry-run] [--review|--no-review]
                                       # 0 gated · 1 stopped
harbor ledger [report]                 # cost per accepted change
harbor salvage --repo <tree>            # dirty tree → wip/* branch + patch (never deleted)
harbor skills add <url> | sync [--check] | list | remove <name>
harbor goal set <file|-> | status | show | done "<evidence>" | clear
harbor version                         # version · HEAD · commits behind origin
harbor upgrade                         # fetch + fast-forward or rebase local commits + reinstall deps
harbor slices                          # 0
harbor new <slug> "<title>"            # 0 created · 1 exists
harbor lesson "<what happened; cost; rule>"
```

`--json` = full verdict object. `--pr` = ready-to-paste PR block. Every run writes
`.harbor/evidence/<ISO>-<recipe>-<digest>.json`, where `digest` is `sha256` over the record body — edit the file
and the digest in its name no longer matches.

### Salvage — a dirty tree is never deleted

```bash
harbor salvage --repo <tree> [--slug name]
# saved 6 file(s) → wip/20261211T204356Z-ced-split (a1b2c3d)
# patch: .harbor/salvage/20261211T204356Z-ced-split.patch
```

A dirty tree is committed to a throwaway `wip/<ts>-<slug>` branch **and** exported as a patch outside the repo, so a
`worktree prune`, a rebuild or an `rm -rf` cannot take it. Clean tree → exit 0, nothing created; an existing branch is
never touched (same-second collisions get `-2`). `run` calls this automatically before removing a worktree that still
has unsaved work, records `salvaged` in `runs.jsonl` and marks the run `dirty`; `pursue` stops on a `dirty` run rather
than building on top of it. `doctor` gains a `clean` line (warning on a dirty tree; `--strict` makes warnings block).

### Measured steps — capture and probes

Two things a step can say beyond "exit 0":

```json
{ "id": "bench", "cmd": "scripts/bench.sh", "capture": "spec5_toks_per_s=(?<toks>[0-9.]+)" }
{ "id": "tap",   "cmd": "scripts/tap_dump.sh",
  "probe": "out/tap.bin", "golden": "gate/goldens/tap-37-39.bin", "tol": "1e-2" }
```

`capture` puts the number in the evidence, namespaced (`bench.toks`), so two runs are diffable and a speed bar is a
number you can look up rather than a claim in a PR. The **threshold stays in the script** whose diff a human reviews —
not an expression language in a recipe.

`probe`/`golden` compare a produced file against a reference: exact bytes by default, relative numeric tolerance with
`tol`. A missing golden is a failure; accepting one is `HARBOR_UPDATE_GOLDEN=1`, an explicit act followed by a reviewable
diff.

### Logs are evidence — `expect` and `log`

An agent cannot watch a program run; it can only read what the program said. So a step that runs the program can
assert the program *said* it booted:

```json
{ "id": "smoke", "cmd": "bun run smoke > logs/smoke.log 2>&1",
  "log": "logs/smoke.log", "expect": ["event=boot", "event=ready slot=\\d+"] }
```

- `expect` — regexes that must appear in what the step printed (stdout/stderr **and** the `log` file). A pattern that
  never appeared fails the step and is named.
- `log` — the file the program wrote, relative to the repo. The evidence records bytes, lines, a digest and the last
  25 lines; a missing or empty log fails the step. On failure the end of the log is printed next to the verdict.

A test proves a path you knew about; a log is how the next agent sees the path nobody predicted. `harbor init` seeds a
`<name>-smoke` recipe from a `smoke`/`boot` script so a new project starts with a place to declare what a healthy run
must log.

### Golden-input tests

The rule that follows from both: **a slice that touches a parser, a codec, or a graph/op path ships a fixed-input
test** — one synthetic input and its expected output, checked into the repo, run as the first gate step. It is the
cheapest version of a probe: no boot, no GPU, no seven-minute cycle, and it fails at the line that broke instead of at
the measurement downstream. Where the input is large or binary, `probe` + `golden` is the same idea with a file.

### Cardano projects are first-class

`harbor init` detects the project shape before it looks for a `package.json`, because a directory full of validators is
invisible to a generic detector:

| detected | steps written |
|---|---|
| `aiken.toml` or `*.ak` | `aiken fmt --check`, `aiken check`, `aiken build` — and when `plutus.json` exists, `build` becomes a **probe against `gate/goldens/plutus.json`** (the blueprint is exactly a golden file; `init` seeds it from the current build) |
| `cabal.project` / `*.cabal` (Plutus) | `cabal build all`, `cabal test all` (1800 s timeouts) |
| `Cargo.toml` + `crates/`, `node/src` | labelled `cardano-node`; `cargo check` / `cargo test` |

`doctor` also checks the Hermes side now: the CLI answers (`✓ hermes cli …`) and this profile has a skills directory.
Those are warnings, not failures — the gate works without an agent; `run`/`watch` do not. `doctor` also names salvage
patches no run references (`! [salvage] 1 patch(es) no run references — oldest … (12d)`), so a rescue from last month
cannot rot silently; `--strict` makes it block.

### Guards: a run cannot pass without work

Before the gate is allowed to speak, three checks run (issues #26, #27, #28):

| check | outcome |
|---|---|
| the agent never ran (`provider-unavailable`, 429, gateway drain) | `blocked-infra` — gate skipped, slice stays `ready` |
| the branch changed none of the slice's `## Files` | `no-op` — a `MEMORY.md`-only diff is never a pass |
| `## Acceptance` names a backticked artifact that is not on the branch | `acceptance-missing` |

A reviewer that cannot be reached is infrastructure, not a verdict: one retry after 3 s, then `blocked-infra` (or
`review-pending` for an answer with no `VERDICT:`), and the slice is not flipped to `blocked`. Resume the review phase
against the kept branch without re-running the agent:

```bash
harbor run --repo . --resume night/07-x --base main
```

A gate with no compiler or test step is also called out when the slice touches code — `run` warns instead of letting a
docs verdict pass for a code change.

### Provenance — a promotion must prove it carries the incumbent

`MANIFEST` names a source commit; it does not name a feature set. A daily rebuilt from the named commit can pass every
gate and drop engine work the served binary had. A promotion slice declares what its base must contain:

```markdown
## Provenance

- commit `30872f44`
- feature `file:crates/engine/ced.rs`
- feature `grep:ced_prefill_split`
- incumbent `ds41-kvrep270-20261213`
- prefill 2500
```

`run` checks it before the gate (`git merge-base --is-ancestor`, marker files, grep markers) and stops
`provenance-missing` — the gate never speaks about a tree that lacks the incumbent's features. Verified:

```
! gate skipped: marker file missing: src/ced.rs
→ gate: fail (provenance-missing)
```

Before `CURRENT` moves, compare the two freezes:

```bash
harbor promote --incumbent <freeze> --candidate <freeze>          # features + cold prefill
harbor promote --check-slice tasks/04-daily.md --repo .           # the same check run performs
```

```
promote refused:
  ✗ candidate lacks incumbent feature: ced_prefill_split
  ✗ cold prefill regressed: 1500 < 3433 tok/s
```

A freeze carries `PROVENANCE.json` (source HEAD, commits, features, binary sha256, cold prefill); `promote` reads it
rather than a prose MANIFEST, so the thing that is checked is the thing that was measured.

### Dashboard

```bash
bun run dashboard:build     # cd dashboard && bun install && vite build
bun run dashboard           # http://localhost:8788 — API + built UI
# or dev: (cd dashboard && bun server.ts) + (cd dashboard && bun run dev)  → 5173, API proxied
```

Read-only, and **per project**: the sidebar selector switches repo (`?p=<path>`), and every panel below is scoped to it.
Projects are *discovered*, not configured — `GET /api/projects` reports where each came from:

| source | meaning |
|---|---|
| `recipe` | `workflow/recipes/*.json` has a `repo` that resolves to it — the repo is gatEd |
| `ledger` | `runs.jsonl` has runs for it — history, even if the recipe is gone |
| `self` | this harbor checkout |

For the selected project: gate verdict + per-step timings (from `.harbor/evidence/*.json` where `verdict.repo` matches),
runs (`runs.jsonl` filtered by `repo`), queue (`<repo>/tasks/*.md`), goal (`<repo>/GOAL.md`), memory
(`<repo>/MEMORY.md`), and reviews attributed by "does this head branch exist in that repo". A repo that is no longer on
disk still shows its history, with a banner saying so.

When the repo has a `MEMORY.md`, the verdict also carries `openQuestions`: the newest three entries from
`## Open questions`, printed under PASS/FAIL (and into the `--pr` block and the `run` log). They are context for the
next slice and never affect pass/fail. A gate that is green on an unusable build is exactly the case this is for:
the frontier belongs on the one screen a session always reads.

## 3. Recipe schema — the gate is a JSON file

```json
{
  "name": "my-repo",
  "repo": "/abs/path",
  "base": "main",
  "protect": ["tests/held-out/", "obligations/"],
  "notes": "why these steps, with measured timings",
  "steps": [
    { "id": "typecheck", "cmd": "bunx tsc --noEmit", "timeoutSec": 300 },
    { "id": "test",      "cmd": "bun test",          "timeoutSec": 600 }
  ]
}
```

| Field | Semantics |
|---|---|
| `base` | ref the guard diffs against (default `main`) |
| `protect` | path prefixes. **If any changed or untracked file matches, the gate fails before any command runs** |
| `ports` | sugar for `port:` leases (dev server, zone socket) |
| `leases` | resources the gate must own exclusively: `port:5173`, `gpu:0-3`, `container:name`. `port:` is verified against the machine; the rest coordinate harbor runs only. Conflict → `blocked`, naming the holder |
| `sandbox` | `"bwrap"` — run each gate **step** with a read-only root and the worktree writable |
| `agentSandbox` | `"bwrap"` — same for the **agent**: read-only root, `~/.hermes` + caches bound, worktree writable, network. Everything else in `$HOME` stays read-only |
| `review` | **default on for any diff touching code** — a read-only reviewer that did not write it. `false` opts out; a docs-only diff is skipped unless `true` or `run --review` |
| `reviewProfile` | profile that runs the reviewer (default: the run's profile). A separate profile is a cleaner second opinion |
| `researchNotes` | summariser agents over the slice's `## Research` sources, in parallel (0 = off) |
| `testsFirst` | two-author slice: an author writes the tests (peer-reviewed, proven red), a second agent implements until they pass |
| `testCmd` | command that runs the tests — used for the red check. Required with `testsFirst` |
| `testPaths` | where a test author may write (default `tests/`). `protect` must cover these |
| `steps[].required` | default `true`; `false` = advisory |
| `steps[].timeoutSec` | default 900; on expiry the step is killed and reported `timeout` |
| `steps[].capture` | regex over the step's output; named groups become numbers in the evidence (`bench.toks: 61.2`). Harbor records the measurement, not a threshold |
| `steps[].probe` / `golden` / `tol` | compare the file the step produced against a golden: exact bytes without `tol`, numeric relative tolerance with it. `HARBOR_UPDATE_GOLDEN=1` accepts a new golden |
| `steps[].expect` | regexes that must appear in the step's output or its `log` file. Unmatched → the step fails, the pattern is named |
| `steps[].log` | the log file the program wrote; recorded in the evidence (bytes, lines, digest, last 25 lines) and searched by `expect`. Missing or empty → the step fails |

**Step status vocabulary:** `passed` · `failed` · `timeout` · `tool-error` · `blocked`.
`tool-error` (exit 127, command not found) is a missing dependency, **not** a failing test. `blocked` means the
environment cannot give the gate what it needs — another cycle holds the port. One is your code, one is your
machine, one is your neighbour.

**Security is part of the review.** The reviewer's rubric judges, as criterion 4, what the caller controls at each
changed entry point and whether the code checks it — injection, traversal, deserialisation, authN/authZ, resource
bounds, time/ordering, secrets. A check that exists only in a comment does not count. The method behind it is the
`security/code-audit` skill; the evidence base is `research/code-audit-2026-12-07/` (method) and
`research/code-audit-2026-12-16/` (how agent-audit pipelines actually run). Copy
`skills/security/code-audit/recipe.example.json` into a target repo — do not add it to `workflow/recipes/`.

**One repo may have several gates.** Shortest name = fastest = what the loop runs (`my-repo`); longer names are
pre-merge or nightly (`my-repo-bundle`). `doctor` resolves by name length.

## 3b. Skill libraries — vendored, pinned, verified

A recipe's `skills: [...]` resolves from `<repo>/.hermes/skills/<name>`, the profile, or the hub. A **library** is
where the repo-local ones come from: a git source of skills, declared once, synced into `.hermes/skills/`, and pinned
in a lockfile. `run` already symlinks `<repo>/.hermes` into every worktree, so a synced skill reaches the agent.

```bash
harbor skills add https://github.com/HarmonicLabs/hlabs-skills --name hlabs   # → .harbor/skills.json
harbor skills sync            # clone/fetch, copy skills, write .harbor/skills.lock.json
harbor skills sync --check    # exit 1 on drift: edited copy, moved source, missing skill
harbor skills list            # declared libraries, pinned commits, per-skill digests
harbor skills remove hlabs
```

| file | is |
|---|---|
| `.harbor/skills.json` | what you declared: `{name, url, ref, subdir}` per library |
| `.harbor/skills.lock.json` | what you got: source commit + sha256 digest per skill |
| `.harbor/skill-cache/<name>` | the checkout, refreshed on sync |
| `.hermes/skills/<skill>` | the vendored copy the agent reads (untracked, `.harbor/`-adjacent) |

`sync --check` is deliberately gateable — put it first in a recipe and a hand-edited vendored skill, or a source that
moved under you, stops the gate instead of silently changing what the agent was told:

```json
{ "id": "skills", "cmd": "harbor skills sync --check", "timeoutSec": 60 }
```

Sources default to `ref: main`, `subdir: skills`, and a skill is a directory under `subdir` containing `SKILL.md`.
Private sources work through your normal git credentials. `sync --install <profile>` also copies the skills into that
Hermes profile (category from the skill's front-matter, else `library`).

## 3c. Standing goals — the intent that outlives one slice

`run` is one turn. Some work is not: a measured goal with context, steps, standing orders and a `DONE WHEN` — the kind
that gets pasted into a chat and exceeds what a composer will accept. **The agent persists it, not the human**: when a
goal arrives in conversation, the agent runs `harbor goal set -` (stdin), `harbor goal set <path>`, or
`harbor run --goal <path>` — the same run it was about to do.

```bash
harbor goal set ~/goal.txt        # or: harbor goal set -   (stdin, no length limit)
harbor goal set --slice tasks/07.md   # extract a `GOAL:` line or `## Goal` section
harbor run --repo . --slice tasks/07.md --goal ~/goal.txt   # set it and run in one step
harbor goal status                # title, DONE WHEN, runs, evidence, hand-edit drift
harbor goal done "2.3 accepted/step, HE 158/160"   # closes it; writes one MEMORY.md line
```

| file | is |
|---|---|
| `GOAL.md` | the goal, committed and diffable. Rewriting it is a decision, not a habit |
| `.harbor/goal.state.json` | status (`active`/`achieved`/`abandoned`), run count, digest, evidence |

Every `run` whose repo has a goal puts a bounded copy in the prompt — the goal, its `DONE WHEN`, and the standing
orders: *do not stop at "it compiles"; when a decision is needed choose what advances DONE WHEN and record why; stop
when DONE WHEN is met or name the measurement that kills the line.* A slice that carries a `GOAL:`/`## Goal` block and
finds no goal in the repo sets one before the agent starts.

Replacing an **active** goal needs `--force`; the error names the goal and its run count. `goal done` refuses to
invent evidence, and appends the measurement to `MEMORY.md` — the same append-only why-log the rest of harbor reads.

### `harbor goal launch` — hand the goal to Hermes's own loop

harbor is a Hermes workflow, so it does not re-implement the goal loop. Launching the goal creates a kanban card with
`--goal`, which runs a worker that judges the card's title+body after every turn and continues in the same session
until satisfied or the turn budget is spent:

```bash
harbor goal launch --profile don-harbor --max-turns 20 [--dispatch]
# → board harbor-goals · task t_ab12cd34 · profile don-harbor
```

`--dispatch` runs the kanban dispatcher once immediately; otherwise the daemon (or `hermes kanban dispatch`) picks it
up. The task id and board are recorded in `.harbor/goal.state.json`, so `harbor goal status` shows the live card. Use
`pursue` instead when "done" is a command you can run locally.

### `harbor pursue` — the engine

A goal is only pursuable if "done" is a command. Write it as checks:

```
GOAL: DFly2 pays for itself
CHECK: scripts/gate/bench_spec.sh --min 2.0       # exits 0 when acceptance is enough
CHECK: bun run evals/he.sh                        # exits 0 when quality holds
WAIT UNTIL: 2026-12-06T02:00:00Z                  # optional: park instead of burning a run
DONE WHEN: the checks pass.
```

```bash
harbor pursue --repo . --max-runs 6 --profile don-harbor
```

Each iteration: run the checks (all pass → goal met, closed with the check output as evidence) → pick the best eligible
slice → `run` it → repeat. An empty queue stops with the failing check recorded as an open question; a red gate stops
without spending budget; the run budget is the backstop. Exit `0` met · `1` stopped · `2` no goal / no checks.
`workflow/GOAL-ENGINE.md` explains why the judge is a command and not a model.

## 4. File contracts — who may write what

| Path | Written by | Notes |
|---|---|---|
| `AGENTS.md`, `POINTERS.md` | human only | approval-gated in most harnesses |
| `workflow/recipes/*.json` | human only | a recipe defines what "done" means |
| `workflow/src/**` | human, or a slice that says so | the tooling |
| `tasks/*.md` | agent may create | one slice per file, from `workflow/templates/slice.md` |
| `.harbor/` | tooling | mode, evidence, scratch — never hand-edit evidence |
| `runs.jsonl` | tooling | ledger: verdict, tokens, cost, review outcome |

## 5. Layout

```
AGENTS.md              contract — modes, invariants, prohibitions
POINTERS.md            external deps: depend / adapt / reference / replace
llms.txt               machine index
workflow/
  src/verify.ts        the gate, including the held-out guard
  src/doctor.ts        arming checks — executable half of POINTERS.md
  src/cli.ts           `harbor` entry point
  src/guard.test.ts    guard integration tests (real git repos)
  recipes/             one gate definition per repo
  templates/slice.md   slice brief — one slice, one branch, one PR
  LESSONS.md           measured mistakes and the rules they produced
  SELUNE-VS-HARBOR.md  which mechanisms port to TypeScript, which do not
  OPTIONS.md           six factory families, mapped to real tooling
  RECOMMENDATION.md    the chosen shape and its acceptance criteria
  WALKTHROUGH.md       a new app, Day 0 to week one
  HANDOVER.md          how the workflow moves to another agent
  CASE-wild-west.md    reconnaissance on the game repo
research/              evidence base — 37 sources the rules cite
fetch.ts               page → readable text, no dependencies
tasks/                 the queue
```

## 6. Definition of done for a slice

All four, never fewer:

1. Branch `night/<NN-slug>` with commits as the work progressed — not one dump at the end.
2. A gate verdict with `status: passed` and a recorded digest.
3. A PR describing the verdict, diff size, tokens spent, and approaches rejected.
4. **No merge by the agent.** `harbor merge` is the only path to trunk: it gates the merged result, and with
   `--policy reviewed` it also requires a reviewer's `VERDICT: merge`. Whether that runs unattended is the operator's
   call, not the agent's.

A slice that produced no PR is not a failure if it produced a question, a pushed branch, and a `needs-decision`
label. A guess that costs a morning is worse than a question that costs a word.

---

## 7. For humans

**The one idea:** generation is cheap, verification is the constraint. Everything here buys as much agent work as
can be cheaply and reliably verified — and no more.

Every rule traces to a measured result in `research/2026-12-01-ai-software-factories/REPORT.md`:

- Agent PRs merge **67.9%** vs **87.1%** for humans; fully autonomous **55.1%** vs **86.2%** when a human touched
  the branch. Gates move that number; agent count does not.
- Experienced devs on their own repos were **19% slower** with AI in a randomized trial, while believing they
  were faster.
- **Half** of AI PRs that passed an automated grader would not have been merged by real maintainers.
- A fully automated factory ran four months with nobody reading code; the failure "required painstaking manual
  debugging to pinpoint."

Gates measured on real repos (2026-12-01):

| Repo | Recipe | Time | Result |
|---|---|---|---|
| `mirror-trader` | `bun test` (567 tests) | 21–28s | passed |
| `wild_west/client` | `tsc --noEmit` (warm) | 4.3s | passed |
| `wild_west/client` | `+ vite build` (pre-merge) | ~525s | passed — too slow for a loop |

**Status:** gate, guard, doctor, CLI, evidence, 14 tests working. `run.ts` / `intake.ts` / `ledger.ts` are not
built — worth writing only once a repo has a gate that bites.

**Naming:** `harbor` — where ships leave from and come back to be inspected. The gate is the inspection.
