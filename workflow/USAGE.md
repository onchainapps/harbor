# harbor — what exists, how it works, how to put it on another project

Reference sheet. Everything here is verified against the repo as of commit `2cbebfe` (2026-12-01).

---

## 1. What has been built

### Code — 987 lines of TypeScript, zero runtime dependencies

| File | Lines | Does | Status |
|---|---|---|---|
| `workflow/src/verify.ts` | 344 | **The gate.** Runs a recipe, enforces the held-out guard, writes content-addressed evidence | working, tested |
| `workflow/src/doctor.ts` | 170 | **Arming check.** Gate defined? Ran recently? Skills present? Deny hook present? | working |
| `workflow/src/cli.ts` | 138 | `harbor` entry point — dispatches gate/doctor/intake/run/ledger/slices/new/lesson | working |
| `workflow/src/intake.ts` | 175 | **The queue refuses work.** Parses slices; rejects not-ready, XL, no acceptance, no file boundary, blocked deps — each with a reason | working, tested |
| `workflow/src/run.ts` | 215 | **One slice end to end:** worktree → agent → gate → PR → ledger. `--dry-run` proves the plumbing without an agent | working, dry-run tested |
| `workflow/src/ledger.ts` | 150 | **runs.jsonl + cost per accepted change** (failures included) | working, tested |
| `workflow/src/queue.test.ts` | 120 | intake refusal + ledger accounting | 14 tests pass |
| `workflow/src/guard.test.ts` | 109 | Integration tests for the guard, against real git repos | 5 tests pass |
| `fetch.ts` | 226 | URL → readable text (research tool), regex HTML reducer, no bs4 | working, 9 tests |

### Docs — 1,361 lines

| File | What it is |
|---|---|
| `AGENTS.md` | the contract: 3 modes, 6 invariants, prohibitions, fresh-session boot order |
| `POINTERS.md` | every external skill/tool with a verdict: DEPEND / ADAPT / REFERENCE / REPLACE |
| `README.md` | agent protocol first, then exit codes, recipe schema, file contracts, human section |
| `llms.txt` | machine index |
| `workflow/templates/slice.md` | the slice brief: acceptance + files + skills + output contract |
| `workflow/recipes/*.json` | 3 gates: `mirror-trader`, `wild-west-client` (fast), `wild-west-client-bundle` (slow) |
| `workflow/OPTIONS.md` | six factory families, each mapped to real tooling |
| `workflow/RECOMMENDATION.md` | why this shape; acceptance criteria for the pilot |
| `workflow/WALKTHROUGH.md` | "we're building a new app", Day 0 → week 1 |
| `workflow/HANDOVER.md` | how the workflow moves to another agent or profile |
| `workflow/SELUNE-VS-HARBOR.md` | which of Selûne's 9 mechanisms port to TS, which don't |
| `workflow/LESSONS.md` | measured mistakes → rules (L1 prune, L2 gate speed, L3 audit first) |
| `research/…/REPORT.md` | the evidence base: 37 sources, 6 families, the numbers |

### Verified behaviour, not claims

| Check | Result |
|---|---|
| `bun test` | **14 pass, 0 fail** (9 fetch, 5 guard) |
| `bunx tsc --noEmit` | clean |
| `harbor gate wild-west-client` | **PASS 4.3s** (guard + typecheck) |
| `harbor gate mirror-trader` | **PASS 17.0s** (guard + 567 tests) |
| `harbor gate mirror-trader` with wrong base | **FAIL tool-error** — fails closed, does not silently pass |
| Guard: committed edit to `tests/held-out/` | **FAIL**, no commands run |
| Guard: new untracked file in `tests/held-out/` | **FAIL**, no commands run |

---

## 2. How it works

```
                    ┌──────────────────────────────────────────┐
harbor gate <r>  →  │ 1. guard:protected                       │
                    │    git diff --name-only <base>           │
                    │  + git ls-files --others                  │
                    │  → any hit under `protect` = FAIL, stop   │
                    └──────────────────────────────────────────┘
                                    ↓ (only if clean)
                    ┌──────────────────────────────────────────┐
                    │ 2. steps[] in order, first failure stops  │
                    │    each step: bash -c "<cmd>" in repo     │
                    │    status = passed|failed|timeout|        │
                    │             tool-error                    │
                    └──────────────────────────────────────────┘
                                    ↓
                    ┌──────────────────────────────────────────┐
                    │ 3. verdict + evidence                     │
                    │   .harbor/evidence/<ISO>-<recipe>-        │
                    │   <sha256[:16]>.json                      │
                    │   exit 0 pass · 1 fail · 2 usage          │
                    └──────────────────────────────────────────┘
```

