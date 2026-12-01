# Handover: how this workflow is packaged, and how the original agent takes it over

Answering the question directly: **it is not a plugin, and it is not a single skill. It is three layers, two of
which already exist in `wild_west/client`.**

---

## 1. The three layers

| Layer | What it is | Who runs it | Exists today? |
|---|---|---|---|
| **Knowledge** | Skills (Markdown + SKILL.md frontmatter) — how an agent behaves on a task | the agent, loaded per task | ✅ 9 skills in `client/.hermes/skills/` |
| **Prohibition** | Hook (`.mjs`) — what an agent may not do | Hermes, at `pre_tool_call` | ✅ `block-destructive-git.mjs` + tests |
| **Machinery** | CLI (TypeScript/Bun) — which task, which worktree, did it pass, what PR | cron / any profile / you | ❌ **this is what we build** |

A **plugin** would be the wrong shape for the third layer: it runs inside Hermes' Python process, which means
our gates would only work under Hermes, would need Python, and would break on `hermes update`. A CLI that takes
argv and returns an exit code works under cron, under any of the 14 profiles, under you, under CI, and under a
future harness. That's why the ladder puts it last.

## 2. What already exists (do not rebuild it)

`client/.hermes/skills/` is a serious, opinionated system — more specific than anything in the research corpus:

| Skill | What it already solves | Which family in the research it maps to |
|---|---|---|
| `gauntlet-loop` v3.0.0 | 4 lensed critics + 1 unlensed, consolidation table, disjoint builder ownership, capped rounds, rejection log, closed-defect list | adversarial review *and* the graph (nodes = render → critique → consolidate → build) |
| `task-kickoff-brief` | restate / infer / out-of-scope / skills-to-load, before the first edit | spec-driven intake |
| `visual-verification-gate` | headed GPU frame + evidence, mandatory on every brief | the "passes CI but looks wrong" gate |
| `never-break-the-shared-tree` | shared checkout stays runnable, breaking changes stay in one file set | the isolation rule |
| `harsh-critic`, `animation-quality-gate`, `reference-look-calibration`, `dev-lab-authoring`, `tripo-to-mixamo` | domain gates | eval / holdout, narrowly |

Plus `client/.hermes/hooks/block-destructive-git.mjs` — the deny list, already written, already tested, wired
per profile via `config.yaml` → `hooks.pre_tool_call`.

**Implication: the "adversarial reviews, evals, graphs and loops" from the X post are already here, as prose the
agent follows.** Markdown is a fine execution engine when a human is driving. What it cannot do is run at 02:00
without you, and that is the only gap.

## 3. What we add — four files, one job each

```
workflow/night-shift/
├── run.ts       orchestrates one slice: claim → worktree → agent → gates → PR → ledger
├── intake.ts    picks ONE slice from the queue; refuses oversized / duplicate / unlabelled / blocked
├── verify.ts    runs the frozen recipe, returns pass/fail + evidence block
└── ledger.ts    appends to runs.jsonl: slice, verdict, tokens, cost, review outcome
```

What is deliberately **not** in that list:

- **No new skill.** The five existing ones are better than anything I'd write, and a parallel vocabulary is how
  handover breaks. `run.ts` uses their format: a slice *is* a `task-kickoff-brief`.
- **No scope judge of my own.** `visual-verification-gate` already defines acceptance, and it is stricter than
  a diff-vs-ticket rubric. `verify.ts` calls it rather than replacing it.
- **No deny list of my own.** `block-destructive-git.mjs` is the deny list.
- **No merge logic.** Nothing merges. Ever. The agent opens PRs; you merge.

## 4. The takeover procedure (what the original agent needs)

This is the part that matters, and it is the reason none of the above lives in my profile:

1. **Everything lives in the repo, not in my config.** `run.ts` takes `--repo`, `--profile`, `--skill`. Nothing
   is bound to `don-hermes`.
2. **The agent identity is a flag.** Today: `--profile don-hermes`. After handover:
   `--profile wildw_client --skill task-kickoff-brief,visual-verification-gate`. Same command, different head.
3. **The gate is a subprocess**, so any profile that can run `bun` can be gated by it.
4. **The ledger is a file**, so the next agent inherits the history instead of re-learning it.

Concretely, handover is one line:

```bash
bun workflow/night-shift/run.ts --repo /media/bakon/data/Dev/bakons/wild_west/client \
  --profile wildw_client --slice tasks/NN-name.md
```

and a cron entry that calls exactly that. My profile disappears from the loop the moment you say so.

## 5. Why the original agent should own it, and what that costs

`wildw_client` holds 53 completed cards and the domain knowledge those skills encode. It knows what the town
looks like. A workflow that swaps the mind out to gain a scheduler is a bad trade.

So the order is:

1. I build and test the machinery (this repo, my profile).
2. We prove it on one slice with **my** profile so a failure is my failure.
3. We flip `--profile wildw_client` on the same command and watch the same slice pass.
4. Only then does cron get the entry.

If step 3 fails, the machinery is wrong, not the agent — and we find out before it touches a game.

## 6. What "takeover" does not require

- No fork of Hermes. No plugin. No Python.
- No change to the 9 skills — they are read, not rewritten.
- No new task format — slices are briefs.
- No loss of the 58-worktree history; it gets pruned and archived first, not deleted.
