# Walkthrough — what happens when you say "we're building a new app"

Short version: **the loop cannot start a new app.** It can only continue one. The first day is you and me
building the walking skeleton and a test that fails; after that the loop takes slices.

Concrete example, start to finish.

---

## Day 0 — the part the loop never does (you + me, ~3 hours)

You say: *"build pool-pulse — track Cardano pool stats, store them, expose an API, post a weekly digest."*

Nothing gets delegated yet. I do six things with you, in this order:

1. **Stack decision** — Bun, SQLite (`bun:sqlite`), Hono for HTTP, no framework. Written into `SPEC.md` so it
   stops being a conversation.
2. **Walking skeleton** — repo, `bun init`, `tsconfig`, `.github/workflows/ci.yml`, one endpoint returning
   `{ok:true}`, one test asserting it. Boring on purpose.
3. **Freeze the recipe** — `hermes verify --save` writes `.hermes/environment.json`:
   `bun install → bun run build → bun run test`. **This file is the gate.** Without it there is no factory.
4. **Seed the gate with a red test** — a failing test for the first real behaviour (e.g. "ingesting a fixture
   page stores 3 pool rows"). A test that fails *now* and must pass *later* is what makes the loop's work
   checkable instead of merely plausible.
5. **Cut the slices** into `tasks/NN-name.md`, each with acceptance criteria and a file boundary (§2).
6. **Set blast-radius policy** — what the loop may touch. Anything under `src/` and `tests/`: yes.
   `schema/`, `package.json`, CI: human only.

Output of Day 0: a repo where `bun test` fails for a known reason, and a queue of slices. **No agent has run yet.**

## Day 1 — the loop takes slice 01, while you sleep

`run.ts` fires from cron at 18:00.

```
intake   → picks tasks/01-pool-schema.md (label: agent-ready, size: S)
worktree → .worktrees/01-pool-schema on branch night/01-pool-schema
agent    → hermes -z PROMPT.md "<slice 01 text>"   (one headless turn, full tool access to the repo)
verify   → bun install && bun run build && bun test
scope    → diff vs slice text → rubric judge
push     → night/01-pool-schema
pr       → gh pr create with verdict + evidence + cost
```

**What the agent sees** — nothing but the slice and the repo:

```md
## 01 — pool schema + repo layer
Acceptance:
- migration creates pools(id, ticker, stake, updated_at)
- savePool() upserts, returns the row
- tests/pool-repo.test.ts passes
Files you may create/modify: src/db/**, tests/pool-repo.test.ts
Out of scope: anything under src/api/, package.json, CI
```

**What you see in the morning** — one PR, with this body:

```
Verdict: in_scope | build ok | tests 14 pass (was 13) | 34.2k tokens | $0.41
Evidence: bun test → 14 pass 0 fail, 41.2s
Diff: 3 files, +142 −0
Questions: none
```

You read the diff for 10 minutes and merge. That is the entire human contribution to that slice.

## Day 2 — the loop hits a decision and stops

Slice 02 needs a choice you never specified: which upstream — Blockfrost, Koios, or both.

```
PR body:  Verdict: needs_decision
Question: Blockfrost requires a project id; Koios is keyless but rate-limited to 10 rps.
          Recommend Koios for v1, with the fetcher behind an interface so Blockfrost drops in later.
          Accept?
```

**No PR is opened. The branch is pushed with partial work. The card is labelled `needs-decision`.** One word
from you ("koios") and the next run resumes from that branch.

This is the behaviour that makes the loop safe, and it is a prompt rule, not a model capability: *"A clear
question is a good night's work. A guess that costs a morning is not."*

## Day 3+ — parallel only if review keeps up

Once slice 01 is merged and 02 resumes cleanly, `dispatch --max 2` is defensible. Not before. Every published
account hit the same wall: you can buy generation, not review.

## Week 1 — what actually gets delegated, and what doesn't

| Delegate to the loop | Keep for yourself |
|---|---|
| Schema + migrations + repo layer | The data model decision |
| Ingest job against fixtures | Which upstream, retry policy, rate limits |
| API endpoints to a written contract | The API contract |
| Digest formatting | What the digest should say |
| Test backfill, refactors, dependency bumps | Anything that changes the shape of the system |

**The rule:** agents are good at anything with a tight evaluation function. For a new app, most of the
evaluation function is *design*, and design has no cheap oracle — which is exactly why the loop must not own it.

## The uncomfortable part

Greenfield is the *worst* case for this workflow, not the best. There is no published evidence of a factory
building a product from zero; the proven workload is mechanical change at scale. What greenfield gives you is
**comprehension debt from day one** — nobody wrote any of it, so nobody understands any of it.

Mitigation, and it's the whole reason Day 0 exists: you write the skeleton, the schema, and the first red test.
Six weeks later, when the loop has merged 80 PRs, the parts you understand are the parts that decide whether the
system can still be changed. The parts you don't understand are the parts the gate covers.

## Cheat sheet

```
New app  →  Day 0 (human, 3h)  →  cron loop, 1 task/night  →  you merge  →  max 2 workers
New feature in existing app  →  same, minus Day 0 except a failing test
Bug fix  →  slice = issue + failing reproduction
Migration/upgrade  →  best case, this is what the factories are actually proven at
```