Four design decisions that carry the weight:

1. **The guard runs before any command.** If a held-out test was touched, running 567 tests is wasted work and
   invites the wrong conversation ("the tests pass, so what's the problem?").
2. **`tool-error` is not `failed`.** Exit 127 means the environment is broken; exit 1 means the code is broken.
   Conflating them is how people spend an hour debugging a phantom.
3. **Evidence is content-addressed.** The digest is in the filename, so an edited record no longer matches its
   own name. It is not cryptographic proof against an adversary with write access — it is proof against drift
   and lazy edits.
4. **The gate is data, not code.** A recipe is JSON. Adding a project is adding a file, not writing a plugin.

---

## 3. The CLI

```bash
export PATH="$HOME/.bun/bin:$PATH"   # required for cron; bun lives here
harbor help
```

| Command | What it does | Exit |
|---|---|---|
| `harbor gate <recipe>` | run the gate named `<recipe>` (file in `workflow/recipes/`, or a path) | 0 pass · 1 fail · 2 usage |
| `harbor gate <recipe> --json` | full verdict object on stdout | same |
| `harbor gate <recipe> --pr` | markdown block for a PR body: table + failing tail + evidence path | same |
| `harbor doctor --repo <path>` | is this repo armed — gate exists, ran recently, skills present, deny hook present | 0 armed · 1 not armed |
| `harbor init --repo <path> [--name slug] [--dry-run]` | detect typecheck/test/build and write the recipe; creates `.harbor/` | 0 written · 1 nothing detected |
| `harbor doctor --repo <path> --json` | same, machine readable | same |
| `harbor doctor --repo <path> --profile <p> --exec` | checks the deny hook is **wired into that profile** and, with `--exec`, that it passes its own test | same |
| `harbor intake [--json] [--tasks DIR] [--pick N]` | which slice is eligible, and why everything else is not | 0 eligible · 1 none |
| `harbor run --repo <path> --slice <file> [--recipe N] [--profile AGENT] [--dry-run] [--keep]` | one slice: worktree → agent → gate → PR → ledger | 0 gated · 1 stopped |
| `harbor ledger [report]` | runs, pass/fail, merged/rejected, spend, **cost per accepted change** | 0 |
| `harbor ledger append --json '<rec>'` | record a run (the runner does this automatically) | 0 · 2 bad JSON |
| `harbor slices` | list `tasks/*.md`: status, size, title | 0 |
| `harbor new <slug> "<title>"` | create `tasks/<slug>.md` from the template | 0 created · 1 exists |
| `harbor lesson "<text>"` | append to `workflow/LESSONS.md` | 0 |

Real output:

```
$ harbor doctor --repo …/wild_west/client/.worktrees/play
  ✓ repo        …/.worktrees/play
  ✓ recipes     3 defined, "wild-west-client" targets this repo (+1 slower gate)
  ✓ evidence    last pass 42m ago
  ! skills      no .hermes/skills in repo
  ✗ hook:deny   no deny hook — the loop would rely on prompt instructions alone. Do not arm.
  ✓ bun         v1.4.4
NOT ARMED — 1 failure(s), 1 warning(s)
```

```
$ harbor gate wild-west-client --pr
**Gate:** `wild-west-client` — **pass** (passed) in 4.3s · evidence `bd769da256a27ea2`

| step | cmd | status | exit | ms |
|---|---|---|---|---|
| guard:protected | `git diff --name-only main (protect: …)` | passed | 0 | 9 |
| typecheck | `bunx tsc --noEmit` | passed | 0 | 4283 |
```

---

## 4. Recipe reference

```json
{
  "name": "my-repo",
  "repo": "/abs/path/to/repo",
  "base": "main",
  "protect": ["tests/held-out/", "obligations/", ".hermes/"],
  "notes": "why these steps, with the timing you measured",
  "steps": [
    { "id": "typecheck", "cmd": "bunx tsc --noEmit", "timeoutSec": 300 },
    { "id": "test",      "cmd": "bun test",          "timeoutSec": 600 },
    { "id": "mutants",   "cmd": "npx stryker run",   "required": false }
  ]
}
```

