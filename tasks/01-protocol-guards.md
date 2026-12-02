# 01-protocol-guards — runtime guards on inbound protocol messages

**Status:** ready
**Size:** M
**Depends on:** none

> **Resumed 2026-12-02.** The first run committed `shared/protocol-guards.ts` and
> `tests/protocol-guards.test.ts` but did it in the *wrong checkout* (`client/`, a leftover tree — the profile
> restored its cwd). Those commits are cherry-picked onto `night/01-protocol-guards` here. The suite runs
> **50 pass / 1 fail**: the guard knows 10 of the 28 message types the server dispatches. Finish the coverage.

## Task

Inbound messages from the client are trusted shape-wise. Add a narrow guard where the server parses a message
off the wire, so a malformed or unknown `type` is rejected with a logged reason instead of reaching a handler
that assumes fields exist. Pure functions only — no rendering, no scene graph, no assets.

## Asked vs inferred

- **Asked explicitly:** reject malformed inbound protocol messages with a reason.
- **Inferred:** the guard lives next to the shared protocol definitions so client and server agree; existing
  message types are unchanged. This is a refusal layer, not a schema migration.
- **Out of scope:** changing the wire format, adding message types, anything under `src/render*`, `src/scene*`,
  `assets/`, or the HUD.

## Acceptance

1. `bunx tsc --noEmit` exits 0.
2. A new `tests/protocol-guards.test.ts` covers: valid message passes, unknown `type` is rejected with a reason,
   missing required field is rejected, and the guard returns rather than throws.
3. **Coverage is complete:** every type the server dispatches on (`grep 'parsed.type ===' server/index.ts`, 28 at
   the time of writing) appears in `INBOUND_TYPES`, and the guard adds none the server cannot route.
4. No existing test regresses: `bun test` still passes.

## Gate

- `types: bunx tsc --noEmit`
- `guards: bun test tests/protocol-guards.test.ts`

## Files

- **May create/modify:** `shared/protocol*`, `src/net/guards*.ts`, `tests/protocol-guards.test.ts`
- **Must not touch:** `package.json`, `vite.config.ts`, `.hermes/**`, `src/render*`, `src/scene*`, `assets/**`

## Loaded skills

- `task-kickoff-brief`: restate the task before the first edit.
- Not loading `gauntlet-loop`: this slice has a mechanical oracle (types + tests); adversarial critics add cost
  without adding signal here.
- Not loading `visual-verification-gate`: nothing rendered is touched. If that changes, the slice was scoped
  wrong — stop and re-scope instead of widening it.

## Decisions for the human

None open. If the guard needs a decision about which fields are *optional*, stop and ask rather than guessing the
wire contract.

---

## Output contract (what the agent must produce)

- Branch `night/01-protocol-guards`, commits as it goes (never one giant commit at the end).
- A PR body containing: the verified gate verdict, the diff size, tokens spent, and any rejected approaches.
- **No merge.** No push to main. No deploy.
- If blocked: push the branch, comment with one question and a recommended answer, label `needs-decision`, stop.
