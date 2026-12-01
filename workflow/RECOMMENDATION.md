# Recommendation

**Decision document.** Dated 2026-12-01. Supersedes the "no path chosen" status in the README.

---

## 1. The recommendation, in one paragraph

**Start with Mold A ("Night Shift"): a nightly cron loop on one repo, gated by `hermes verify`, that can open
pull requests and cannot merge them. Pilot repo: `mirror-trader`.** Add the scope judge second, the reviewer
profile third. Do not build the merge queue until the gate has caught something a human would have missed.
Target: first run tonight, trustworthy loop in a day, and a measurable cost-per-accepted-change before any
second agent exists.

## 2. Why this and not the fleet

1. **The evidence is one-sided.** The only public dataset with a like-for-like comparison says agent PRs merged
   67.9% vs 87.1% for humans, and fully autonomous ones 55.1% vs 86.2% when a human touched them. The
   mechanisms that move that number are gates, not agents.
2. **The one documented fleet failure is expensive.** A fully automated factory ran ~4 months with no human
   reading code; the failure "required painstaking manual debugging to pinpoint" and the reckoning was "quiet
   and late." Nobody publishes a fleet post-mortem that ends well.
3. **Hermes already contains 80% of Mold A.** `cron create` + `--workdir` + `--skill` + `verify` + `--worktree`
   exist today. The fleet needs the Refinery, which does not exist and is the hardest single piece in this
   entire space.
4. **The loop produces evidence cheaply.** Vanhee's numbers are the cleanest small-scale result in the corpus:
   82 PRs, 74 merged, 13 days, loop merged zero, one human. You can reproduce that in a week.
5. **Scale is a reward, not a starting point.** Spotify shipped Fleetshift two years before it had an agent to
   put in it. Gates first is not caution, it's the documented order.

## 3. Why `mirror-trader` as the pilot

Verified just now with `hermes verify --detect-only`:

```
recipe: bun install → bun run build → bun run test → bun run start (port 5173)
evidence: package manager bun; scripts include test, test:coverage, build, backtest, emulator
```

| Criterion | Why it matters | mirror-trader |
|---|---|---|
| Verifier exists and is fast | no verifier, no loop | ✅ bun test + Vite build, already scripted |
| Bun-native | house convention, fewer moving parts | ✅ detected as bun |
| Low blast radius | a bad merge shouldn't hit a published lib | ✅ your repo, not a Harmonic package |
| Aligned backlog | the loop needs small mechanical work | ✅ 55 kanban cards already done on this board; refactors, tests, indicator work |
| Offline testable | flaky network = systemic blocker | likely — `emulator` and `backtest` scripts exist, so tests probably don't need live APIs |

**Falsifier — run, and it passed.** Measured just now, not estimated:

```
$ bun test   →  567 pass, 0 fail, 1149 expect() calls, 23 files, WALL=27.76s
```

Green, 10× under the five-minute bar, and no network calls in the test files (zero `http(s)://` references
across the suite). Test quality is the real signal: the specs are named after production failures — "the flat-60
bug", "ORIGINAL query … silently returns 0 — documents the bug" — which is exactly what a gate needs to be
worth more than the model it's judging.

If that ever stops being true (red, slow, or network-dependent), switch the pilot to `buildooor` (88 files,
npm, existing GitHub Actions CI).

## 4. What gets built, in order

| Step | Deliverable | Build or config | Time |
|---|---|---|---|
| 1 | Baseline: `bun run test` timed and green, `.hermes/environment.json` saved via `hermes verify --save` | config | 30 min |
| 2 | `workflow/night-shift/PROMPT.md` — one bounded task per run, ask-don't-guess rule, commit-as-you-go | prose | 45 min |
| 3 | `workflow/night-shift/policy.md` — deny list (`gh pr merge`, `git push origin main`, force push, secrets, publish) enforced via approvals + safe-mode | config | 30 min |
| 4 | Cron job: `hermes cron create "0 18 * * *" "<prompt>" --workdir <repo> --catch-up off --deliver local` | one command | 10 min |
| 5 | First supervised run, by hand, watched | — | 1 h |
| 6 | `workflow/gates/verify.ts` — wrapper that runs the recipe and emits a verdict + evidence block for the PR body | **code, ~150 lines** | 2 h |
| 7 | `workflow/gates/scope.ts` — diff vs ticket, rubric judge, veto when the change leaves scope | **code, ~150 lines** | 2 h |
| 8 | Reviewer profile holding only review skills; `consult-reference` invoked only on reviewer/builder disagreement | config | 2 h |

**Total to a loop you can leave running: ~7 hours of work.** Steps 1–5 are one evening and produce a real PR.

## 5. What "done" means (acceptance criteria)

The pilot is a success if, after two weeks:

1. ≥10 PRs opened by the loop, and **the loop merged 0**.
2. ≥70% of opened PRs merged by you (the published ceiling for unattended work; Vanhee hit 90% with a
   tightly-scoped queue and a subscription budget).
3. Cost per accepted change recorded for every PR, including failed runs — the Camplight formula:
   `(execution + review cost of the batch) / accepted changes`.
4. At least one PR the gate rejected that you agree should have been rejected. **If the gate never vetoes
   anything, the gate is decorative.**
5. Your review time per PR under ~15 minutes. If it isn't, the tasks are too big, not the model too weak.

## 6. Kill criteria

Stop the pilot and rewrite the task queue if any of these hold after week one:

- Loop opens PRs that fail CI more than a third of the time → intake is too permissive.
- You merge anything without reading it → the whole thing is now a dark factory with extra steps.
- Median PR > 400 changed lines → tasks aren't decomposed; fix the prompt, not the model.
- Review cost per accepted change exceeds the value of the work → pick a different workload (migrations and
  test scaffolding are the proven ones).

## 7. What is explicitly out of scope

- Fleet orchestration, `kanban swarm`, multiple concurrent workers. Not until §5 passes.
- The Refinery / merge queue. It is a real tool, it is the highest-risk thing in the space, and it is useless
  until there is volume to queue.
- Dark-factory mode. No public evidence on brownfield, one bad public post-mortem.
- Scenarios / holdout evals. `verify` runs your recipe; behavioural scenarios are a separate project and only
  worth it once the loop is boring.

## 8. Where I could be wrong

- **If `mirror-trader`'s tests are shallow**, the gate is theatre and the loop will merge plausible garbage.
  Check test quality before step 2, not after.
- **If your review capacity is the true constraint** (it is, at every company in the corpus), then even a
  perfect loop just moves the queue. The mitigation isn't more agents — it's smaller tasks and a scope judge
  that kills bad PRs before you see them.
- **If Mirror Trader's domain is subject to outside facts** (exchange API changes), unattended loops do worse,
  not better. Those tasks belong on the human side of the gate.

## 9. Status of the next action

**Ran. The falsifier did not fire.** `bun test` → 567 pass, 0 fail, 23 files, 27.76s wall.

Next three, in order:

1. `hermes verify --save` inside `mirror-trader` — freezes the recipe to `.hermes/environment.json` so the
   gate is reproducible and doesn't re-detect differently on a different night.
2. Write `workflow/night-shift/PROMPT.md` — the loop's only instruction: one task per run, commit as you go,
   never background anything, ask instead of guessing.
3. One supervised manual run, watched end to end, before any cron entry exists.

Awaiting only your go/no-go on the pilot repo.