| Field | Default | Meaning |
|---|---|---|
| `repo` | cwd | where steps run; absolute, or relative to harbor's own checkout (`"."` = harbor itself); overridable with `--repo` |
| `base` | auto: `main` → `master` → `origin/HEAD` | ref the guard diffs against |
| `protect` | none | path prefixes; any changed **or untracked** match fails the gate first |
| `steps[].required` | `true` | `false` = advisory, failure is recorded but does not block |
| `steps[].timeoutSec` | 900 | on expiry the step is killed → status `timeout` |
| `steps[].expect` | none | regexes that must appear in what the step printed — stdout/stderr plus the `log` file. Unmatched → step fails, pattern named |
| `steps[].log` | none | file the program wrote (relative to the repo); recorded in the evidence as bytes, lines, digest and the last 25 lines. Missing or empty → step fails |

**Logs are a verdict, not a claim.** An agent cannot watch a program run; it can only read what the program said.
So a step that runs the program can assert that the program *said* it booted:

```json
{ "id": "smoke", "cmd": "bun run smoke > logs/smoke.log 2>&1", "log": "logs/smoke.log",
  "expect": ["event=boot", "event=ready slot=\\d+"] }
```

`harbor init` seeds a `<name>-smoke` recipe from the repo's `smoke`/`boot` script (kept out of the loop gate, because
booting the program is slower than `tsc`); fill in `expect` with the events a healthy run must emit.

**Naming convention:** shortest name is the fast gate the loop runs (`my-repo`); longer names are pre-merge or
nightly (`my-repo-bundle`). `doctor` resolves this by name length, so the convention is load-bearing.

---

## 5. Putting it on another project

### Path A — use it in place (3 commands, works today)

Nothing to install. harbor is repo-agnostic; a project is a recipe file, and `init` writes one.

```bash
# 1. write the recipe — detection, not guesswork
harbor init --repo /abs/path/to/my-app          # ... --dry-run to see it first

# 2. is it armed?
harbor doctor --repo /abs/path/to/my-app

# 3. baseline: what does green look like before you touch anything?
harbor gate my-app --json | jq '{verdict,status,ms,digest}'
```

Then point the agent at this directory and say: *"read AGENTS.md, then run `harbor doctor` and `harbor gate
my-app` before you change anything."* That sentence is the whole handover.

**Measure first, then trust.** If the baseline gate takes more than ~60s, split it: keep the fast steps as
`my-app` and move the slow ones into `my-app-full`. A 9-minute gate is not a gate
(`LESSONS.md` L2: `vite build` at 509s vs `tsc` at 4.3s on the same repo).

### Path B — vendor it into the project (the handover mode)

Copy the parts that belong to the project, commit them, and the project carries its own gate:

```bash
cd /path/to/my-app
git checkout -b chore/harbor
cp -r /media/bakon/data/Dev/bakons/agentic-development/workflow ./workflow
cp …/agentic-development/AGENTS.md …/POINTERS.md …/llms.txt .
mkdir -p .harbor tasks
# then trim workflow/recipes down to the one recipe that names this repo
```

Why copy rather than depend: a repo that cannot run its own gate is a repo whose gate is somebody else's
problem. The copy is ~1,000 lines of TypeScript and no dependencies, so vendoring is cheap.

### Path C — multi-project (solved)

Each repo carries its own queue at `<repo>/tasks/`, so projects never share one:

```bash
harbor new 01-thing "Thing" --repo /path/to/project
harbor slices --repo /path/to/project      # or --json for machines
harbor intake --repo /path/to/project
```

`--repo` is authoritative — it never falls back to harbor's own queue. `--tasks DIR` overrides both if you keep
queues somewhere unusual. Recipes stay centralised in `workflow/recipes/`; queues travel with the repos they
belong to, which is also what makes them diffable in a pull request.

---

## 6. What harbor is not (yet)

| Missing | Consequence today |
|---|---|
| merge queue | correct: nothing to queue until a gate has vetoed something real |
| per-repo task queues | `tasks/` is global to the harbor clone — see Path C |
| token/cost capture | the runner records what it is given; nothing parses token usage from the agent yet, so `costUsd` is 0 until you feed it |
| replay / typed edits | unnecessary at one slice per night; Selûne needs it because agents race on one branch |
| bwrap sandboxing | a worktree isolates files, not syscalls |

**Built and verified (2026-12-01):** `intake` refuses a real queue correctly (`0 eligible` with reasons per
slice); `run --dry-run` took a throwaway repo through worktree → gate → ledger and removed the worktree on pass;
a failing gate kept the worktree for inspection, opened no PR, exited 1, and wrote a `fail` row to the ledger.

**The honest framing:** harbor is a *verification layer with a contract* plus a single-shot runner. The merge
queue is deliberately unbuilt until a gate has blocked something a human would have missed — an orchestrator in
front of a decorative gate is a machine for manufacturing review work.
