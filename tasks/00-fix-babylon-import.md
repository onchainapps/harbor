# 00-fix-babylon-import — one bad import breaks the dev build

**Status:** ready
**Size:** S
**Depends on:** none

## Task

`src/main.ts:1123` does `await import("@babylonjs/core/index")` inside the `window.__WILDW_COWBOY__`
debug hook. Vite's esbuild dep-scanner cannot resolve the `/index` subpath, so the dev server fails to
pre-bundle it and `bun run smoke` dies. Every other module in the repo already imports `@babylonjs/core`
without the subpath.

Change that one specifier. Nothing else.

## Asked vs inferred

- **Asked explicitly:** make `bun run smoke` get past dependency scanning.
- **Inferred:** the correct specifier is `@babylonjs/core`, matching the 20+ existing imports; the SDK exposes
  `SceneLoader` from the package root.
- **Out of scope:** refactoring the debug hook, removing the hook, touching any other import, the vite config,
  `optimizeDeps`, or `package.json`.

## Acceptance

1. `bunx tsc --noEmit` exits 0.
2. `grep -rn '@babylonjs/core/index' src/ shared/` returns nothing.
3. `bun run smoke` gets past dependency scanning. **Run it at most once, with `timeout 90`.** It will likely
   time out later waiting on the page (headless has no stable WebGL); that is expected and out of scope — record
   where it stopped and stop. **Do not retry it, do not debug it, do not touch anything it implicates.**

## Files

- **May create/modify:** `src/main.ts` (one import specifier, one line)
- **Must not touch:** everything else, especially `vite.config.ts`, `package.json`, `.hermes/**`

## Loaded skills

- None required. This slice is a one-line mechanical fix with a mechanical oracle.
- Not loading `gauntlet-loop` / `visual-verification-gate`: nothing rendered changes, and the acceptance is
  grep-able.

## Decisions for the human

None. If `@babylonjs/core` does not export `SceneLoader`, stop and report — do not invent a subpath.

---

## Output contract (what the agent must produce)

- Branch `night/00-fix-babylon-import`, one commit.
- PR body: gate verdict, diff size, and the exact line smoke now stops at (or "smoke passes").
- **No merge.** No push to main. No deploy.
