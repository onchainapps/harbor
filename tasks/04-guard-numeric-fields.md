# 04-guard-numeric-fields — the guard checks types, not numeric bounds

**Status:** ready
**Size:** S
**Depends on:** After #03

> Found by the slice-03 agent, in its own words: *"The guard validates `intent.gait` but not `intent.x`/`intent.z`,
> so `{type:"intent", x:"not-a-number"}` is accepted by the guard and absorbed downstream exactly as before."*
> That is consistent with #03's scope — but it means the guard's promise ("malformed messages are refused with a
> reason") is narrower than it reads.

## Task

`shared/protocol-guards.ts` should refuse a non-finite number where it declares a number. Today
`intent.x: "not-a-number"` and `intent.z: "not-a-number"` reach `sanitizeIntent` downstream. Extend the existing
per-type check to reject non-finite numeric fields with `bad-field: <path> (expected finite number, got …)`,
matching the vocabulary the guard already uses for `fire.yaw`.

## Asked vs inferred

- **Asked explicitly:** refuse non-finite numerics in guard-declared numeric fields.
- **Inferred:** the guard already has a `bad-field` reason format; reuse it rather than inventing a new one.
  `sanitizeIntent` stays exactly as it is — it is a sanitiser, not a validator, and the point is to stop refusing
  work there.
- **Out of scope:** changing `sanitizeIntent`, changing any handler, changing accepted ranges (a finite
  out-of-range number is not this slice's problem), and any type that has no numeric field.

## Acceptance

1. `bunx tsc --noEmit` exits 0.
2. `tests/protocol-guards.test.ts` gains cases: `{type:"intent", x:"not-a-number"}` → refused `bad-field`;
   `{type:"intent", z:NaN}` → refused; `{type:"intent", x:12, z:400}` → accepted.
3. All existing guard tests still pass (91 at the time of writing).
4. `server/index.ts` is not touched — the guard is the only file that changes.

## Gate

- `types: bunx tsc --noEmit`
- `guards: bun test tests/protocol-guards.test.ts`
- `scope: bash -c '! git diff --name-only HEAD~1 -- server/index.ts | grep -q .'`

## Files

- **May create/modify:** `shared/protocol-guards.ts`, `tests/protocol-guards.test.ts`
- **Must not touch:** `server/index.ts`, `src/**`, `shared/intent.ts`, `package.json`, `.hermes/**`

## Loaded skills

- None required: mechanical oracle, existing test file.

## Decisions for the human

One, minor: should a finite-but-absurd coordinate (e.g. `x: 1e9`) be refused too? Default answer: **no** — range
belongs to gameplay, not to the wire guard. If you want range checks, that is a separate slice with a stated
playfield bound.

---

## Output contract (what the agent must produce)

- Branch `night/04-guard-numeric-fields`, commits as it goes.
- PR body: gate verdict, the new refusal messages verbatim, tokens.
- **No merge.** No push to main. No deploy.
