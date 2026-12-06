# The goal engine — what Hermes does, and what harbor should do instead

Written 2026-12-06 after reading `hermes_cli/goals.py` (1,772 lines), `gateway/run_goals.py` (708) and the slash
commands. This is the design note behind `harbor pursue`.

---

## 1. What Hermes's engine actually is

Not a prompt trick. A per-session state machine, persisted in the session DB, evaluated after every turn:

| piece | behaviour |
|---|---|
| **state** | `active · paused · done · cleared`, goal text, `turns_used` / `max_turns` (default 20), last verdict + reason |
| **quality gates** | `GoalGate` = shell command + timeout (300 s) + retries (3). Run **before** the LLM judge; a failing gate *skips* the judge and its bounded output becomes the next prompt |
| **judge** | auxiliary model, JSON verdict `done · continue · blocked · wait`, plus an optional wait directive |
| **wait barriers** | park on a pid, a session's own trigger (exit **or** watch-pattern), a wall-clock deadline, or live delegations — without burning a turn; 30-minute cap on unobservable barriers |
| **failure policy** | judge errors are fail-**open** (`continue`); 3 consecutive parse failures or 5 transport failures auto-pause; the turn budget is the backstop |
| **contract** | optional block: done criteria, verification, constraints, scope, stop condition — rendered into the continuation prompt |
| **continuation** | a normal user message (`[Continuing toward your standing goal] …`), so prompt caching stays intact |
| **subgoals** | user-added criteria appended to both the judge and the continuation prompt |

That is the right engine for a *chat*: the unit of progress is a turn, and nothing else can tell it whether the turn
moved the world.

## 2. Why harbor should not copy the judge

Harbor's unit of progress is not a turn, it is a **gated slice**. It already has the thing Hermes approximates with a
model: `verify.ts` returns a verdict a stranger can reproduce, with a digest. An LLM judge on top of that is a weaker
signal than the gate, and it costs a call per turn.

So the mapping is:

| Hermes | harbor |
|---|---|
| goal text | `GOAL.md` |
| continuation prompt | bounded goal block injected into every `run` |
| quality gates | `CHECK:` commands in the goal — the only "done" authority |
| judge | **none** — a `CHECK` exiting 0 is the verdict |
| turn budget | `--max-runs` (default 6), one budget unit per slice |
| wait barrier | `WAIT UNTIL:` — parks the loop, burns nothing |
| pause states | `goal.state.json`: `active · achieved · abandoned` |
| blocked | a red gate stops the loop (`run-failed`), it does not spend the budget |
| done | `markAchieved` writes the check output into `GOAL.md` + one `MEMORY.md` line |

## 3. The loop

```
harbor pursue [--max-runs 6] [--profile X]

for i in 1..max-runs:
    run CHECKs                      # all exit 0 → goal met, close it, stop
    pick the best eligible slice     # same rules as `harbor intake`
    none eligible                   → stop: no-queue (recorded in MEMORY.md as an open question)
    run the slice                    # worktree → agent → gate → PR
    gate failed                     → stop: run-failed (no budget wasted on a red tree)
budget exhausted                    → stop: budget, naming the failing check
```

Exit codes: `0` goal met · `1` budget exhausted / run failed · `2` usage, no goal, or no checks.

## 4. What is deliberately not built

- **A judge model.** If "done" cannot be written as a command, the goal is not ready to pursue. The refusal is the
  feature: it forces the goal's `DONE WHEN` to become checkable before a single slice runs.
- **Automatic slice generation.** An empty queue stops the loop and records the failing check as an open question. A
  model inventing the next slice is how a goal drifts away from its measurement.
- **Sub-goals and contracts.** A goal file already carries sections; if a section is not a command it is prompt
  context. No second source of truth.
- **Parallel runs.** One slice at a time is the existing invariant; concurrency belongs to `merge`/`watch`, not here.

## 5. Later, if it earns it

- `pursue --once` used by `watch` inside a goal-aware loop (watch stays the scheduler, pursue the policy).
- A `JUDGE:` section as an *advisory* second opinion that can never close a goal, only raise a question.
- Cost per goal beside cost per accepted change in the ledger.
