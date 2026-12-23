# MEMORY — why, not what

Committed on purpose. The git log says what changed; this says why the other option was rejected, what was already
tried, and which trap this environment hides.

**Append-only.** Add lines. Never rewrite or delete one — a memory that can be edited to fit today's story is worse
than no memory, and the run fails when a line disappears.

Sections: **Decisions** (chosen, with the reason), **Dead ends** (tried, failed, do not retry), **Gotchas**
(environment traps), **Open questions** (unresolved, for a human).

## Decisions

- 2026-12-04 · harbor · no merge queue until a gate vetoes something real — building queueing for one branch per
  night would have been infrastructure for a problem that did not exist yet.
- 2026-12-04 · harbor · the gate merges, not the agent: `run` never merges, `merge` merges only gated (and reviewed
  when enabled) work. The earlier invariant "the loop never merges" was written when `run` was the only runner and
  became false the day `watch` shipped.
- 2026-12-04 · harbor · attribution is written to the **worktree config**, not only env: an agent may spawn git
  through something that drops environment variables, and then the commit silently reads as the operator's.
- 2026-12-05 · harbor · agent sandbox binds `~/.hermes`, `~/.cache` (writable) and `~/.bun` (read-only) — **not** all of
  `$HOME`. Binding the whole home is how the first version let an agent edit every other project on the machine.
- 2026-12-05 · harbor · leases: `port:` is verified against the machine, `gpu:`/`container:` are lockfiles that only
  coordinate harbor runs. Declared partial honesty beats a lockfile that implies hardware detection it does not have.
- 2026-12-05 · harbor · `merge --policy reviewed` is the default. A gate can prove "compiles and passes"; only a
  reviewer can say "a maintainer would take this", and a review that does not gate the merge is decorative.
- 2026-12-05 · harbor · `sync` uses ancestry (`merge-base --is-ancestor origin/trunk`), not a forge API: it works with
  GitHub, a bare remote, or no remote at all, and needs no token.
- 2026-12-05 · harbor · two-author slices give the test author the task and boundary but **never** the implementation;
  peer-review the tests with the red run as evidence. A blind author misses the point, a fully-informed one loses
  independence.
