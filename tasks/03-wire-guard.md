# 03-wire-guard — call the inbound guard at the server's message handler

**Status:** ready
**Size:** S
**Depends on:** After #01

> The guard from #01 is dead code until something calls it. This slice makes the last three merges
> load-bearing: one call site, in `server/index.ts`, where every inbound message already gets parsed.
> Operator says wire it in — `server/index.ts` is normally another owner's file, so keep the diff to the
> handler region and touch nothing else in it.

## Task

At `server/index.ts:614-619` the ws `message()` handler does an ad-hoc `JSON.parse` inside a `try/catch`, then a
hand-written `!parsed || typeof parsed !== "object" || Array.isArray(parsed)` check, and then dispatches on
`parsed.type` with no validation at all. Replace that preamble with `guardInboundMessage(message)` from
`shared/protocol-guards.ts`, log the reason when it refuses, and return — valid messages must behave exactly as
they do now.

## Asked vs inferred

- **Asked explicitly:** call the guard at the handler.
- **Inferred:** the guard is the *only* new validation layer; per-type handler logic stays untouched, including
  the loose field reads (`yaw`, `x`, `z`, `lot`, `kind`, `tool`, `text`, `dest`, `keybinds`, `characterId`,
  `pins`) which the handler already tolerates.
- **Out of scope:** changing any per-type branch, the wire format, `zone.*`, `profile.*`, the HUD, the guard's
  rules themselves, or anything else in `server/index.ts` outside the preamble.

## Acceptance

1. `bunx tsc --noEmit` exits 0.
2. `guardInboundMessage(message)` is called in the ws message handler and a refusal returns before any dispatch.
3. `tests/protocol-guards.test.ts` still passes (91 tests) — the guard's rules are unchanged.
4. `bun run smoke` passes: a refused message must not break boot or the zone handshake.
5. The ad-hoc parse block is gone: no `JSON.parse(message)` remains in the handler.

## Gate

- `types: bunx tsc --noEmit`
- `guards: bun test tests/protocol-guards.test.ts`
- `wiring: grep -q 'guardInboundMessage(message)' server/index.ts`
- `no-adhoc: bash -c '! grep -n "JSON.parse(message)" server/index.ts'`

## Files

- **May create/modify:** `server/index.ts` (the ws message handler preamble only)
- **Must not touch:** `shared/protocol-guards.ts` (its rules are settled), `src/**`, `assets/**`,
  `package.json`, `vite.config.ts`, `.hermes/**`, any other handler in `server/index.ts`

## Loaded skills

- None required: one call site, mechanical oracle.

## Decisions for the human

None. If the guard's message type cannot be narrowed enough for the existing loose field reads, cast at the call
site (`as typeof parsed`) rather than changing the guard or the branches — report it, do not redesign either.

---

## Output contract (what the agent must produce)

- Branch `night/03-wire-guard`, commits as it goes.
- PR body: gate verdict, the exact diff region, tokens, and confirmation that the guard was not modified.
- **No merge.** No push to main. No deploy.
