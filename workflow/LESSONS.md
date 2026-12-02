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

---

## L4 · 2026-12-01 · A worktree is born without the repo's agent config

**What happened.** First live `harbor run` on `wild_west`. The recipe asked for
`skills: ["task-kickoff-brief"]`, and the agent turn died instantly:
`→ agent: hermes -z <prompt> --in <worktree> skills task-kickoff-brief` → `Error: unknown_skill`.

**Why.** `client/.hermes/` (9 skills + the deny hook) is **untracked**, so a fresh worktree has none of it. And
`--skills` resolves profile/hub skills, not repo-local ones — those are only discovered from the cwd.

**What it cost.** One wasted agent invocation (87 seconds), and it would have produced a worktree running with
no deny hook at all — the exact "loop runs naked" failure.

**The rule.** Two parts, both shipped: (1) `run.ts` links the source repo's `.hermes` into the worktree when it
exists, and (2) it preflights every recipe skill — repo-local, profile, or missing — and refuses to start the
agent on `missing`. **The real fix is tracking `.hermes/skills` and `.hermes/hooks` in git**, which is also what
makes handover portable.

---

## L5 · 2026-12-01 · `HEAD..HEAD` is always zero commits

**What happened.** Second live run did the work correctly — one-line fix, clean commit `e5ab2f9`, a PR body with
the gate verdict and smoke status — and `run.ts` still reported
`! the branch has no commits — the agent produced nothing · STOPPED — no-work`.

**Why.** The default `--base` is `HEAD`, a *moving label*. The post-run check ran
`git rev-list --count HEAD..HEAD`, which is 0 by definition. The run's own work looked like its absence.

**What it cost.** ~11 minutes of agent time reported as a failure, one wrong ledger row, and a false
"the agent produced nothing" that would have taught us to distrust a working loop.

**The rule.** Resolve the base to a **SHA** before creating the worktree and compare against that. Never diff
against a symbolic ref you chose as a default. Verified after the fix: `rev-list --count 834a568..HEAD = 1`.

---

## L6 · 2026-12-01 · The agent chased a gate step the slice had ruled out of scope

**What happened.** Slice 00 acceptance said smoke "may fail later for an unrelated reason — record where it
stops, do not chase it". The agent ran `bun run smoke`, which spawned Vite and Playwright, and spent **~11
minutes** on it before producing the right answer anyway.

**Why.** Prose instructions to *not* do something are weaker than a bound. "Do not chase it" has no failure
signal; `timeout 90` does.

**The rule.** Every acceptance criterion that runs a slow or flaky command carries a **time budget and a retry
count** in the criterion itself. Slice 00 now reads: "run it at most once, with `timeout 90` … do not retry, do
not debug it."

---

## L7 · 2026-12-01 · A gate step that needs credentials is not a gate step

**What happened.** `bun run smoke` failed at `waitForFunction(__WILDW_HARNESS__.ready)`. Two probes, same
chromium flags as the smoke driver:

| Setup | Result |
|---|---|
| vite only | `ws://127.0.0.1:8787/zone` → **ERR_CONNECTION_REFUSED**, `world load failed: ws error` |
| vite + zone (`/health` ok, 64 actors) | `ws://…/zone` → **HTTP Authentication failed; no valid credentials available** |
| environment | `webgl2: true`, `webgpu: true`, Babylon 9.22.1 WebGL2, 3 canvases |

`server/index.ts:539` requires `?ticket=<hmac>&character=<id>` on the `/zone` upgrade and verifies it. The smoke
driver connects without one. `session.connect()` throws, `main.ts` rethrows, `installHarness()` never runs, so
the harness global never exists and smoke waits 30 seconds for something that was never going to appear.

**What it cost.** ~11 minutes of agent time on the previous run, spent "chasing smoke" — the agent was chasing a
test that cannot pass, and the slice had told it to stop. Correct conclusion from the wrong evidence.

**The rule.** A gate step must be runnable with **zero credentials and zero manual setup** on a clean checkout.
If it needs a token, an account, or a server started by hand, it is an integration harness, not a gate — and it
belongs behind `timeout` with an explicit "expected to fail" note, never in the acceptance criteria of a slice
that has nothing to do with auth.

---

## L8 · 2026-12-02 · The gate passed and the slice was not done

**What happened.** Slice 02 ran to its 90-turn cap. `harbor gate` returned **PASS** (`75a71a26`, then
`b933cd7d`) — while `bun run smoke`, the slice's actual acceptance criterion, still failed with a 30s
`waitForFunction` timeout. The gate is typecheck-only, so "it types" was green while "it works" was red.

**Why.** A recipe gate is the *floor*, not the acceptance. Slice acceptance can name things the gate does not
run — and the runner reports the gate verdict, not the slice's.

**What it cost.** Nothing this time, because the failure was read by hand. It would cost a bad merge the first
time nobody looks.

**The rule.** Two parts: (1) any acceptance criterion that matters belongs **in the recipe**, not only in prose;
(2) the runner must not print `DONE — passed the gate` without naming which acceptance criteria it did **not**
verify. Until (2) exists, read the PR body, not the exit code.

**The real root cause underneath it**, worth keeping: boot in headless took **36.6s (webgl2) / 39.7s (webgpu)**
against a **30s** ceiling. A timeout tuned as a hang detector became a correctness claim. Budgets get measured
and env-overridable (`SMOKE_BOOT_MS`), never guessed.

---

## L9 · 2026-12-02 · Every commit had the same author, so "who wrote this" had no answer

**What happened.** `git log` in `wild_west` showed 788 lines of protocol guards, a server wiring, a smoke fix —
all authored `bakon`. Three of those commits came from `wildw_client`, two from a runner auto-commit, one from
me fixing a boot budget by hand. Indistinguishable. The operator asked the obvious question: *are you building
harbor or the game?* The repo could not answer it.

**Why.** Agents run as the same OS user with the same git config. Author identity was inherited, not assigned.

**The rule.** A run assigns identity: `GIT_AUTHOR_NAME`/`GIT_COMMITTER_NAME` = profile (`wildw_client
@agent.local`), and the runner's own tidying commits are authored `harbor-runner`. Attribution is not politeness;
it is the only way to audit which parts of a codebase no human has read yet. Shipped in `513c685`.

**Follow-up, 2026-12-02 — env was not enough.** A live unattended cycle produced commits authored by the repo's
own `user.name` (`t`), while a stubbed agent in the same harness was attributed correctly. Environment variables
are inherited by whoever spawns git, and an agent may spawn it through something that does not pass them on. The
identity is now also written to the **worktree's own config** (`extensions.worktreeConfig` + `git config
--worktree`), which survives env sanitisation and leaves the repo's shared config untouched. Verified with a stub
that strips `GIT_AUTHOR_*` / `GIT_COMMITTER_*` before committing: the commit still reads
`wildw_client <wildw_client@agent.local>`, and the repo's `user.name` is still the operator's.
