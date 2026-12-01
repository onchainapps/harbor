# Options: the six factory families, and what Hermes already gives you

Companion to `research/2026-12-01-ai-software-factories/REPORT.md`.
Question this file answers: *if I pick family N, which parts are already in Hermes and which do I have to build?*

Verified against the live install on 2026-12-01: `hermes 0.23.5+729.g3262199`, gateway active,
14 profiles, 6 kanban boards (one with 245 done), `.hermes/hooks/` empty.

---

## 0. The headline

Hermes ships five of the six primitives a factory needs, and they are the expensive ones:

| Primitive | Hermes surface | State |
|---|---|---|
| Loop driver (schedule, retries, durable notepad) | `hermes cron` | shipped, in use |
| Task board with dependencies + atomic claim | `hermes kanban` | shipped, 6 boards in use |
| Worker spawner with per-task profile + workspace | `hermes kanban dispatch` / `daemon` | shipped |
| Parallel workers → verifier → synthesizer graph | `hermes kanban swarm` | shipped |
| Isolation by git worktree | `hermes worktree`, `--worktree` | shipped |
| Build/test/start verifier | `hermes verify` | shipped |
| Second-opinion model (cross-model review) | `consult-reference` plugin, `hermes moa` | shipped, enabled |
| Always-on + notifications | `hermes gateway` (systemd, active), `hermes send` | shipped |
| Emergency stop | `hermes pause` / `resume` | shipped |
| Tool authorization | `hermes approvals` (allowlist mining), `--safe-mode`, `--yolo` | shipped |

What Hermes does **not** ship, and what you therefore write yourself:

1. A **diff-scope judge** ("did the change stay inside the ticket?") — the Spotify ~25%-veto piece.
2. A **merge queue** (Bors-style bisect) — nothing in Hermes pushes or merges for you.
3. **Scenarios / holdout evals** outside the repo — `verify` runs build/test/start, not behavioural scenarios.
4. A **token/cost governor per task** — `dispatch --failure-limit` blocks on failures, not on spend.
5. **Adversarial review topology** as a first-class object — you compose it from `swarm --verifier` plus the
   consult plugin, rather than configuring "review policy."

That list is the actual project. Everything above it is already done.

### Caveat about this profile

`~/.hermes/config.yaml` → `agent.disabled_toolsets` disables `delegation`, `kanban`, `cronjob`, `coding`,
`web`, `search`, `skills`, `todo`, `memory`, `project` **as tools for this desktop session**. The CLIs work
fine from `terminal`; the agent-facing tools don't exist here. Enabling any of them is a config edit, not a
build.

---

## 1. Family 1 — Loop + harness (Ralph-shaped)

**What it consists of**
- One prompt/spec file and one queue (issues, task file, JSON list).
- A driver: pick → implement → validate → commit → **discard context** → repeat.
- State on disk: git history, progress log, task state, `AGENTS.md`.
- A kill switch: max iterations, max time, max spend.
- The agent is allowed to open a PR and forbidden to merge, enforced at the permission layer.

**Hermes mapping**

| Piece | Hermes |
|---|---|
| Driver + schedule | `hermes cron create` (`--schedule`, `tick` for systemd) |
| State between runs | `hermes cron notepad` — durable KV, survives runs |
| Failure handling | `hermes cron incidents`, `runs`, `--failure-limit` semantics |
| Kill switch | `hermes cron cancel` + `hermes pause` (global) |
| Fresh context each pass | `hermes -z "<prompt>"` one-shot, or `--resume` off |
| Queue | GitHub labels, `tasks.json`, or a kanban board |
| Isolation | `hermes --worktree` |
| Not merge | `--safe-mode` / deny via approvals; today: explicit instruction + no `gh pr merge` |

**Gap to build:** the permission enforcement. Today "never merges" is a prompt line; Vanhee's version denies
`gh pr merge`, `git push origin main`, `npm publish`, `Read(~/.ssh/**)` at the tool layer. In Hermes that's
an approvals/allowlist job (`hermes approvals`) plus a deny rule, not a prompt.

**Effort:** half a day. This is the cheapest thing that works.

---

## 2. Family 2 — In-repo agent team

**What it consists of**
- Specialists defined as files in the repo (lead, implementer, reviewer, tester).
- A shared task list with statuses and dependencies; file ownership so two agents never touch one file.
- A dedicated reviewer agent, 1 per 3–4 builders, triggered on task completion.
- Repo files as memory: `AGENTS.md` / `CLAUDE.md` (human-written, short, a map not an encyclopedia).

**Hermes mapping**

| Piece | Hermes |
|---|---|
| Specialists | `hermes skills` (one skill per role) + separate profiles |
| Shared task list + deps | `hermes kanban create/link/claim/complete` |
| Execution in isolated workspace | `dispatch` spawns the assigned profile in its own workspace |
| Reviewer teammate | second profile holding only review skills; `kanban request-review` moves the card |
| Peer messaging | `kanban comment` (the card is the channel) |
| Compound learning | skill files + `cron notepad`; write the lesson back as a skill edit |

**Gap to build:** file ownership is social, not enforced. Enforce it with a pre-tool hook or by scoping each
profile to a directory.

**Effort:** 1–2 days. Fits the existing 14-profile layout best.

---

## 3. Family 3 — Local orchestrator fleet

**What it consists of**
- A coordinator with workspace-level context (Mayor).
- Durable work units: a ledger/issue store the workers read (beads), not conversation.
- Ephemeral workers with persistent identity.
- A watchdog chain: per-rig health, cross-rig patrol, escalation severity.
- A **merge queue** — workers never push to main; a bisecting queue merges the green ones.
- Capacity governor so the fleet doesn't melt the API.

