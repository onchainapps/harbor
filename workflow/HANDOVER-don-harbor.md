# HANDOVER — don-harbor, take it from here

Written 2026-12-05 at harbor **v0.23.2** (`24349df`). The session that built 0.2.0 → 0.23.2 hands off to a
dedicated profile. Read this, then `MEMORY.md` at the repo root, then `AGENTS.md`.

---

## 1. What harbor is, in one paragraph

A verification gate (`workflow/src/verify.ts`), a single-shot runner (`run.ts`), and an unattended loop (`watch.ts`).
Generation is cheap; verification is the wall. Everything in the repo follows from that: the gate is the only
pass/fail authority, one slice is one branch is one worktree, and nothing merges without a verdict. Stack is
TypeScript + Bun, zero runtime dependencies, 105 tests, 32 releases.

---

## 2. State you are inheriting

```
v0.23.2 · main == origin/main · 105 tests · tsc clean · 0 open PRs
gate: harbor (typecheck + bun test, ~3s) · doctor: SUPERVISED ONLY for this profile (no deny hook wired)
test bed: wild_west/client/.worktrees/play (a game; 4 slices merged through harbor so far)
```

Shipped this session, in order: `status` · per-repo queues + migrate · `extends`/`primary` · merge queue ·
bwrap (steps, then the agent) · research (`## Research`, then fan-out summarisers) · adversarial `review` ·
`queue migrate` · `sync` (merges it did not perform) · resource `leases` · `watch install` (systemd) ·
`MEMORY.md` (project memory, append-only) · two-author slices (`testsFirst`).

## 3. The one open issue — #4, and it is the good one

**"Gates that cannot be green on an unusable build"** — four gaps, each with a measured example from a real engine
port (Radiance DFly2: ~50 boot cycles in a night).

1. **A speed bar.** The gate passed all night while the build decoded at **25 tok/s vs 63 undrafted**. Harbor can only
   assert exit codes; it needs steps that assert a *measured ratio*. Suggested shape from the issue:
   `{"id":"spec-speed","cmd":"scripts/gate/bench_spec.sh","require":"spec5_toks_per_s >= 1.2 * spec0_toks_per_s"}`.
2. **Probes as first-class steps.** Golden-file comparison with tolerance:
   `{"id":"tap-probe","cmd":"…/tap_dump.sh","golden":"gate/goldens/tap-37-39.bin","tol":"1e-2"}`. Today those dumps were
   ad-hoc scripts rebuilt by every fresh session.
3. **Surface "Open questions" in the gate output.** `MEMORY.md`'s Open questions section is the frontier; the gate is
   the one screen a session always looks at. Print the 2–3 newest next to PASS/FAIL. **Smallest and highest value —
   start here.** It also proves the memory feature earns its place.
4. **Golden-input unit tests** for graph/dataflow work — an advocacy item, arguably a testing-pattern doc rather than
   a harbor feature. Read it as "help me make the cheap test possible", not "build me a framework".

My read: (3) is a half-day and unblocks the rest; (1) is the interesting design — a `require` expression language is a
trap, so implement it as *a step that exits non-zero* plus documented golden numbers in the recipe, and refuse to
store thresholds anywhere a `protect` path does not cover.

## 4. Known open questions (also in `MEMORY.md`)

- **The tagline** still says "the loop never merges" — true of `run`, false of `watch`. Fixing it means re-cutting
  the logo, lockup and social card in `assets/`.
- **Leases are declared, not probed.** `port:` is verified against the machine; `gpu:`/`container:` are advisory
  lockfiles. Issue #4's hardware cases argue for probing.
- **`wild_west` has no remote**, so `run` stops at `passed-local-only`. Either it gets a remote or a different
  landing path.
- **`watch` cannot merge in a worktree-shaped repo** (the game's canonical tree is `.worktrees/play`). `watch install`
  preflights and refuses; the fix is teaching `merge` to operate on the trunk from a side worktree.

## 5. How to work here

```bash
export PATH="$HOME/.bun/bin:$PATH"
cd ~/agentic-development && git status            # must be clean before you touch anything
harbor gate harbor                                # baseline before your first edit
bun test && bunx tsc --noEmit                     # what that gate runs
```

Then: slice → branch → gate → PR. `tasks/` in this repo is empty by design (queues live in the repo they describe);
work for harbor itself starts as a GitHub issue, not a task card.

Two rules that will save you a morning:

- **Never edit a recipe, `AGENTS.md` or `POINTERS.md` without `--allow-protected` and a human's approval.** The guard
  will block you and that is correct.
- **Append to `MEMORY.md`, never rewrite it.** A run that removes a line fails with `memory-rewritten` even when the
  gate is green.

## 6. What is deliberately not built

Merge queue concurrency (one branch at a time is enough at this volume) · per-repo ledger files (`--repo` filters the
global one) · a `requires`/expression language for gate assertions · Windows/macOS support (bwrap and the recipes
assume Linux).
