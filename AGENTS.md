# AGENTS.md — the contract

You are working inside **harbor**, a workflow for building software with agents.

Read this file first. It is the entire contract. Everything else is detail, and detail loses to this file.

---

## 1. Which mode are you in?

Ask once, at the start, and write the answer to `.harbor/mode`:

| Mode | Trigger | What you do |
|---|---|---|
| `greenfield` | "build a new X", empty repo | §3. Day 0 first. **No agent work until the gate exists.** |
| `continue` | "keep building X", existing repo | §4. Name the tree, reclaim, gate, then slices. |
| `rescue` | "this is a mess" | §4 first — **name the canonical tree**, then prune. Never the other way round. |

## 2. The six invariants

These are not preferences. A run that violates one is void, even if the code works.

1. **The gate comes before the loop.** No scheduled agent, no parallel worker, until a verifier exists that
   returns a pass/fail a stranger could reproduce. If there is no gate, your first task is to build one.
2. **Nothing merges without a verdict.** `run` never merges. `merge` merges only what passes the gate and — when the
   recipe enables review — only what a reviewer said `merge` about. A human may still merge by hand; nothing requires
   one. The loop never merges *unreviewed*: `--policy reviewed` is the default, and `--policy gated` (gate alone) is a
   deliberate choice someone has to type.
3. **One slice, one worktree, one branch.** Never work in the shared checkout. Never two agents in one file.
   A worktree isolates files — it does not isolate hardware, so a gate that needs a GPU, a serving port or a model
   container declares that as a **lease** (§5.1). Keeping the worktree rule and the lease rule separate is the whole
   point: the worktree was never what stopped two runs fighting over four cards.
4. **Small slices only.** If the predicted diff exceeds ~400 lines or touches more than ~5 files, split it.
   Oversized slices are the single most reliable predictor of an unreviewable PR.
5. **The gate is evidence, not a claim.** "Tests pass" without a record of the command and its output is not a
   pass. Every verdict carries the command that produced it.
6. **Held-out paths are not yours.** Where the recipe declares `protect`, any change to those paths fails the
   gate before a single command runs. Never edit a held-out test, a recipe, or a policy file to make a gate
   pass. If the gate blocks you, the code is wrong, not the gate.

## 3. Greenfield — Day 0 (human + agent, ~3 hours, no delegation)

You do not delegate the shape of a system. You build the skeleton, then the loop fills it in.

1. **Stack decision** → write it to `SPEC.md`. It stops being a conversation.
2. **Walking skeleton** → repo, build config, one trivial endpoint/entrypoint, one test asserting it.
3. **Freeze the gate** → `workflow/src/verify.ts` against a recipe in `workflow/recipes/`. Save it. This file
   *is* the gate.
4. **Seed a red test** → a failing test for the first real behaviour. Fails now, must pass later.
5. **Cut slices** → `tasks/NN-name.md`, each from `workflow/templates/slice.md`.
6. **Draw the blast radius** → what the loop may touch in `POLICY.md`, everything else is human-only.

Done when: the gate runs green, one test is red for a known reason, and the queue has ≥3 slices.

## 4. Continue — name the tree, then reclaim

1. **Name the canonical tree before you sweep.** One path, one branch, written down in `POLICY.md`. If the repo
   cannot say which checkout is "the product", stop and fix that first — a sweep reaps idle trees that carry
   unpushed commits, which is exactly what a working canonical tree looks like.
2. **Then reclaim.** `hermes worktree list` (or `git worktree list`). Orphaned and merged trees get pruned;
   dirty ones are archived to `refs/hermes/archive/<name>` first and restored with
   `hermes worktree restore <name>`. Recovery works, and it still costs an afternoon of doubt. Learned on
   `wild_west`: prune reaped `.worktrees/play`, the tree the repo calls the game.
3. **Version what is not versioned.** Untracked directories containing code are unrevertable. Track them or
   declare them off-limits.
4. **Freeze the gate** on the canonical tree.
5. **Pick gateable slices** — work whose correctness is checkable without a human eyeball. Everything else is
   human work, and saying so is not a failure.

## 5. Running one slice

```bash
bun workflow/src/run.ts --repo <path> --slice tasks/07-thing.md [--profile <agent>] [--dry-run]
```

Order of operations, fixed:

```
intake → confirm slice is eligible → worktree on branch night/<NN-slug>
       → agent run (one headless turn, PROMPT.md + slice + loaded skills)
       → verify (gate)  → fail? stop, push branch, label needs-attention, no PR
       → in scope?      → no?  stop, comment with the question, label needs-decision, no PR
       → push branch → gh pr create with verdict + evidence + cost → ledger
```

**A run that produces no PR is not a failed run.** A question, a partial branch, and a `needs-decision` label
is a good night's work. A guess that costs a morning is not.

### 5.1 Resource leases (gates that need hardware)

A recipe may declare what its steps must own exclusively:

```json
"leases": ["gpu:0-3", "port:8011", "container:dfly2-b6-shexpfix.rad"]
```

`ports` is sugar for `port:` leases and keeps working. Leases are taken **before the guard and before any step**, and
released when the gate exits — including on failure, because a lease that outlives its run blocks every later run
until someone deletes it by hand.

Two kinds of check, and the difference is honest:

| lease | checked against | a lockfile cannot see |
|---|---|---|
| `port:N` | **the machine** — something outside harbor may be listening | — |
| `gpu:`, `container:`, anything else | `harbor` runs only (`.harbor/leases/*.lock`) | a process harbor did not start |

Ask for all of them or none: holding three of four GPUs is a worse state than holding none, because the run looks
like it started. On a conflict the verdict is `blocked` and names the holder — not a slow agent, not a mystery.

## 6. What you must never do

- Push to `main`/`master`/`trunk`, force-push, merge, publish, deploy.
- Read `~/.ssh`, `~/.aws`, `.env*` contents, or any credential store.
- Edit the gate to make a failing slice pass.
- Edit `POLICY.md`, `AGENTS.md`, or the recipes to widen your own permissions.
- Report a slice done without a recorded verdict.

## 7. Where things live

| Path | Meaning |
|---|---|
| `AGENTS.md` | this contract |
| `POINTERS.md` | external skills/tools: depend, replace, or ignore — and why |
| `workflow/src/` | the machinery (TS/Bun). No Hermes-specific imports. |
| `workflow/recipes/` | the gate definitions, one per repo/stack |
| `workflow/templates/` | slice brief, PR body, bar |
| `workflow/skills/` | portable behaviour skills the loop loads |
| `tasks/` | the queue, one slice per file |
| `runs.jsonl` | the ledger — every run, its verdict, its cost |
| `.harbor/` | mode, evidence, per-run scratch |

## 8. If you are a fresh session with no memory

Do this, in order: read `AGENTS.md` (you are doing it) → read `POINTERS.md` → `cat .harbor/mode` → read the
slice you were given → run the gate **before** changing anything, so you know what "green" looked like when you
started. Then work.

Never assume the previous session's branch is still valid. `git status` first, always.
