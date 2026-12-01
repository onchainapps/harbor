# Build plan — Night Shift v0

Rule correction, recorded: **Python is fine for Hermes plugins**, because Hermes is Python. The no-Python rule
applies to *our* software and workflows. Nothing in this plan needs a plugin, but the door is open if a gate
ever needs to live in-process.

---

## 1. Architecture (what runs, in what order)

```
  systemd timer / hermes cron (schedule only, no logic)
            │
            ▼
  workflow/night-shift/run.ts          ← our code, deterministic; the only entry point
            │
     1. intake.ts      pick ONE eligible task, or exit cleanly
     2. git worktree   isolate (hermes --worktree or plain git)
     3. hermes -z      one headless turn with PROMPT.md  ← the only non-deterministic step
     4. verify.ts      run the recipe: install → build → test
     5. scope.ts       diff vs task text → rubric judge → veto / pass
     6. git push       branch only, never main
     7. gh pr create   body = verdict + evidence + cost
     8. record         append run to runs.jsonl (cost per accepted change)
```

The loop is **mostly deterministic code with one LLM step**, which is the Horthy pattern the corpus keeps
converging on. Cron is a timer, not an agent.

Why not "cron with a prompt": a prompt-driven cron can't veto its own output, can't record cost per accepted
change, and can't fail closed. Those three things are the whole point of the exercise.

## 2. What gets built — six files

All under `workflow/night-shift/`, all TypeScript/Bun, no dependencies beyond Bun.

| # | File | Job | ~LOC |
|---|---|---|---|
| 1 | `PROMPT.md` | the single instruction the agent gets. One task. Commit as you go. Never background anything. Ask instead of guessing. Never merge. | — |
| 2 | `policy.ts` | deny list + allowed command set, passed to the agent run. `gh pr merge`, `git push origin main`, force push, `npm publish`, `~/.ssh`, `~/.aws`. Enforced, not suggested. | 60 |
| 3 | `intake.ts` | where work comes from: GitHub issue label or kanban card. Filters: state, label, size ceiling, dependency (`After #N`), and a **dedup check that fails closed** (unknown ≠ clear). | 120 |
| 4 | `verify.ts` | runs the frozen recipe, parses pass/fail, returns a verdict object + a PR evidence block. The gate. | 150 |
| 5 | `scope.ts` | diff vs task text → rubric judge (model call) → `in_scope` / `out_of_scope` / `needs_decision`. Vetoes before a human ever sees the PR. | 150 |
| 6 | `run.ts` | the driver in §1. `--dry-run` supported. Writes `runs.jsonl`. | 180 |

Supporting, non-code: `.hermes/environment.json` in `mirror-trader` (frozen recipe), one cron entry, one skill
file for the reviewer role if we get that far.

## 3. What gets tested — five checks

| # | Test | Proves | How |
|---|---|---|---|
| 1 | **Gate bites** | a diff outside the task gets vetoed | fixture: task says "add a test", diff also renames a module → expect `out_of_scope` |
| 2 | **Gate passes** | a correct small diff is not blocked | fixture: task and diff match, tests green → expect `in_scope` |
| 3 | **Intake refuses** | oversized, duplicate, unlabelled, and blocked tasks are skipped | fixtures on a fake queue |
| 4 | **Plumbing** | claim → worktree → run → verify → PR works end to end without a model | `run.ts --dry-run` against a throwaway git repo |
| 5 | **Real run** | one actual PR on `mirror-trader` | supervised, watched, merged by hand |

`bun test` covers 1–3. 4 is a script. 5 is the acceptance test that matters and the only one I can't fake.

**Non-negotiable acceptance:** if test 1 can't be made to fail the diff, the pilot stops. A gate that never
vetoes is decoration, and we'd be building a dark factory with extra steps.

## 4. Order and time

| Step | Output | Time |
|---|---|---|
| a | `hermes verify --save` in `mirror-trader` (freeze recipe) | 15 min |
| b | `PROMPT.md` + `policy.ts` | 45 min |
| c | `run.ts --dry-run` + fake repo → tests 4 | 1 h |
| d | `intake.ts` + tests 3 | 1 h |
| e | `verify.ts` + wire into driver | 1 h |
| f | `scope.ts` + tests 1–2 (**the critical one**) | 1.5 h |
| g | supervised live run → test 5 → real PR | 45 min |
| h | cron entry, only after g is green | 10 min |

**~6 hours total. A real PR by step g.**

## 5. What I will not build in v0

- Multiple concurrent workers, kanban swarm, fleet anything.
- A merge queue. Nothing to queue yet.
- Scenarios / holdout evals. `verify` runs the recipe; behaviour scoring is a later project.
- A Hermes plugin. Possible later (Python is fine now), but every gate above is cleaner as a separate process
  that returns an exit code.