**Hermes mapping**

| Piece | Hermes |
|---|---|
| Coordinator | a "lead" profile + `kanban boards` per project |
| Durable ledger | `kanban.db` (SQLite, dependencies, comments, attachments) |
| Ephemeral workers | `kanban dispatch` per tick; `heartbeat`, `runs` |
| Capacity governor | `dispatch --max N` |
| Failure watchdog | `dispatch --failure-limit` → auto-block; `kanban diagnostics`, `diag` |
| Health view | `kanban watch`, `kanban tail` |
| Escalation | `kanban block` + `notify-subscribe` → `hermes send` |
| Merge queue | **missing** — needs `gh` + a cron tick + bisect logic |

**Gap to build:** the Refinery. This is the one piece of family 3 that has no Hermes equivalent, and per the
research it's the piece that makes 20+ agents survivable. Without it you get 20 open PRs and one human.

**Effort:** 3–5 days including the merge queue. Only worth it after family 1 or 2 has a real verifier.

---

## 4. Family 4 — Enterprise pipeline (queue → gates → merge)

**What it consists of**
- Intake that *refuses* work: actionability score, size ceiling, dedup check that fails closed.
- Disposable environment per task, pre-warmed.
- A shared tool layer (one MCP surface for every agent: tests, telemetry, flags, docs).
- Three-stage verification: deterministic → LLM judge (scope) → CI.
- A merge gate tiered by blast radius, with attribution trailers.

**Hermes mapping**

| Piece | Hermes |
|---|---|
| Intake | `kanban create` + `specify` + `decompose`; a triage profile that can say no |
| Environment | `--worktree` per task (cheap) or a sandbox per profile |
| Tool layer | `mcp_servers` in config — one block serves every profile |
| Deterministic gate | `hermes verify` (bootstrap→build→test→start→readiness→teardown) + `.hermes/environment.json` |
| LLM judge | **build it**: a verifier profile + a skill with an explicit rubric |
| CI gate | existing GitHub Actions |
| Merge gate | `gh` + `kanban request-review` + human |
| Attribution | commit trailer convention (`Assisted-by:`), enforced in the reviewer skill |

**Gap to build:** the scope judge and the intake filter that refuses. Everything else is wiring.

**Effort:** 1 week for a single repo, and it's the version with published numbers behind it (Stripe/Spotify/
Shopify/Ramp all converge on exactly this shape).

---

## 5. Family 5 — Non-interactive / dark factory

**What it consists of**
- No human reads code. Enforced socially, not technically.
- **Scenarios** kept outside the repo (holdout), not tests inside it.
- A **satisfaction** metric: fraction of trajectories through all scenarios that likely satisfy the user.
- Behavioural twins of third-party services, so scenarios run at volume without rate limits.
- An LLM judge doing what tests can't.

**Hermes mapping**

| Piece | Hermes |
|---|---|
| Scenario store | `verification_evidence.db` exists but is internal; realistically a `scenarios/` dir + runner |
| Satisfaction scoring | **build it** — judge profile + rubric + aggregate |
| Service twins | none — bring your own (that's StrongDM's Digital Twin Universe) |
| No-review execution | `--yolo` exists. Research says don't, on brownfield |

**Gap to build:** most of it. And the research is unambiguous that the public evidence for dark on brownfield
is zero, while the evidence for "quiet, late" failure is one documented 4-month trial.

**Effort:** weeks, and it's the option with the worst risk/evidence ratio. Park it.

---

## 6. Family 6 — Cloud async delegation

**What it consists of**
- Task in → isolated VM → PR out. One task per environment.
- No dashboard, no fleet; the vendor owns the harness.

**Hermes mapping**

| Piece | Hermes |
|---|---|
| The delegation itself | `hermes send` / gateway trigger, or just the vendor CLI |
| Tracking | kanban card mirrors the vendor's task state |
| Value | drains backlog while you sleep; zero build cost |

**Gap to build:** none. This is the "buy" option, and it's a legitimate first step — it's how most teams meet
the merge-gate problem in the first place.

---

## 7. Recommendation: three molds, in order

**Mold A — "Night Shift"** (family 1, family 4 intake)
`cron` runs one bounded queue pass nightly against a repo branch; `verify` is the gate; the job writes to its
`notepad` and stops on `incidents`; a PR appears in the morning; you merge. Deny `gh pr merge` at the
approval layer.
*Half a day. Evidence: 82 PRs / 74 merged / loop merged zero.*

**Mold B — "Review Board"** (family 2)
One kanban board per repo, one card per change, a builder profile and a reviewer profile, `request-review`
between them, `verify` before the card can leave review, consult-reference as the adversarial second model
when the reviewer and builder disagree.
*1–2 days. Fits the 14-profile layout you already have.*

**Mold C — "Refinery"** (family 3, gated on A or B being real)
`dispatch --max 3`, `--failure-limit 2`, plus the missing merge queue: a cron tick that rebases each green PR
onto main, runs `verify`, merges on success, bisects on failure.
*3–5 days. Do not start here.*

The order is forced by the research: **verifier → harness → never-merge → intake → reviewer → scale.** Every
published account built gates before fleet; every account that skipped to volume wrote a post-mortem about
Fridays spent deleting AI slop.

---

## 8. Decisions this file does not make

1. Which repo goes first. (Answer changes everything about the verifier.)
2. Whether the reviewer is a separate profile or a skill in the same profile. (Separate = real isolation,
   more tokens.)
3. Whether `verify` is the gate or a wrapper script is. (`verify` runs your recipe; it does not judge scope.)
4. Budget per task. Nothing in Hermes enforces spend today; a hook around `cron`/`dispatch` would.
