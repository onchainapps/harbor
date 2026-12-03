# Slice NN — <title>

> One slice = one branch = one PR. Derived from the `task-kickoff-brief` format: restate, infer, bound.
> If you cannot fill `Acceptance` and `Files`, this is not a slice yet — it is an idea.

**Status:** ready | claimed | needs-decision | needs-attention | done
**Size:** S (1–2 files) / M (3–5 files) / XL → *split it*
**Depends on:** `After #NN` or `none`

## Task

One paragraph, outcomes not activities. "Player can open the pack and move items", not "work on inventory".

## Asked vs inferred

- **Asked explicitly:** the literal request.
- **Inferred:** what you concluded it implies. Mark it — this is where disagreements live.
- **Out of scope:** adjacent work that must NOT be touched. Be specific; agents drift toward adjacent work.

## Acceptance

Mechanical, reproducible criteria only.

1. `<command>` exits 0.
2. `<test file>` contains a test that fails before this change and passes after.
3. Behavioural: `<observable outcome>`.

*If correctness here needs a human to look at a screen, say so — that slice is human work, not loop work.*

## Files

- **May create/modify:** `src/…`, `tests/…`
- **Must not touch:** `package.json`, CI, schema, `POLICY.md`, anything another agent owns

## Gate

Extra gate steps for this slice, `id: command` per line. These run inside the gate, which is the only way an
acceptance criterion is actually checked. Leave empty if the repo recipe already covers acceptance.

- `types: bunx tsc --noEmit`
- `unit: bun test tests/some-file.test.ts`

## Research

Optional. URLs the agent is allowed to read, one per line — `label = url`, `[label](url)`, or a bare URL. The
runner fetches them **before** the agent starts and puts the text in `research/`, with `research/SOURCES.md`
recording which came back. Max 12. The agent has no browser: this list is the only outside world it gets.

- `docs = https://example.com/library/api`

## Loaded skills

- `<skill>`: why this slice needs it
- Not loading `<near-miss skill>`: why not

## Decisions for the human

Questions whose answers change the work. If any are open, the loop must stop and ask, not guess.

---

## Output contract (what the agent must produce)

- Branch `night/NN-slug`, commits as it goes (never one giant commit at the end).
- A PR body containing: the verified gate verdict, the diff size, tokens spent, and any rejected approaches.
- **No merge.** No push to main. No deploy.
- If blocked: push the branch, comment with one question and a recommended answer, label `needs-decision`, stop.
