# AI Software Factories: how people actually build them

Research note · compiled 2026-12-01 · Mike Bakon Ski / Harmonic Labs
Corpus: 37 fetched files (24 cited sources), saved under
`/media/bakon/data/Dev/bakons/agentic-development/research/2026-12-01-ai-software-factories/raw/` (see §8)
Question: X/industry discourse says "an orchestrator drives hundreds of agents with adversarial review, evals, graphs and loops." What are the *distinct* approaches, who runs them, and which parts hold up under published evidence?

---

## 0. The short version

There is no single "AI software factory." There are **six families**, and they differ in where the human sits, not in how many agents they spawn.

| # | Family | Who runs it | Unit of work | Human sits at |
|---|---|---|---|---|
| 1 | Loop + harness | Geoffrey Huntley, Peter Vanhee, Umputun (ralphex), Every | one task, fresh context each iteration | the merge gate, nightly |
| 2 | In-repo agent team | GitHub Squad, Claude Code Agent Teams, Archon, Spec Kit | shared task list in the repo | plan approval |
| 3 | Local orchestrator fleet | Gas Town (Yegge), Conductor, Vibe Kanban, Grim (Sit. Awareness) | fleet of 5–100 sessions, one box | triage problems view |
| 4 | Enterprise pipeline | Stripe, Spotify, Shopify, Ramp, Uber, Sentry | PR, from queue to merge | merge gate only |
| 5 | Non-interactive ("dark") | StrongDM, OpenAI Codex internal, Loki Mode | spec → shipped code, no reading | nobody (the claim) |
| 6 | Cloud async delegation | Copilot coding agent, Jules, Codex Cloud, Devin | one task per VM | PR review |

The discourse usually describes family 3 or 5 and sells it as "the factory." The people with published numbers are in family 4. The people shipping daily with sane risk are in 1 and 2.

**The one invariant across all six:** generation is free, verification is not. Every architecture in this corpus is a machine for buying more generation and then hitting the review gate. Where they differ is what they do about that wall.

> "A software factory is harnessing loops at scale." — Addy Osmani
> "Back pressure is the rule that you can give a loop only as much autonomy as you can cheaply and reliably verify." — Osmani, summarizing Dex Horthy

---

## 1. The unit hierarchy (use this to read any claim)

Everyone serious converges on the same three layers, whatever they name them:

1. **Loop** — one agent, one job, repeat: gather context → act → check → repeat until a condition is met. Smallest unit.
2. **Harness** — the walls around the loop: sandbox, tools, memory that survives runs, and the gates that define "done." Behavior vs. environment.
3. **Factory** — many harnessed loops, fed by a queue, drained through a review gate. "It is not a bigger agent; it is an org chart made of loops." (Osmani)

Anthropic's own decomposition (cited by Shopify in *Under the River*) is the same idea in plumbing terms: **brain** (stateless model+harness), **hands** (disposable sandboxes), **session** (durable append-only event log). The session log is the piece to build first, because it is what makes everything else disposable.

**If someone shows you a "factory" and can't name their loop, their harness, and their log — they have a demo.**

### Loops vs graphs (the "graphs and loops" part of the discourse)

Osmani's analysis, borrowing from Dex Horthy and Santi:

- A pure **loop** lets the model pick the path, tool call by tool call, until it declares victory.
- A **graph** (FSM / DAG / LangGraph / YAML workflow) pre-defines nodes and conditional edges; the agent gets freedom *inside* a node only.
- The graph is **back pressure drawn as a diagram.** You trade freedom for mandatory checks and legible failure points — when a run dies you can point at the node that killed it.
- The pattern is visible in LangGraph, LlamaIndex Workflows, Archon's YAML, Jerry Liu's "workflow graph over agents," David Khourshid's point that this is just state machines + actor model.
- Horthy's blunt read: most "agents" are **mostly deterministic code with LLM steps sprinkled at the right points.**

Practical rule that shows up repeatedly: an agent holds together for ~3–10 steps and starts losing the thread past ~20 (context accumulation). Short loops are cheap to verify; long loops hide mistakes in the corners.

---

