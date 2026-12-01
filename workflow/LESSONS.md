# Lessons — measured, from real runs

Each entry: what happened, what it cost, the rule that follows. Append, never rewrite.

---

## L1 · 2026-12-01 · A sweep ate the canonical tree

**What happened.** `hermes worktree prune` on `wild_west/client` ran 46 actions and removed `.worktrees/play`,
the tree the repo's own `DO_NOT_PLAY_HERE.txt` names as the game. Reason logged: `sweep: unpushed commits` —
exactly the signature of a working tree, which is what a canonical tree is.

**What it cost.** ~15 minutes and a scare. Nothing was lost: prune archived the tree to
`refs/hermes/archive/play` before removal, and `hermes worktree restore play` recreated it in seconds
(branch `wt/play`, HEAD `834a568`, clean status). `node_modules` is not archived, so a reinstall was needed:
`bun install --frozen-lockfile`, 2.7s, 48 packages, lockfile untouched.

**The rule.** Name the canonical tree before you sweep. Prune is correct to be aggressive; the caller is
responsible for ordering. Recovery exists, but relying on it is how a small cleanup becomes an afternoon of
doubt.

**Where it lives permanently.** `AGENTS.md` §4, steps 1–2 — landed 2026-12-01 with Mike's approval. The order
in §4 is now *name the tree, then reclaim*, and it says why.

---

## L2 · 2026-12-01 · A gate that passes in 8.5 minutes is not a gate

**What happened.** `wild-west-client` recipe (typecheck + `vite build`) returned PASS. Timing split:
typecheck 15.6s, bundle **509.7s**.

**Why.** 45 MB dist, `sourcemap: true` in `vite.config.ts`, Babylon core + Havok, no build cache.

**What it cost.** Nothing yet — caught before a loop existed. It would have cost everything: at 8.5 min per
verification, a six-slice night is 51 minutes of pure gate time, and a human will start skipping it.

**The rule.** The loop gate is the *fast* deterministic subset. Split the recipe:

| Recipe | Steps | Time | When |
|---|---|---|---|
| `wild-west-client` | typecheck | 16.4s | every slice |
| `wild-west-client-bundle` | typecheck + bundle | ~525s | pre-merge / nightly |
| `bun run smoke:webgl` | headed GPU | minutes | manual, before any visual merge |

**Open optimisation, and it is human work, not loop work:** `sourcemap: true` is unconditional in
`vite.config.ts`. Gating it behind an env var is probably the single largest build-time win available, but it
touches build config, so it belongs to a human with a merge gate.

---

## L3 · 2026-12-01 · The deny list already existed

**What happened.** Before writing any policy, the game repo was found to already contain
`.hermes/hooks/block-destructive-git.mjs` with its own test file, plus 9 in-repo skills including
`task-kickoff-brief`, `gauntlet-loop` and `visual-verification-gate`.

**The rule.** Audit for existing gates before building one. A second deny list is a second thing to keep in
sync, and the drift shows up as an agent that is blocked in one harness and not another.
