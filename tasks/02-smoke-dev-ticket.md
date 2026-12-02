# 02-smoke-dev-ticket — smoke cannot connect: the zone now requires a ticket

**Status:** ready
**Size:** M
**Depends on:** none

## Task

`bun run smoke` times out at `page.waitForFunction(() => window.__WILDW_HARNESS__?.ready === true)`.
Measured cause (not inferred): the `/zone` websocket upgrade returns **401 HTTP Authentication failed**,
because `server/index.ts:539` now requires `?ticket=<hmac>&character=<id>` and verifies it with
`verifyTicket(accounts, ticket, characterId, now)`.

Without the socket, `session.connect()` throws → `main.ts` catch → rethrow → `installHarness()` never runs →
the harness global never exists → smoke waits 30s and dies. The game is **not** proven broken; it is proven
unreachable from the test.

Make the smoke path able to authenticate in a way that cannot exist in production.

## Measured evidence (2026-12-01, headless chromium, same flags as run-smoke.ts)

```
webgl2: true   webgpu: true   Babylon 9.22.1 - WebGL2   canvases: 3
zone /health: {"ok":true,"tick":1199,"actors":64,"clients":0}
console: WebSocket connection to 'ws://127.0.0.1:8787/zone' failed:
         HTTP Authentication failed; no valid credentials available
console: [wildw] world load failed Error: ws error  (src/net/session.ts:98)
```

Environment is fine. The only blocker is credentials.

## Acceptance

1. `bunx tsc --noEmit` exits 0.
2. `timeout 180 bun run smoke` exits **0** with `"pass": true` in its JSON summary, on a clean checkout of the
   canonical branch, with no manual server started first.
3. The production path is unchanged: a `/zone` upgrade **without** a ticket still returns 401 (assert it, do not
   assume it). If the fix mints a ticket, it must be gated on an explicit non-production condition, and that
   condition must be visible in the diff.

## Files

- **May create/modify:** `tests/run-smoke.ts`, `server/ticket.ts`, `server/index.ts` (one clearly-gated branch),
  `tests/smoke-auth.test.ts` (new)
- **Must not touch:** `src/net/session.ts` auth logic, `vite.config.ts`, `package.json`, `.hermes/**`,
  any file under `src/render*` or `src/scene*`

## Loaded skills

- `task-kickoff-brief`: restate before the first edit.
- Not loading `gauntlet-loop`: mechanical oracle (`smoke` exits 0), no visual judgement needed.
- Not loading `visual-verification-gate`: the proof is smoke's own JSON summary plus a 401 assertion.

## Decisions for the human

**DECIDED 2026-12-01 — option A: mint a real ticket through the normal account path.**
No test-only flag, no auth bypass, nothing that has to be remembered before a deploy. If smoke needs an account
and a character, the smoke driver seeds them the same way a player would, through whatever the normal path is.

Consequences the implementation must respect:

1. `server/index.ts` auth logic stays **unchanged** — if you find yourself adding a branch to the upgrade handler,
   you have taken option B by accident. Stop.
2. Whatever creates the account/character must be idempotent: smoke runs many times a day and must not leak rows.
3. The ticket must expire like any other ticket. Do not mint one with an infinite lifetime for convenience.
4. If seeding is impossible without touching production auth, **stop and report** — do not improvise a bypass.

---

## Output contract (what the agent must produce)

- Branch `night/02-smoke-dev-ticket`, commits as it goes.
- PR body: gate verdict, the exact smoke JSON, the 401-still-401 assertion, and which option was chosen.
- **No merge.** No push to main. No deploy.
