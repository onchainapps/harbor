# POINTERS.md — external skills, tools, and what we do about them

The workflow is small on purpose. Most capability should come from elsewhere, and pretending otherwise is how
these systems rot into re-implementations.

Every external thing gets one of four verdicts:

| Verdict | Meaning |
|---|---|
| **DEPEND** | Required or strongly preferred. If absent, we do not silently degrade — we say so and stop. |
| **ADAPT** | Useful, but we consume it through a thin shim so it can be swapped. |
| **REFERENCE** | Optional quality booster. Absence is fine. |
| **REPLACE** | We deliberately do it ourselves, for a stated reason. |

Resolution rule: **`install.ts` checks each DEPEND entry and prints what is missing.** A run never assumes a
skill is loaded. This is the single most common silent failure in agent workflows — an agent that behaves as
if it read a skill it never loaded.

---

## Behaviour skills (what the agent does while writing code)

| Thing | Source | Verdict | Why |
|---|---|---|---|
| **ponytail** (+ `ponytail-audit`, `ponytail-debt`, `ponytail-review`) | `dietrichgebert/ponytail` — "the lazy senior dev": one line, it works. Reported −53% code, −26% cost, +test coverage on risky logic | **REFERENCE** | Orthogonal to us. We decide *whether* work runs and *whether it passed*; ponytail decides *how much code it takes*. They compose cleanly and our loop is measurably cheaper with it. Load it for implementation slices; skip it for migration slices where breadth is the point. |
| `task-kickoff-brief` | `wild_west/client/.hermes/skills/` | **DEPEND** for that repo, otherwise REFERENCE | Restate-before-edit. Our `slice.md` template is derived from it; don't run both formats at once. |
| `gauntlet-loop` | same | **DEPEND** for that repo | Adversarial review with lensed critics. Our machinery schedules a *slice*; the gauntlet decides a slice is *good* when correctness is visual. |
| `visual-verification-gate` | same | **DEPEND** for that repo | Headed proof. Our `verify.ts` runs commands; this defines what a visual claim requires. |
| `never-break-the-shared-tree` | same | **ADAPT** | Absorbed into invariant #3 (one slice, one worktree). Keep the skill; do not duplicate the rule in three places. |
| `harsh-critic`, `animation-quality-gate`, `reference-look-calibration`, `dev-lab-authoring`, `tripo-to-mixamo` | same | **REFERENCE** | Domain gates. Loaded per slice, never globally. |
| `block-destructive-git.mjs` | `wild_west/client/.hermes/hooks/` | **DEPEND** | Our deny list. We do not write a second one. If the hook is missing, `install.ts` refuses to arm the loop. |
| **Selûne** (Charles Hoskinson, Apache-2.0) | `github.com/CharlesHoskinson/selune` | **REFERENCE** | We borrow four mechanisms — verdict vocabulary, content-addressed evidence, held-out test protection, obligations — and adopt none of the platform. It is MoonBit-bound (MARS, Z3/Quint proofs, typed-replay engine), but it already ships a `typescript.adapter.json`, which is the proof that the gate half is language-agnostic. Analysis: `workflow/SELUNE-VS-HARBOR.md`. |

## Harness features (what runs the work)

| Thing | Verdict | Why |
|---|---|---|
| Hermes `cron` | **DEPEND** | Timer only. No logic lives in the cron prompt. |
| Hermes `kanban` | **REFERENCE** | Optional queue backend. `tasks/*.md` is the default because it is diffable in a PR. |
| Hermes `worktree` | **DEPEND** | Reclamation. 58 orphan trees is not a hypothetical. |
| Hermes `verify` | **REFERENCE** | Recipe detection is useful. `verify.ts` runs the recipe; it does not need Hermes. |
| Hermes `pause` | **DEPEND** | The kill switch. One command stops cron + dispatch + new turns. |
| `consult-reference` plugin (second model) | **REFERENCE** | Cross-model adversarial review — the one review that is not same-model self-review. Enable when reviewer and builder disagree. |
| Git worktrees | **DEPEND** | Isolation floor. Worktrees first, containers only when deps conflict, sandboxes only at concurrency. |
| `gh` CLI | **DEPEND** | The PR is the only acceptable output artifact. |
| Playwright | **REFERENCE** | Required only for repos whose acceptance is visual. |

## What we deliberately replace

| Thing | Why we do it ourselves |
|---|---|
| Ralph-style `while true` shell loops | A loop that cannot veto its own output is a generator, not a factory. `run.ts` adds verify → scope → PR, and records cost per accepted change. |
| A merge queue (Bors-style) | **Not replaced — postponed.** Nothing to queue until a gate has vetoed something. Building it early is how people end up merging bad code fast. |
| Autonomous orchestrators ("Mayor", agent org charts) | The evidence is thin and the failure mode is expensive. The queue is a file; the coordinator is a cron entry. |
| Agent-written `AGENTS.md` | Human-written context files show a modest gain; agent-written ones show none and cost ~20% more. This file is hand-maintained. |
| Self-reported confidence as a quality gate | Measured: filtering review comments by model confidence discarded 65% of them and moved acceptance 3%. A second model grading the comment did work. |

## Adding a pointer

If you find a tool that does something the workflow does badly, add it here with a verdict **before** wiring
it in. An unlisted dependency is a dependency nobody can remove later.
