# harbor — status report

Generated 2026-12-02. Everything below is measured on this machine, not intended.

---

## 1. Where it stands

**`harbor` is a working verification layer with a single-shot runner.** Gate, guard, queue, ledger, arming
check, and one-slice orchestration all function and all have been exercised against real repos. Two slices have
been run end to end by an agent; one is merged.

| | |
|---|---|
| repo | https://github.com/onchainapps/harbor (private) |
| HEAD | `e409552` · 18 commits · clean · main == origin/main |
| code | 1,885 lines TypeScript, ~330 of them tests · zero runtime dependencies |
| docs | 14 files, ~2,900 lines (AGENTS, POINTERS, README, llms.txt, USAGE, 9 workflow docs) |
| tests | 28 pass, 0 fail (9 fetch · 5 guard · 14 queue) |
| evidence | 104 verdict records |
| ledger | 6 runs · 3 passed · 3 failed · 0 merged · gate time 88.2 min |
| open issues | 1 (#1 — fixed in `e409552`, awaiting your close) |

## 2. What actually works (each verified, with the command that proves it)

| Capability | Command | Proof |
|---|---|---|
| Run a gate | `harbor gate <recipe>` | `mirror-trader` PASS 17.0s · `wild-west-client` PASS 4.3s |
| Held-out guard | `protect` in recipe | 5 integration tests: committed edit, untracked new file, missing base → all fail correctly |
| Verdict vocabulary | `--pr` / `--json` | `passed` / `failed` / `timeout` / `tool-error` distinguished; digest in the filename |
| Queue refusal | `harbor intake` | refuses not-ready, XL, no acceptance, no file boundary, unmet deps — each with a reason |
| One slice end to end | `harbor run` | worktree → agent → gate → land; `--dry-run`, `--keep`, `--force`, `--no-push` |
| Cost accounting | `harbor ledger` | cost per accepted change, failures counted |
| Arming check | `harbor doctor --profile X --exec` | wired + behaviour + drift; ARMED/NOT ARMED with reasons |
| Recipe generation | `harbor init` | detected npm vs bun, main vs master, bootstrap + steps |

## 3. What it has done on a real project

**`wild_west/client`** — a Babylon.js game, 50+ worktrees, 245 kanban cards of history.

| Slice | Agent | Result |
|---|---|---|
| `00-fix-babylon-import` | don-hermes | 1-line fix, commit `e5ab2f9`, **merged** |
| `02-smoke-dev-ticket` | **wildw_client** | 228 lines + 82 lines of new tests, gate PASS, **merged** at `2312f6d` |
| `01-protocol-guards` | wildw_client | running |

Slice 02 is the case study that matters: `bun run smoke` had been failing for an unknown period. The agent
found a previously-adopted launch profile in the repo's own research directory that had never landed on `play`,
adopted it, and seeded a real account through the normal login API instead of adding an auth bypass. Root cause
of the final failure was a **30s boot ceiling against a measured 36.6–39.7s boot**.

Post-merge, on `wt/play`:

```
bun run smoke → pass: true, failures: [], renderer: webgpu, harness ready 39071ms
```

That means `smoke` can now become the middle gate tier: **typecheck 4.3s → boots ~40s → bundle 525s.**

## 4. What does not work, or is not built

| Gap | Consequence |
|---|---|
| **No `--reuse`** | a leftover `night/*` branch makes `run` fail in 26s instead of reusing it |
| **Token capture** | `costUsd` is 0 until something parses agent usage; the ledger's headline number is currently a lie |
| **Gate ≠ acceptance (L8)** | `run` printed `DONE — passed the gate` while `smoke` was still failing. It must name the acceptance criteria it did **not** verify |
| **`run` does not consult `doctor`** | a run can start on an unarmed repo |
| Merge queue | not built, deliberately: nothing to queue until a gate vetoes something real |
| Per-repo task queues | `tasks/` is global to the clone |
| bwrap sandboxing | worktrees isolate files, not syscalls |
| Replay / typed edits | unnecessary at one slice per night |

## 5. The lessons, as code

Eight recorded in `workflow/LESSONS.md`, each from a real failure:

| # | Lesson |
|---|---|
| L1 | A sweep ate the canonical tree — name the tree **before** pruning |
| L2 | An 8.5-minute gate is not a gate — split fast / pre-merge |
| L3 | The deny list already existed — audit before building |
| L4 | A worktree is born without `.hermes` — link it, and preflight skills |
| L5 | `HEAD..HEAD` is always zero commits — resolve the base to a SHA |
| L6 | The agent chased a step the slice had ruled out — bound it with a timeout, not prose |
| L7 | A gate step that needs credentials is not a gate step |
| L8 | The gate passed and the slice was not done — a recipe gate is the floor, not the acceptance |

## 6. Awaiting you

1. **Close or verify issue #1** — fix landed, comment posted.
2. **Decide the `smoke` tier** — add it to `wild-west-client` as the middle step (~40s), or a `wild-west-boot` recipe.
3. **`harbor run` should refuse an unarmed repo** — one call to `doctor` before the worktree; say the word.
4. **Token capture** — where does usage come from? `hermes` writes it somewhere; until then the ledger overstates.

## 7. Honest assessment

The verification half is done and it is the half that matters. The orchestration half is one runner and a
ledger: enough to run a slice a night, not enough to run a fleet — which is the correct stopping point given
that exactly one slice has been merged and cost-per-accepted-change is still unmeasured.

It has already paid for itself twice: 58 orphan worktrees found and reclaimed, and a broken smoke test
root-caused to a 30-second timeout that had been treating a 39-second boot as a hang.