## 2. The six families in detail

### Family 1 — Loop + harness ("Ralph", extended)

**Canonical shape** (Huntley's Ralph): `while true; do cat PROMPT.md | agent; done`. All continuity lives in files and git, not in model context. Fresh context every run.

**Variants found:**
- **Nightly Ralph** (Peter Vanhee): 340-line bash + 2 prompts + permissions file + 4 systemd units. Queue = GitHub issues labelled `ready`. One issue → one PR on `ralph/*`. Human merges. Runs `claude -p` headless with `--permission-mode acceptEdits` and a deny-list — *not* `--dangerously-skip-permissions`.
- **ralphex** (Umputun): Ralph + structured plan files + 5 parallel specialist reviewers + optional cross-model review by Codex/GPT-5 + web dashboard + Docker isolation.
- **Compound Engineering** (Every): plan → work → review (14 specialist reviewers) → **compound** (write the lesson back into `CLAUDE.md` / `docs/solutions/`). The fourth step is the thesis: the factory should build features better each cycle.
- **Anthropic "effective harnesses"**: initializer step, progress notes, incremental commits — keeping one agent productive across many context windows.

**Evidence:**
- Vanhee: 82 agent PRs in 13 days across 6 repos, 74 merged, 7 open; **the loop merged none** (merge permission denied at the tool level, not discouraged). Median PR 277 lines. 4 `needs-decision` stops, i.e. the agent asked instead of guessing. Roughly 30 commits to the *ops repo* in two weeks from reviewing the loop's own logs.
- Cost control is explicit and crude: a 23-line `usage.py` reads the same numbers as `/usage`, stops the night when week >70% or 5h window >80%; 90-min timeout; `--max-budget-usd 25` per issue.

**Failure modes observed:** agents that background a build and then exit having pushed nothing; one agent's PRs colliding on shared files (`CLAUDE.md`, `README.md`) — fixed by `After #N` gating and additive-only edits; loop counting its own comments as human feedback (12 of 17 revision passes pushed nothing).

**Why it works:** the human gate is the only expensive box, and it's preserved. Cost per accepted change is measurable.

---

### Family 2 — In-repo agent teams (the org chart lives in git)

**Shapes:**
- **Claude Code Agent Teams** (experimental, `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`): Team Lead → shared task list (pending / in_progress / completed / blocked, dependency tracking, file locking) → teammates in tmux panes. Teammates self-claim, message **peer-to-peer** (backend sends the API contract straight to frontend), blocked tasks auto-unblock. Ctrl+T overlay.
- **Squad** (GitHub/Brady Gaster): specialists (lead, backend, frontend, tester) living as files in your repository; repo files as shared memory.
- **Spec-driven**: GitHub Spec Kit, OpenSpec, Kiro, Tessl — spec → plan → tasks, agents execute the task list. Birgitta Böckeler's comparison is the sane survey.
- **Archon**: planning/implementation/validation/review/PR defined as YAML so runs are repeatable.

**Documented sweet spot:** 3–5 teammates. Token cost scales linearly; "three focused teammates consistently outperform five scattered ones." Hierarchy (feature leads that spawn their own specialists) beats a flat fan-out because the parent's context stays clean.

**Quality gate that shows up repeatedly:** a *permanent* `@reviewer` teammate — read-only, lint/test/security tools only, auto-triggered on every `TaskCompleted`, ratio 1 reviewer per 3–4 builders. Plus hard `MAX_ITERATIONS` and a forced reflection prompt before each retry ("What failed? What specific change would fix it? Am I repeating the same approach?").

**Failure modes:** parent manually managing the dependency graph; no peer messaging → duplicated work; two agents editing one file. Discipline rule: **one file, one owner.**

**Note on the instruction file:** the ETH Zurich study (Gloaguen et al.) found **LLM-generated `AGENTS.md` gives no benefit and can reduce success ~3% while raising cost >20%**; human-written context files give a modest ~4%. Corollary used by OpenAI's Codex team: a ~1M-line repo with a ~100-line `AGENTS.md` that "serves primarily as a map, with pointers to deeper sources of truth."

---

### Family 3 — Local orchestrator fleets (the "hundreds of agents" claim lives here)

**Gas Town** (Steve Yegge) is the most complete public artifact and the one the discourse is imitating. Its vocabulary, translated:

| Term | Business equivalent | Mechanism |
|---|---|---|
| Mayor | Executive / PM | an AI coordinator with workspace context |
| Town | Org | workspace dir (`~/gt`) |
| Rig | Team / repo | wraps a git repo |
| Polecat | Contractor | worker agent, persistent identity, ephemeral session |
| Hook | Inbox / assignment | **git worktree** as durable state |
| Beads | Tickets | git/Dolt-backed issue tracker built for LLM as primary user |
| Convoy | Sprint | batch of beads with stall detection |
| Witness | Team lead | per-rig health monitor, nudges stuck agents |
| Deacon / Dogs | Supervisor / ops | cross-rig patrol daemon, dispatches maintenance |
| Refinery | CI/CD | **Bors-style bisecting merge queue**; polecats never push to main |
| GUPP | SLA | "if work is assigned to you, you execute it" — no confirmation waiting |
| Seance | Handover notes | query predecessor sessions via `.events.jsonl` |
| Wasteland | Marketplace | federated work board across towns, portable reputation |

Three design decisions worth stealing regardless of whether you like the Mad Max naming:
1. **Work state is not in the model.** It's in git worktrees + an issue ledger. Agents restart losslessly.
2. **A merge queue, not a merge permission.** Verification gates run on the merged stack; failures get bisected out. This is the only credible answer to "20+ agents all opening PRs."
3. **Watchdog chain, not human watching.** Daemon → Boot (triage) → Deacon (patrol) → Witnesses (per rig). Problems view classifies agents as GUPP violation / stalled / zombie / working / idle, with keystrokes to nudge or hand off.

**Scale reality check:** Gas Town scales "comfortably to 20–30 agents" per its own README, with a problems view for 20–50+. Grim (Situational Awareness, described by patio11) runs "2–100+ Claudes in a devbox" that talk to each other via tmux + web UI. That shop's lead engineer spent **$1.7M on inference in October**. This is the regime where "hundreds of agents" is real: it is a hedge fund paying for the ability to fire itself from writing code.

**Failure modes (from an actual user, Justin Abrahms):**
- **Attention is finite.** Cycling tabs is plate-spinning; you need a coordinator UI or you burn your own context.
- **Work generation becomes the bottleneck.** "It churns through implementation plans so quickly that you have to do a LOT of design and planning to keep the engine fed." The factory needs a roadmap; most individuals don't have one.
- **No PM tooling.** Nobody can answer "does each rig have enough work, when will it run out, is the change doing any good."
- **Sequencing risk:** many things *should* change; changing them all at once destabilizes. Human-digestible sequencing is unmet.

---

### Family 4 — Enterprise pipeline factories (where the published numbers are)

Five stages with a gate at each. Same skeleton at every company; only names differ.

| Stage | Stripe (Minions) | Spotify (Honk/Fleetshift) | Shopify (River) | Ramp (Inspect) |
|---|---|---|---|---|
| Intake | Slack message + emoji reaction | Fleetshift picks targets across repos | `@river` in a **public** channel only | assigned task |
| Isolation | pre-warmed EC2 devboxes, ~10s | Kubernetes pods, constrained access | disposable harness + durable sessions | Modal sandboxes from FS snapshots |
| Tools | Toolshed, ~500 internal MCP tools | internal systems over MCP | credentials proxy + gateway | tests, telemetry, flags, screenshots |
| Verification | lint+tests <5s, then capped CI (max 2 runs) | deterministic checks → **LLM judge** → CI | automated PR review mode | visual + telemetry verification |
| Merge gate | human after 2 CI runs | human | human | human |

Supporting facts worth quoting:
- Spotify's **Fleetshift shipped in 2023, two years before there was an agent to put in it.** Gates before fleet.
- Spotify's judge **vetoes ~25% of agent sessions**, and about half of those are recoverable by course-correcting rather than discarding.
- **Uber uReview** covers >90% of ~65,000 weekly diffs. Principle: precision over volume — developers stop trusting a noisy reviewer. 65% of its comments get addressed in the same changeset vs 51% for humans.
- **Sentry Seer** scores incoming errors for actionability before any agent investigates — the intake filter as a product.
- **Faire's confidence-score trap:** filtering review comments by the model's own confidence discarded 65% of comments and moved acceptance by 3%. What worked: better context, better targeting, **model-graded gates instead of a fixed threshold.** A second model asking "is this worth a human's time" was a signal; self-reported confidence was not.
- Merge policy tiers by blast radius: mechanical+reversible → auto-merge; scoped fix <50 lines → 1 review; agent-authored behavioral change → 2 reviews; auth/payments/crypto/data-deletion → named domain owner.
- Attribution policy is unresolved industry-wide: Linux kernel requires `Assisted-by:` and forbids `Signed-off-by:` from agents; GitHub Agent HQ manages agent identity like human identity.

**Why these work:** the factory is not the agent. It's intake filter + disposable environments + shared tool layer + pre-review verification + accountable merge gate. Prose from Camplight's three client deployments: *"The software factory is not the collection of agents. It is the system that turns their work into outcomes your organization can accept and stand behind."* Their cost estimate for a scoped deployment: **€40k–250k.**

---

### Family 5 — Non-interactive / "dark" factories

**StrongDM** (Justin McCarthy) is the purest statement of the thesis, in mantras:
- "Why am I doing this? (implied: the model should be doing this instead)"
- Code must not be written by humans.
- Code must not be reviewed by humans.
- "If you haven't spent at least $1,000 on tokens today per human engineer, your software factory has room for improvement."

**What they actually built, which is more interesting than the slogans:**
- **Scenarios, not tests.** A test in the repo can be lazily rewritten to match the code. So they keep end-to-end user stories *outside* the codebase, like a holdout set, validated by an LLM.
- **Satisfaction** instead of boolean green: of all observed trajectories through all scenarios, what fraction likely satisfy the user.
- **Digital Twin Universe** — behavioural clones of Okta, Jira, Slack, Google Docs/Drive/Sheets, replicating APIs, edge cases, observable behaviour. Lets them run thousands of scenarios per hour without rate limits or API cost, and test dangerous failure modes. Their point: this was always possible and never economically feasible, so nobody proposed it. Now it's a Tuesday.
- Note the chicken-and-egg hazard: if the judge is the same family of model as the builder, "no human review" means "a model grades itself against scenarios a model wrote."

**Osmani's counter-argument, which is the strongest thing in this corpus:**
- Comprehensible debt = "the widening gap between how much code exists and how much any human still understands." A dark factory doesn't pay it down; it takes it on as fast as it can, tests green the whole way.
- Horthy ran a fully automated factory ~4 months with no human reading code. The failure "required painstaking manual debugging to pinpoint." The reckoning is "quiet and late," not dramatic.
- Two conflicting metrics: token utilization (what we call progress) vs. how much of the system any human still understands.
- "A loop can earn dark status only if the check is cheap, runs at high frequency, and relies on something that can't be easily faked out." Green/red oracles, type gates, property tests, review agent + real rubric. Oracle must answer immediately and not drift.
- The lit factory doesn't re-add review at the end — it **moves judgment upstream** to plan and architecture, so you review a 200-line plan instead of chasing a decision through 2,000 lines of generated code.

**Who actually claims full dark, publicly:** OpenAI's Codex team on an internal greenfield project ("humans may review PRs, but aren't required to; agents often squash and merge their own"), and StrongDM. Both are the team that builds the agent, on a codebase with no external users. That's the fine print.

---

### Family 6 — Cloud async delegation (not a factory; a channel)

Copilot coding agent, Jules, Codex Cloud, Cursor Cloud Agents, Devin, Claude Code on the web. Assign an issue → isolated VM → PR. Value is latency and parallelism for *one* person, not org throughput. Cursor's framing is the tell: "the control plane is becoming the primary experience, and the editor is one instrument underneath it."

This is the on-ramp most teams actually use, and it is where the merge-policy problem first bites, because volume arrives before any gate exists.

---

## 3. Cross-cutting mechanisms (the parts that transfer between families)

**Intake / queue.** Every working factory filters before spending tokens. Label + query (`agent-ready`), Sentry-style actionability scoring, `needs-design` exclusion. Microsoft's data on why: on dotnet/runtime, agent PRs of **1–50 changed lines succeeded 76–80%** of the time; performance work landed **54.5%**. Copilot coding agent is "excellent at implementing well-specified changes, very good at investigating issues, relatively poor at architecting solutions."

**Isolation**, ascending cost: git worktrees (files+branch; fails on ports, DBs, deps) → containers (deps, network, processes) → cloud sandboxes (everything + concurrency). Documented trap: **worktrees start empty** — no `.env`, no `node_modules`, no free port. That's what "worktrees don't scale" actually means; it breaks at agent four, not at ten.

**Tools.** Stripe: ~500 internal tools behind one MCP server with destructive-action blocks. Cloudflare: internal MCP portal + generated AGENTS.md across 3,900+ repos. Ramp: tests, telemetry, flags, screenshots in every sandbox. Microsoft: adding `.github/copilot-instructions.md` + firewall config moved agent success on dotnet/runtime **41.7% → 71%**, "a bigger gain than any model upgrade in the same period."

**Verification — three layers, cheapest first:**
1. Deterministic: format, compile, test. No model.
2. **Judge:** does the diff stay in scope? (Spotify vetoes ~25%.)
3. CI / PR checks.
Ordering is by cost, not by importance: a CI cycle over 3M tests is the scarce resource, so Stripe caps agents at 2 CI runs before handoff. Binomial checks (lint, 5s) should gate before any token-spending check.

**Adversarial review — what actually produces signal:**
- Fresh-context self-review of the same model: works ("give it a clean slate and it catches its own mistakes").
- **Cross-model** review: ralphex runs 5 Claude reviewers then a Codex/GPT-5 pass, and explicitly **skips** external review in `--codex` mode because "codex reviewing codex is a same-model self-review with weak signal." That's the right instinct.
- **Rubric-graded judge** beats confidence thresholds (Faire).
- Visual verification with evidence attached to the PR (screenshots at 1280/375px, before/after), because passing tests and correct behavior are different questions — and the failure Spotify ranks as *most* damaging is "passes CI, functionally wrong."

**Memory/state.** Four channels survive context resets: git history, progress log, task state file, `AGENTS.md`. Gas Town's variant: git worktrees as hooks + a Dolt-backed beads ledger queryable as structured data — "not vector RAG, structured institutional memory." Anthropic's variant: progress notes + initializer + incremental commits.

**Merge gate.** The only box that doesn't scale. Tiers by blast radius; never a blanket policy. Faire's sequencing rules are the most concrete published set (2 reviews on agent PRs; don't request code owners until 1 review exists; mark ready-for-review only when the agent asks).

---

## 4. The numbers (use these to sanity-check any demo)

**Counter-evidence, strongest first:**
- **METR RCT (2025):** 16 experienced OSS devs on their own mature repos. With AI they were **19% slower**, while believing they were faster and while experts forecast 24% speedup. Small n, narrow population, but it is a randomized trial on real work.
- **Microsoft dotnet/runtime, 10 months, 6,181 PRs:** agent PRs merged **67.9%** vs **87.1%** for Microsoft engineers. Autonomy split: PRs that received human commits merged **86.2%**; fully autonomous **55.1%**. Revert rates flat (0.6% vs 0.8%) — what lands isn't worse, there's just less of it landing.
- **METR maintainer study:** of 296 AI PRs that *passed SWE-bench's automated grader*, roughly **half** would not have been merged by maintainers of scikit-learn/Sphinx/pytest — a ~24pp gap that did not shrink across models from mid-2024 to mid-2025.
- **DORA 2025/2026:** AI adoption correlates with more throughput *and* more instability — "an amplifier of whatever an organization already is." 2026 ROI model: ~39% first-year return, 8-month payback, **only through a J-curve dip it attributes partly to a verification tax.** Gains 35–40% on simple tasks, often **under 10% on legacy code.**
- **GitClear (211M changed lines):** duplicated code blocks up **8×**, refactored lines fell from ~25% of changes to **under 10%**, churn doubled 3.3% → 7.1%.
- **Faros/DORA:** high-adoption teams merged **98% more PRs**, review time **+91%**, PR size **+154%**. Atlassian 2025: 99% report saving 10+ hrs/week, most report no workload decrease.
- **Stack Overflow 2025:** only 16% report "great" productivity gains; top complaints are "almost right, but not quite" (66%) and "debugging AI code takes longer" (45%).
- **Review concentration:** dotnet/runtime merged agent PRs drew 16.5 comments vs 12.4 for humans, and the **top two reviewers produced 36%** of all feedback.

**Pro-evidence, equally specific:**
- Shopify: 59,918 River sessions and 3,536 River-coauthored PRs merged in one 30-day window; ~1 in 8 merged PRs authored by River.
- Stripe: 1,300+ merged agent PRs/week. Ramp: ~30% of merged PRs, no mandate. Airbnb: ~3,500 test files migrated in 6 weeks vs 1.5 years estimated, 75% in the first four hours. Amazon: Java version upgrades.
- patio11: 42 PRs in a day against a system he'd met that morning, 8,600 lines, 161 files, **$823** of inference, 80% off deploy latency.
- Vanhee: 82 PRs / 74 merged / 13 days, human merges only.

**The honest reading:** the proven workload is **mechanical change at scale** — migrations, dependency upgrades, test scaffolding, lint/anti-pattern sweeps, well-scoped bug fixes under ~50 lines. "We have not found comparable published results for greenfield product work." Everything that pays for itself is triggered by an external fact (a release note, a deprecation), which is why "the factory can only see its own repo" is a real limitation.

---

## 5. What's load-bearing vs. what's cargo cult

**Load-bearing (has public evidence):**
1. Cheap, unfakeable verifier + short loops.
2. Isolation with disposable environments; worktree → container → sandbox as concurrency rises.
3. Intake filter that refuses work (small, well-specified, not-yet-fixed-upstream).
4. Human merge gate tiered by blast radius.
5. Human-curated, short instruction file with a map of deeper docs (not agent-written).
6. Cross-model or fresh-context adversarial review, rubric-graded, with evidence attached to the PR.
7. Merge queue / bisection at fleet scale (nothing pushes to main).

**Cargo cult (no public evidence, plenty of demos):**
1. **Agent count as a metric.** Every number above 10 in the wild is either a hedge fund with a nine-figure grudge against typing, or a demo. Gas Town itself claims 20–30 comfortable at 20–50 needing a problems view.
2. **LLM orchestrator-of-orchestrators.** The bottleneck moves to "feed the engine": planning and design become the constraint, and an LLM Mayor does not generate product roadmaps you'd want.
3. **Role-played org charts** (avatars, "our Head of QA agent"). Camplight's own advice: "I would not begin by recreating the company's org chart as a collection of bots."
4. **Self-reported confidence scores** as quality gates (Faire: 3% movement, 65% of comments discarded).
5. **Agent-written `AGENTS.md`** (ETH: −3% success, +20% cost).
6. **Dark factory on brownfield.** Nobody has public evidence. Horthy's 4-month trial is the closest thing and it was a debugging nightmare.

---

## 6. If you're building one (opinionated checklist)

Starting from zero, in order — each step is worth doing before the next:

1. **Write a verifier you trust** for one recurring class of work. If you can't, you have no loop, only a generator.
2. **Wrap it in a harness**: fresh context per iteration, state in git + a task file, hard iteration/token/time limits, deny-list at the permission layer (not in the prompt).
3. **Never let it merge.** Branch + PR + human. Vanhee's 74/82 ratio is the argument.
4. **Add intake**: a label, a size ceiling, a duplicate check that fails *closed* (unknown ≠ clear).
5. **Add a reviewer**: separate model or fresh context, rubric-graded, read-only, 1 per 3–4 builders.
6. **Only then scale the count** — and when you do, add a merge queue before you add agents.

Gate to build before the fleet, per every published account: Stripe built devboxes and Toolshed first; Spotify shipped Fleetshift two years before it had agents; Faire built review sequencing not review itself.

---

## 7. Open questions this corpus doesn't answer

- **Cost per accepted change** is the only metric that survives comparison, and almost nobody publishes it. Camplight proposes the formula: total execution + review cost for a batch ÷ accepted changes, *including failed attempts and retries.*
- **How much of the review load is comprehension debt in disguise.** Osmani's line: "it's trivially easy to review code you can no longer write from scratch."
- **Sequencing.** All of these systems can change everything at once; nobody has a method for choosing what to change first that survives contact with a real system.
- **Attribution/governance.** Linux kernel's `Assisted-by:` vs GitHub Agent HQ are incompatible bets, and audit trails don't exist yet.

---

## 8. Source index (all fetched, text saved in `raw/`)

| File | Source |
|---|---|
| `osmani.txt` | addyosmani.com/blog/code-agent-orchestra — 8 levels, 3 patterns, 3 tool tiers, quality gates, Ralph, factory production line |
| `osmani_factories.txt` | addyosmani.com/blog/software-factories — loop/harness/factory, light vs dark, back pressure, loops vs graphs, Dex Horthy |
| `osmani80.txt` | addyo.substack.com — the 80% problem, comprehension debt, Faros/DORA/Stack Overflow stats |
| `patio11.txt` | kalzumeus.com/2026/11/25/multiagent-coding-is-the-future — Grimm, 2–100+ Claudes, $1.7M/month, 42 PRs/$823 |
| `gastown_readme.md` | github.com/steveyegge/gastown — Mayor/polecats/Refinery/beads/watchdog chain, merge queue, scale claims |
| `gastown_abrah.txt` | justin.abrah.ms — Gas Town decoder ring + the three real problems (attention, work generation, PM visibility) |
| `firecrawl.txt` | firecrawl.dev/blog/ai-software-factory — five-stage table (Stripe/Spotify/Shopify/Ramp), Microsoft dotnet numbers, Faire, Uber uReview, merge tiers |
| `camplight.txt` | camplight.net — 3 client deployments, 7 building blocks, €40–250k, "the factory is not the collection of agents" |
| `strongdm_factory.txt` | factory.strongdm.ai — non-interactive thesis, scenarios, satisfaction, Digital Twin Universe |
| `nightly_ralph.txt` | cloudwired.dev — 82 PRs/74 merged, usage gate, deny-list, digest |
| `ralphex.txt` | ralphex.umputun.dev — plan execution, 5 reviewers + Codex cross-review, same-model self-review caveat |
| `cognition.txt` | cognition.ai/blog/dont-build-multi-agents — context sharing, "actions carry implicit decisions" |
| `anthropic_multiagent.txt` | anthropic.com/engineering — orchestrator-worker, 90.2% eval, 15× tokens, "most coding tasks have fewer parallelizable subtasks than research" |
| `anthropic_harness.txt` | anthropic.com/engineering/effective-harnesses-for-long-running-agents |
| `metr.txt` | metr.org — 19% slowdown RCT |
| `shapiro.txt` | danshapiro.com — five levels, spicy autocomplete → dark factory |
| `squad.txt` | github.blog — coordinated agents inside the repository |
| `speckit.txt` | github.blog — spec-driven development toolkit |
| `every_compound.txt` | every.to — plan/work/review/compound, 14 review agents, `/lfg` |
| `awesome_factory.md` | github.com/ahmadyan/awesome-software-factory — the tool census (control planes, sandboxes, intake, review, managers, observability) |
| `toppingout.md` | github.com/kaithoughtarchitect/toppingout — spec-driven factory, "go to bed with a ticket list, wake up to merged PRs" |
| `augment.txt`, `pokegents.txt`, `openrig.txt`, `aithinker.txt` | workspace guides, agent-topology products, AI-native factory vendor take |
| `gastown1.txt`, `toxicflow.txt` | **fetch failed** (Medium/blogspot returned 60 bytes to curl; not paywalled-verified). Not cited in this report. |