- 2026-12-05 · bakon · harbor now keeps MEMORY.md; the harness reads a bounded summary every run
- 2026-12-05 · bakon · the gate prints the newest Open questions from MEMORY.md under the verdict — a green gate is the moment a session stops looking, and the frontier belongs on that screen (issue #4.3)
- 2026-12-05 · bakon · harbor skill is installed in all 16 Hermes profiles and a first-turn pre_llm_call hook injects one reminder line per session — coverage is per-profile skill dirs, not --global (which only reaches the default profile)
- 2026-12-05 · bakon · skill libraries exist because every project re-cloned its skills repo by hand at whatever commit was current — now the source is declared, vendored into .hermes/skills (which run links into worktrees), and pinned with a per-skill digest so sync --check can gate drift
- 2026-12-06 · bakon · goals live in GOAL.md, not in a chat message: composers truncate long goals, files survive compaction, and every run carries a bounded copy plus the standing orders; closing one writes the measurement into MEMORY.md
- 2026-12-06 · bakon · pursue is gate-driven, not judge-driven: a CHECK exiting zero is the only authority on done, because an LLM judge is weaker than the verifier harbor already has (design note: workflow/GOAL-ENGINE.md)
- 2026-12-07 · bakon · review is on by default for any diff touching code: the agent that wrote it is not its reader; docs-only is skipped with the reason logged, and run --no-review / recipe review:false are the only opt-outs
- 2026-12-10 · bakon · goals launched into Hermes kanban (create --goal) rather than re-implemented: harbor keeps GOAL.md as the record, Hermes owns the judge loop and turn budget; pursue stays for command-checked goals
- 2026-12-10 · bakon · code audit method lives in skills/security/code-audit: frame (scope, trust boundaries, properties), inventory attacker-controlled inputs against checks, cheapest prover per property, report as property/repro/impact/fix; research base in research/code-audit-2026-12-07
- 2026-12-10 · bakon · dashboard is read-only by design: it reads evidence/runs/tasks/GOAL/reviews and exposes no mutations, because a merge button in a verification workflow is how the verification stops meaning anything
- 2026-12-10 · bakon · dashboard projects are discovered, not registered: a recipe repo, a ledger repo, or harbor itself; that is why adding a recipe or running one slice makes a project appear, and why a deleted repo still shows its history
- 2026-12-11 · bakon · gate steps can capture numbers and compare goldens, but never carry thresholds: the policy stays in a script under review, the evidence keeps the measurement; salvage exists because a wip branch alone is not enough without a patch outside the worktree
- 2026-12-16 · bakon · per-run agent route is `--agent-model` / `--agent-provider` overlaid on `--profile`, not a cloned Hermes profile: profile is identity (skills, hooks, memory), Hermes `-z -m` / `--provider` is the endpoint for that invocation; a custom base URL is a named `providers:` entry (issue #32)
- 2026-12-16 · bakon · agent-audit method (2025–2026 labs): staged harness frame→inventory→specialised auditors→debate→prove; comments are an attack surface (ALIBI); a cyber-capable auditor is an APT until sandboxed (ToB VM-escape); recipe.example.json lives in the skill, not workflow/recipes/
- 2026-12-14 · bakon · goal achieved: A full, evidence-backed audit of Gerolamo against Dingo (ref-dingo) and the Cardano specifications (cardano-docs), ending in a Dijkstra-era readiness verdict, run as parallel subagent slices. — AUDIT.md committed, gate PASS, 8 slices complete (strictDatum bypass and producer chain selection fixed in b74329c)
- 2026-12-15 · bakon · goal achieved: Close the audit criticals before the first mainnet block (epoch 675, 2026-12-20 21:44Z): (1) the block store validates its index and tail on every read and refuses a second writer (directory lock); (2) the mempool fails closed - no unvalidated admission or forging path; (3) Dijkstra sub-transactions are validated by the SUBLEDGER rules and is_valid=false Dijkstra transactions run the always-run phase-1 rules. — audit criticals closed: storage tail validation+dir lock+recoverTail+hash index (ee2a5df, 0dc52f6, 4d6a8e8, 481ef43), mempool fail-closed (6657a8f), Dijkstra is_valid=false always-run rules (2efff45), SUBLEDGER sub-tx phase-2 (89dbb42), child required datums (311f40f), child metadata binding (d84e9db); gate 4bffc53b5614c2b9, full suite 1658 pass, e2e 9 pass / 1 skip
- 2026-12-16 · bakon · upgrade keeps local commits instead of refusing (issue #34): fast-forward when clean, rebase local commits onto origin/main when the tracked tree is clean, and leave a conflicted rebase in place (never auto-abort) with the exact continue/abort command printed; untracked files survive, only tracked dirt blocks — the recipes directory is protected, so the easiest thing for a user to accumulate on main is local commits that cannot be edited away by a gate
- 2026-12-16 · bakon · recipe `repo` is absolute or relative to harbor's own checkout (`"."` = harbor itself), so harbor.json no longer hard-codes /media/bakon/... — doctor --repo <clone> reports gateOk and the self-gate recipe travels with a clone (issue #35); pickGate/status/verify share recipeRepoPath/recipeMatchesRepo
- 2026-12-23 · bakon · logs are the agent's senses: a step may declare `expect` (regexes the run must have printed) and `log` (the file the program wrote — bytes, lines, digest and last 25 lines in the evidence); a missing/empty log or an unmatched expect fails the step. `expect` alone is one field on an existing step; `init` seeds a `-smoke` recipe from a smoke/boot script; PROMPT.md carries the standing rule so every slice that touches a runtime path names its event

## Dead ends

- 2026-12-03 · harbor · `--no-restore-cwd` on the agent invocation — the gateway rejects it ("Unsupported gateway CLI
  options") and the agent fails instantly. `--in` is the documented mechanism.
- 2026-12-04 · harbor · picking the fast gate by shortest recipe name — `wild-west-boot` (39s) beat
  `wild-west-client` (3s). Replaced by an explicit `primary: true`.
- 2026-12-04 · harbor · `git rev-list --count HEAD..HEAD` as a "did the agent do anything" check — always zero, so a
  correct run reported "the agent produced nothing".
- 2026-12-04 · harbor · scraping `fetch.ts` stdout to decide whether a source was usable — reported `0/1 usable` on a
  successful fetch. Read the `SOURCE`/`STATUS`/`CHARS` header it writes instead.
- 2026-12-05 · harbor · binding all of `$HOME` writable in the agent sandbox so hermes could keep its state — it let
  the agent write to every other repo. Caught by writing to `$HOME` from inside and seeing `home-write=OK`.
- 2026-12-05 · harbor · `protect: ["tests/"]` with tests-first while diffing the guard from trunk — it blocked the
  tests the author legitimately added. The fix was semantic: the implementer's base is the tests commit.

## Gotchas

- 2026-12-05 · harbor · `bun -lc` inherits the login profile; `/home/bakon/.profile` line 29 screams about a missing
  `.deno/env` on every stubbed agent. Filter it out of parsed output, do not "fix" the profile mid-run.
- 2026-12-05 · harbor · `pkill -f "<pattern>"` matches the shell that runs it — it killed the harness twice. Use
  `pgrep -f 'patt[er]n'` or `process_manage`.
- 2026-12-05 · harbor · ImageMagick's built-in SVG renderer drops gradients and whole strokes; it produced a black
  square that still passed a "file exists, non-zero bytes" check. Render with Chromium.
- 2026-12-05 · harbor · importing a module that ends in `process.exit(await main())` runs its CLI. Six modules had that
  shape; `sync.ts` importing `markDone` from `merge.ts` died on "no gate for this repo".
- 2026-12-05 · harbor · `wild_west`'s smoke binds 5173 and 8787 in `vite.config.ts`, so two smoke-bearing gates on
  one machine collide — that is what recipes declare under `ports`/`leases`.
- 2026-12-05 · harbor · the game repo's canonical tree is `.worktrees/play` on `wt/play`, so `merge` (which merges into
  the checked-out branch) refuses. `watch install` preflights exactly this.
- 2026-12-10 · bakon · the dashboard must filter test fixtures: the suite writes evidence/runs/reviews for mkdtemp repos, so raw counts reported fixtures as activity; runs filter /tmp and .hermes paths, reviews require a branch that exists in this checkout

## Open questions

- 2026-12-05 · harbor · the tagline still says "the loop never merges" — true of `run`, false of `watch`. Rewriting it
  means re-cutting the logo, the lockup and the social card.
- 2026-12-05 · harbor · should leases be derived from a hardware probe instead of hand-declared? A declared lease that
  is wrong is worse than none, and the Radiance case (four cards, one container) is the argument for probing.
- 2026-12-05 · harbor · `wild_west` has no remote, so `run` legitimately stops at `passed-local-only`. Decide whether
  that repo gets a remote or a different merge path.
- 2026-12-23 · harbor · the `log` record in the evidence keeps bytes, lines, digest and the last 25 lines — not the log
  file itself. Enough to see how a run ended, not enough to grep a long run after its worktree is gone. Store the file
  next to the evidence when a step declares `log`, or is the tail plus digest the right amount of forever?
