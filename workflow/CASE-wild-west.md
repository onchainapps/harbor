# Case: continuing `wild_west`

Reconnaissance on 2026-12-01. This is not a greenfield question — **you have already run a factory on this
repo.** Everything below is measured, not inferred.

---

## 1. What is actually on disk

| Fact | Value |
|---|---|
| Root `/media/bakon/data/Dev/bakons/wild_west` | **not a git repo** |
| Versioned subtrees | `client/` (181 files) and `agent-comms/` (12 files) only |
| Unversioned | `studio/`, `site/`, `deploy/`, `assets/`, root `TEAM.md`, `docker-compose.yml` |
| `client/` HEAD | branch `wt/t_86bdd369`, last commit **2026-09-07** |
| `client/` self-description | *"THIS CHECKOUT IS NOT THE GAME… Play/master lives in `client/.worktrees/play`"* |
| Worktrees | **58 trees, 3.1 GB**, 155 MB reclaimable, 7 stale `/tmp` registrations, 38 merged branches |
| Tracked tests | 19 test files, 86 files in `tests/` (mostly diagnostics) |
| Verifier today | `tsc --noEmit && vite build`, plus Playwright smoke needing vite + **WebGL** |
| Kanban board `wildw` | **245 cards done**, 1 blocked; `wildw_client` 53, `don-local` 16, `don-babylonjs-dev` 13 |
| In-repo agent config | `client/.hermes/{hooks,skills}` exists |

**Read that table again.** 245 completed cards and 58 worktrees per task *is* the workflow you're asking me to
build. It ran. It worked well enough to ship work — and it left the exact failure modes the research predicted:
orphan trees, no canonical checkout, three months of drift on a leftover branch, half the workspace outside
version control.

It did not fail at generation. It failed at **bookkeeping**.

## 2. Why the loop can't just start here

1. **No canonical tree.** Fixing bugs on the wrong branch is the most expensive mistake available, and the repo
   currently documents its own confusion in a text file at the front door.
2. **No dependable gate.** `tsc` + `vite build` catch types and bundling, not gameplay. WebGL smoke needs a
   browser, a GPU, and a live server — which is precisely the "flaky environment becomes a systemic blocker"
   case. A loop can't be trusted against a gate that fails for environmental reasons.
3. **Half the workspace is unversioned.** `studio/` has real code (`server.ts`, `md.ts`, `features.ts`,
   `md.test.ts`) and no git. Anything an agent breaks there cannot be reverted.
4. **The queue is empty.** 245 done, 0 todo, 0 ready. There is no work supply, and the research is blunt:
   keeping the engine fed is the hardest part of running one.

## 3. Phase 0 — reclamation, before any new agent runs (1–2 hours)

| Step | Command / decision | Payoff |
|---|---|---|
| 1 | `hermes worktree prune` in `client/` | 155 MB back, 7 stale registrations gone, 38 merged branches deleted |
| 2 | Pick the canonical tree. My recommendation: promote `client/.worktrees/play` to a real checkout at `client/` on branch `play`, and retire `wt/t_86bdd369` | kills the "wrong branch" class of error permanently |
| 3 | Version `studio/`, `deploy/`, root config — or declare them explicitly off-limits in `POLICY.md` | rollback exists, or agents know the boundary |
| 4 | `hermes verify --save` in the canonical tree with the **fast** recipe: `bun install → tsc --noEmit → vite build` (no start, no WebGL) | a 1–2 minute gate |
| 5 | Keep `smoke` / `smoke:webgl` as a nightly or pre-merge human step, never inside the loop | flakiness stays out of the gate |

Do not skip step 2. Every other step depends on there being one tree that means "the game".

## 4. Phase 1 — pick slices the gate can actually judge

The rule for a game: **only delegate work whose correctness is expressible without looking at a screen.**

| Delegate (gate works) | Keep human (no oracle) |
|---|---|
| `shared/protocol` message handling — pure functions | Camera feel, movement tuning |
| `studio/` markdown + wiki features (`md.test.ts` already exists) | Art direction, model choice |
| `data/` overmap generation, deterministic transforms | Animation timing, NPC glide/legs tuning |
| Asset pipeline scripts (`scripts/optimize-models.mjs`) | Anything where "looks right" is the acceptance test |
| Dependency bumps + build fixes | Gameplay balance |
| Test backfill for existing pure modules | Protocol *design* (you own the contract) |

That split is why the 58 worktrees exist: `t_npcglide`, `t_npclegs`, `t_speedtune` are exactly the un-gateable
slices. They were attempted by agents, produced trees, and were abandoned. **Useful evidence, not a criticism
of the agents** — those tasks had no verifier, so nothing could declare them done.

## 5. Phase 2 — the loop, with one extra rule for a game

Same six files as `BUILD-PLAN.md`, plus:

**Rendering rule.** Any PR touching `src/` under rendering, animation, or scene graph must attach a Playwright
screenshot at two resolutions as PR evidence, or it is blocked at the scope gate. You already have
`playwright: ^1.55.0` and a smoke driver that writes stamped artifacts into
`research/results/babylon_kill_test/<date>/<config>/`. Wire that output into `gh pr comment --attach`.

This is the firecrawl/Spotify lesson applied literally: passing checks and correct behaviour are different
questions, and the failure that erodes trust most is *passes CI, looks wrong*.

## 6. Realistic first week

| Day | What happens |
|---|---|
| 0 | Phase 0 reclamation. `bun test`/`tsc` green on the canonical tree, recipe frozen. Nothing delegated. |
| 1 | First slice from the left-hand column (suggested: protocol module + tests). One supervised run, watched. |
| 2 | Second slice, unattended overnight. You merge one PR. |
| 3 | Scope gate goes live. Deliberately feed it an out-of-scope diff; confirm it vetoes. |
| 4–7 | 3–5 more slices, one per night, you merge. Track review minutes and cost per accepted change. |

## 7. The honest expectation

For this repo the loop buys you **tests, protocol work, studio features, and asset-pipeline chores** — the
unglamorous half of a game. It will not help with feel, art, or balance, and those are the parts that decide
whether the game is good.

What it *fixes* immediately, regardless: 58 orphan worktrees, no canonical tree, 3 GB of confusion, and a
half-versioned workspace. That's worth doing even if we never schedule a single agent.
