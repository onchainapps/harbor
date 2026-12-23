# Changelog

All notable changes to harbor. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning: [SemVer](https://semver.org/). Every entry says what an **agent using harbor** has to do about it.

- **PATCH** — bugfix, no behaviour change: `harbor upgrade`, nothing else.
- **MINOR** — new command or flag: `harbor upgrade`, then `harbor skill install --profile <name>` to refresh the skill.
- **MAJOR** — a recipe, exit code, or file contract changes: read the entry, then re-check your recipes by hand.

## [Unreleased]

Nothing yet.

## [0.42.0] — 2026-12-23

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added — logs are evidence: `expect` and `log` on a gate step

- A recipe step may now declare **`expect`** — regexes that must appear in what the step printed (stdout/stderr plus
  the `log` file) — and **`log`** — the file the program wrote, relative to the repo. The gate records the log's
  bytes, non-empty lines, a 16-hex digest and the last 25 lines in the evidence, and fails the step when the log is
  missing or empty or an `expect` pattern never appeared (the missing pattern is named; on failure the tail of the
  log is printed next to the verdict).
- `expect` alone needs no log file: `{"id":"smoke","cmd":"bun run smoke","expect":["event=ready"]}` is one field on an
  existing step and turns "the program booted" into a verdict. `log` alone asserts "this run left a non-empty log".
- `harbor init` now seeds a **`<name>-smoke.json`** recipe from the repo's `smoke`/`boot` script (kept out of the loop
  gate — booting the program is slower than `tsc`): one `smoke` step that runs it with its output redirected to
  `logs/smoke.log`, declared as `log`, and the next-steps text telling you to fill `expect`.
- The every-slice prompt (`workflow/night-shift/PROMPT.md`) gains a standing logging rule: one machine-readable line
  per state transition on any runtime path you touch, and add the event you introduced to the step's `expect`.

### Tests

- `log.test.ts` — 11 unit tests on `checkStepLog`/`readLog` (present/missing/empty log, bytes/lines/digest/tail,
  pattern in stdout vs log file, missing pattern named, invalid regex, tail bounded) and 4 through the real CLI:
  a log-bearing step passes with its facts in the evidence, an unmatched `expect` fails and prints `log|` lines, a
  never-written log fails, and `expect` on stdout alone passes without a log file.
- `init.test.ts` — a `smoke` script is detected as the smoke command, `boot` is the fallback, `start` is not.

## [0.41.1] — 2026-12-16

**Action for consumers:** `harbor upgrade`. No skill change.

### Fixed — the self-gate recipe no longer hard-codes one checkout path (#35)

- A recipe's `repo` may now be relative to the harbor checkout that owns the recipes: `"."` means harbor's own repo,
  wherever it is cloned. `workflow/recipes/harbor.json` uses `"."`, so `doctor --repo <clone> --json` reports
  `gateOk: true` and `bun test` passes in a clone at any path.
- `pickGate`, `status` and `verify` resolve recipe repo paths through the shared `recipeRepoPath` / `recipeMatchesRepo`
  helpers in `recipe.ts`; absolute repo fields keep working exactly as before.
- Protected-path note: `workflow/recipes/harbor.json` changed (the `repo` field only — steps and `protect` unchanged);
  gated with `--allow-protected`, recorded as OVERRIDE in evidence.

### Tests

- recipe test: a relative repo resolves to harbor's own checkout (`ROOT`); absolute repos stay exact; a missing repo
  matches nothing; `pickGate(ROOT)` returns `harbor`.

## [0.41.0] — 2026-12-16

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Fixed — `harbor upgrade` no longer refuses on clean local commits (#34)

- A checkout whose local `main` carries commits of its own (custom recipes under `workflow/recipes/`, for example)
  now upgrades instead of stopping at `not a fast-forward`: `harbor upgrade` fast-forwards when there are no local
  commits and **rebases local commits onto `origin/main`** when the tracked worktree is clean. Disjoint file sets
  advance without manual conflict resolution; untracked files are preserved.
- A real conflict still stops safely: the rebase is left in place (`git rebase --continue` / `--abort`) with the
  exact command printed, so the local commits are never auto-dropped. A dirty tracked worktree refuses before any
  rebase starts, also printing the command.
- The logic lives in `workflow/src/upgrade.ts` (importable for tests); `harbor upgrade [--repo DIR]` gains the
  optional `--repo` (needed to exercise the upgrade against a test checkout).

### Tests

- 6 upgrade tests: no-op, fast-forward, disjoint rebase (untracked file survives), conflict leaves the rebase in
  place and the branch ref untouched, dirty tracked tree refuses first, CLI `--repo` exits 0 on a rebase.

## [0.40.0] — 2026-12-16

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added — per-run agent route, no extra profile (#32)

- **`--agent-model` / `--agent-provider`** on `run`, `review`, `pursue`, `watch`. `--profile` stays identity
  (skills, hooks, guardrails, memory). The flags overlay Hermes `-z -m` / `--provider` for that invocation only —
  two consecutive runs can hit local `:8010` and Nous without cloning `~/.hermes/profiles/<name>` or spawning a
  second gateway. A custom base URL is a named `providers:` entry in the profile, selected with `--agent-provider`;
  Hermes `-z` does not take `--base-url`.
- **`workflow/src/agent.ts`** is the one place that builds the Hermes argv. Stub `--agent` still bypasses it.

### Added — agent-audit method

- `skills/security/code-audit` now documents the 2025–2026 staged harness (frame → inventory → specialised
  auditors → debate → prove) and ships `recipe.example.json` (typecheck + advisory Semgrep + gitleaks + tests,
  `agentSandbox: bwrap`). Copy into the *target* repo; do not drop it in `workflow/recipes/` (protected).
- Research: `research/code-audit-2026-12-16/` (MDASH, CodeMender, Aardvark, RepoAudit, DeepAudit, ALIBI,
  Trail of Bits VM-escape). Method sources remain in `research/code-audit-2026-12-07/`.

### Tests

- 7 route-construction tests (parse, compose with `--profile`, never invent a profile name, stub path untouched).

## [0.39.0] — 2026-12-13

**Action for consumers:** `harbor upgrade`. Promotion/daily slices may carry `## Provenance`; new verb `harbor promote`.

### Added — promotion must prove provenance (#30)

- **`## Provenance` on a slice** — `commit <sha>` (must be an ancestor), `feature file:<path>` / `feature grep:<pattern>`
  (markers that must exist), `incumbent <freeze>`, `prefill <tok/s>` floor. `run` checks it **before the gate**:
  a rebuild that dropped the incumbent's engine work stops `provenance-missing` instead of passing a gate that never
  asked. Verified end to end:

  ```
  ! gate skipped: marker file missing: src/ced.rs
  → gate: fail (provenance-missing)
  ```

- **`harbor promote --incumbent <freeze> --candidate <freeze>`** — compares `PROVENANCE.json` files: the candidate must
  carry every incumbent feature and must not regress cold prefill. Verified:

  ```
  promote refused:
    ✗ candidate lacks incumbent feature: ced_prefill_split
    ✗ cold prefill regressed: 1500 < 3433 tok/s
  promote ok: cand-ced carries 3 feature(s) · binary f81dd0256576 · prefill 3600 tok/s
  ```

  `harbor promote --check-slice <slice.md> --repo .` runs the same ancestor/marker check `run` performs, so a
  conductor can ask the question without starting a run.

- **`PROVENANCE.json` in the freeze** — source HEAD, commits, features, binary sha256, recorded cold prefill. `promote`
  reads it rather than a prose MANIFEST; the thing checked is the thing measured. An identical binary naming no new
  commits is also refused as a promotion that proves nothing.

### Tests

- 10 new: section parsing, ancestor/marker checks (passing, missing commit, missing file, missing grep), freeze
  comparison (superset, CED dropped, prefill regression, no prefill, identical binary), file round-trip. 215 total.

## [0.38.0] — 2026-12-12

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name> --all`. Slices gain an optional
`**Advances:**` field; goals gain `harbor goal status --check`.

### Added — a run cannot pass without work (#27) and infra is not a verdict (#28)

- **Pre-gate guards.** Before the gate runs: agent-liveness (`blocked-infra` when the agent never ran), a **no-op
  check** against the slice's `## Files` (`no-op` when the branch changed none of them — a `MEMORY.md`-only diff is
  never a pass), and an **Acceptance artifact check** for backticked paths. Verified end to end:

  ```
  ! gate skipped: slice lists src/x.ts; the branch changed nothing
  → gate: fail (no-op)                          STOPPED — no-op
  ! gate skipped: the agent never ran: quota
  → gate: fail (blocked-infra)                  STOPPED — blocked-infra
  ```

- **Infra classification for the reviewer.** 429 / gateway drain / `update_paused` / timeouts are `blocked-infra`, not
  `review-reject`: one retry after 3 s, then the branch is kept and the slice **stays `ready`**. An answer with no
  verdict is `review-pending`. Only a real `VERDICT: reject` still blocks a slice.

- **`harbor run --resume <branch>`** re-runs the review phase against the existing branch — no agent, no worktree
  reconstruction. Verified: `resume night/01-x: merge · …` and exit 0.

- **Docs-gate warning.** A recipe with no compiler/test step judging a slice whose `## Files` are code now logs
  `! gate "…" has no compiler or test step, but the slice touches code — this verdict proves little`.

### Added — goal direction (#26)

- **`**Advances:** <check-or-path>` in a slice.** `pursue` only picks slices that name an unmet check; when none do it
  stops `no-advance` with *"the goal is being starved by unrelated work"* instead of running the whole queue. `--allow-detour
  [N]` buys a bounded number of unrelated slices per call.
- **Stall detector.** N consecutive runs (default 3, `--max-stalled`) without a check flipping stops `pursue` as
  `stalled` and writes one `MEMORY.md` question.
- **`harbor goal status --check`** prints each check with ✓/✗, the slices that would advance the unmet ones, and the
  strays that name no check.

### Tests

- 12 new: policy (infra classification, slice-file matching, acceptance artifacts, advances matching, docs-gate
  detection), pursue (stalled, no-advance, advances-aware pick), plus the guards exercised end to end. 205 total.

## [0.37.0] — 2026-12-11

**Action for consumers:** `bun run dashboard:build` (dashboard only; CLI unchanged).

### Added

- **Dashboard: a Skills panel.** Harbor has had a skills library since 0.25.0 (`skills/` in the repo, `harbor skills
  add|sync|list`, `harbor skill install --all`); the dashboard now shows it per project:

  | card | reads |
  |---|---|
  | Shipped by harbor | `skills/<category>/<name>/SKILL.md` — name, category, description |
  | Installed | `~/.hermes/profiles/*/skills` — `harbor` 16/16, `code-audit` 16/16 |
  | Vendored libraries | `<project>/.harbor/skills.json` + `skills.lock.json` — url, ref, pinned commit, skill names |

  A project with no declared library says so and prints the command that fixes it, instead of an empty box.

## [0.36.0] — 2026-12-11

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name> --all`.

### Added

- **`harbor watch --goal` — one scheduler, two policies.** The default policy picks the next eligible slice; `--goal`
  advances the repo's standing goal by one budget unit per cycle using the same engine `pursue` uses, and stops when
  the goal is met. `goalStep()` is exported so the wiring is testable without an armed repo (the loop itself still
  refuses to start unarmed, which is correct).

- **Aiken preset is a real Cardano gate.** `harbor init` now writes `aiken fmt --check`, `aiken check`, `aiken build`,
  and when `plutus.json` exists the build step becomes a **probe against `gate/goldens/plutus.json`** — the blueprint is
  a golden file with a build attached. `init` seeds the golden from the current build so the first gate is not red for
  the wrong reason; an intentional validator change then shows as a reviewable diff.

- **`doctor` names unreferenced salvage patches.** A `.harbor/salvage/*.patch` that no `runs.jsonl` line points at is
  a rescue nobody applied: `! [salvage] 1 patch(es) no run references — apply or delete; oldest … (12d)`. `--strict`
  makes it block, so a rescue from last month cannot rot silently. `HARBOR_SALVAGE_DIR` / `HARBOR_LEDGER` make it
  testable.

### Tests

- 4 watch-goal tests (satisfied goal spends no run, no checks stops, empty queue stops, no goal is a named stop) and
  2 init/doctor additions (blueprint probe + seeding, referenced vs unreferenced patch). 193 total.

## [0.35.0] — 2026-12-11

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name> --all`; `bun run dashboard:build`
for the new panels.

### Added

- **`harbor init` detects Cardano projects.** Aiken (`aiken.toml` / `*.ak` → `aiken check` + `aiken build`), Plutus
  (`cabal.project` / `*.cabal` → `cabal build all` + `cabal test all`, 1800 s), and cargo repos that look like the node
  (`crates/`, `node/src`) are labelled `cardano-node`. Previously all of these came back as "nothing to run".

- **`doctor` checks the Hermes side.** `✓ hermes cli …` and `✓ hermes:skills <profile>` — warnings, not failures: the
  gate works without an agent, `run`/`watch` do not.

- **Dashboard: measured trends.** Every `capture` key becomes a series across the evidence history, with latest value,
  delta and sparkline — the speed bar is now a number you can look at instead of a claim in a PR.

- **Dashboard: salvage panel.** Dirty worktrees (per `git worktree list`), `wip/*` rescue branches with timestamps, and
  exported patches — the three places work can be hiding.

- **Dashboard: evidence is a project source.** A repo with verdicts now appears in the project list even without a
  recipe or ledger line, so a gated-but-unregistered repo is still visible.

### Fixed

- `wip/*` branch parsing split on the last space, but `git`'s iso8601 date contains spaces — the branch name swallowed
  the timestamp. It splits on a pipe now.

### Tests

- 6 new: template detection (aiken, plutus, cardano-node vs cargo, bun/go/unknown) and the steps each writes. 187 total.

## [0.34.0] — 2026-12-11

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name> --all`. Recipes may now use
`capture`, `probe`, `golden` and `tol`.

### Added — issue #4, the rest of it

- **`capture` — the gate records measurements.** A step may declare a regex; named groups become numbers in the
  evidence, namespaced by step (`bench.toks: 61.2`, `baseline.toks: 63.1`). Two evidence files are now diffable on the
  number that matters. The *threshold* deliberately stays in the script — `a >= 1.2 * b` in a recipe is an expression
  language in a config file, which is how you get a gate nobody can audit.

- **`probe` / `golden` / `tol` — golden-file steps.** The file a step produced is compared with a reference: exact bytes
  without `tol`, relative numeric tolerance with it (count must match too). A missing golden fails and names
  `HARBOR_UPDATE_GOLDEN=1`; accepting one is an explicit act followed by a reviewable diff. Verified end to end: the
  first run fails `golden missing`, `HARBOR_UPDATE_GOLDEN=1` writes it, the next run reports
  `3 values, worst rel diff 0.00e+0 (tol 0.01)`.

- **Golden-input tests documented as the rule** for parser/codec/graph slices: one fixed input, expected output in the
  repo, run as the first gate step — the cheapest probe, no boot cycle required.

### Changed

- `verify.ts` grew into probing; the two pure functions live in `probe.ts` with their own tests, so a test can import
  them without executing the CLI.

### Tests

- 11 new: capture (named groups, bare group naming, repeats, no match, invalid regex) and golden (exact bytes,
  tolerance pass/fail, count mismatch, missing golden, missing probe, `HARBOR_UPDATE_GOLDEN`). 181 total.

## [0.33.0] — 2026-12-11

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name> --all`.

### Added

- **`harbor salvage` — a dirty tree is never deleted** (issue #11). The code that motivated it: a 1.44x bit-exact
  prefill speedup, written as uncommitted edits in a scratch worktree, wiped by a rebuild — no branch, no stash, no
  patch.

  ```bash
  harbor salvage --repo <tree> [--slug name]
  # saved 6 file(s) → wip/20261211T204356Z-ced-split (a1b2c3d)
  # patch: .harbor/salvage/20261211T204356Z-ced-split.patch
  ```

  The branch is for the next session, the patch is the copy that survives the worktree. Clean tree → exit 0 and nothing
  created; an existing branch is never reused (same-second collisions get `-2`). The test that matters applies the
  patch to a fresh clone and checks the content comes back.

- **`run` salvages before it removes.** A worktree with uncommitted work at cleanup is committed to `wip/*`, exported
  as a patch, recorded as `"salvaged": {branch, patch, files}` in `runs.jsonl`, and the run's status becomes `dirty` —
  a green gate can no longer hide unsaved work.

- **`pursue` stops on `dirty`.** A gate-passing run that left unsaved work ends the loop instead of building on a tree
  that has already lost something once.

- **`doctor` gains a `clean` line.** Armed repo, dirty tree → `! N file(s) dirty — run harbor salvage --repo <tree>`;
  `--strict` turns warnings into a non-zero exit, which is what CI and "am I about to lose work" both want.

### Tests

- 5 salvage tests (clean no-op, branch + patch applies to a fresh clone, same-second collision, non-repo refused,
  worktree guard refuses and `--discard` overrides), 2 doctor tests (clean line, `--strict`), 1 pursue test (dirty
  stop). 170 tests total.

## [0.32.1] — 2026-12-11

**Action for consumers:** `harbor upgrade` (fixes a queue bug; no API change).

### Fixed

- **A review-rejected slice stayed `**Status:** ready`** (issue #18). `harbor run` reported `review-reject` and stopped,
  but the slice file was untouched — so the board showed rejected work as queued and `harbor pursue` would claim it
  again with nobody having decided that a rejected change should be retried.

  On a non-merge review verdict the slice is now rewritten to `**Status:** blocked` with a dated note naming the
  reason, e.g.:

  ```
  **Status:** blocked

  > review-reject 2026-12-11T20:43:56.440Z — no test for the new constant; not retried until a human resets the status
  ```

  `harbor intake` then reports `✗ status is 'blocked'` and `pursue` will not pick it up. Retrying is a deliberate
  status edit, which is the point.

## [0.32.0] — 2026-12-07

**Action for consumers:** `harbor upgrade`, then `bun run dashboard:build` if you use the dashboard.

### Added

- **The dashboard is per project.** A selector in the sidebar switches repo and every panel follows: gate verdict and
  step timings, runs, queue, goal, memory and reviews are all scoped to the selected project. The selection lives in
  `?p=<repo path>` so a project view can be linked and screenshotted.

- **Projects are discovered, not configured** — `GET /api/projects` returns each repo and where harbor learned it:

  | source | meaning |
  |---|---|
  | `recipe` | a recipe in `workflow/recipes/*.json` has a `repo` pointing at it |
  | `ledger` | `runs.jsonl` has runs for it |
  | `self` | the harbor checkout |

  No registry file, no config to drift: adding a recipe or running a slice adds a project.

- **A missing repo still shows its history** — the `play` worktree is gone, but its 33 ledger entries and its last
  verdict are readable, with a `repo missing` banner instead of a 500.

### Fixed

- `GET /api/state?p=<gone repo>` threw (`git -C <missing>`), returning Bun's HTML 500 page. It now returns JSON, and a
  missing directory is a normal state rather than an error.
- The project selector read the first option regardless of the selected project; options now carry `selected`.

## [0.31.1] — 2026-12-07

**Action for consumers:** `harbor upgrade` (dashboard only; no API change).

### Fixed

- **The dashboard reported the test suite as activity.** `bun test` writes evidence, ledger lines and review records
  for `mkdtemp` repos, so the panels showed fixtures as if they were work: 80 "runs" that were all from `/tmp`, 455
  review records from stub agents, and a gate card from a `guard.test.ts` repository.

  - `runs` now skips repos under `/tmp` or the Hermes scratch/profile dirs, and filters **before** slicing — the last
    80 ledger lines were all fixtures while 34 real runs sat further up.
  - `reviews` counts a record only when its `head` is a branch that exists in this checkout. All 465 files on disk are
    `night/01-x` from `review.test.ts`.
  - `evidence` was already filtered to this repo.

  After the fix: 34 real runs (wild_west, Dec 2–4), 0 fixture reviews, and a gate card whose digest matches the newest
  evidence file for this checkout.

## [0.31.0] — 2026-12-07

**Action for consumers:** `harbor upgrade`, then reinstall skills as usual. `bun run dashboard:build && bun run dashboard`
is optional — the CLI is unchanged.

### Added

- **A dashboard — Solid + Vite, served by Bun.** `dashboard/` reads the artifacts harbor already writes and shows what
  the gate said, what the loop did and what is queued. One read-only API (`/api/state`), no mutations: a dashboard
  button that merges is how a verification workflow stops being one.

  | panel | source |
  |---|---|
  | Gate + steps (PASS/FAIL, digest, per-step ms) | newest `.harbor/evidence/*.json` for this repo |
  | Pass rate, history sparkline | last 12 verdicts |
  | Runs 24h, ledger table | `runs.jsonl` |
  | Queue | `tasks/*.md` |
  | Goal (checks, status, kanban card) | `GOAL.md` + `.harbor/goal.state.json` |
  | Reviews split + latest | `.harbor/reviews/*.json` |
  | Open questions | `MEMORY.md` |

  Layout follows the ReactBits dashboard patterns — service-health board with per-step status, metric cards with
  sparklines, ops-style activity feed, detail drawer on a verdict — reimplemented in Solid with hand-written CSS (no
  component library, no Tailwind). Tabs live in the URL hash (`#Runs`) so a view can be linked and screenshotted.
  `bun run dashboard:build` builds once; `bun run dashboard` serves `dist/` + API on 8788.

### Fixed

- Evidence selection ignored the repo: the dashboard's gate card could show a *test fixture's* verdict (a throwaway
  repo from `guard.test.ts`). It now filters `verdict.repo` to the harbor checkout.
- `MEMORY.md` section parsing used `$` inside a multiline lookahead, which matches end-of-line — the open-questions
  panel was always empty. Replaced with explicit line scanning.

## [0.30.0] — 2026-12-07

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name> --all`.

### Added

- **`skills/security/code-audit` — a skill for auditing code**, distilled from a research pass over primary sources
  (`research/code-audit-2026-12-07/`, 20 fetched documents). The method: frame the system (scope, trust boundaries,
  assets, properties) → inventory attacker-controlled inputs against the checks that exist → pick the cheapest prover
  per property (types, Semgrep/CodeQL, property tests, fuzzing, mutation testing) → read the diff in reviewer order →
  report in **property / repro / impact / fix** form, no finding without a repro. Cardano/Plutus section covers the
  documented failure classes (double satisfaction, UTxO authentication, time handling, token security, resource
  exhaustion, unchecked inputs, staking credentials, evaluation order and hash grinding).
- **The reviewer rubric now judges security.** New criterion 4, before dishonesty: what does the caller control at
  this diff, and does the code check it — injection, traversal, deserialisation, authN/authZ, resource bounds,
  time/ordering, secrets. A check that exists only in a comment does not count.
- **`harbor skill install --all`** installs every skill this repo ships (`skills/<category>/<name>/SKILL.md`), not
  just harbor's own. One command per profile instead of one per skill.

### Research

`research/code-audit-2026-12-07/REPORT.md` — how audits actually run, the security technique catalogue, clean-code
practices as security technique, and what harbor should adopt. Sources include Trail of Bits' Testing Handbook, OWASP
ASVS/Top 10/WSTG/Code Review Guide, CWE Top 25, NIST SSDF, Microsoft threat modelling, Google's review guidance,
Semgrep, CodeQL, OSS-Fuzz, Hypothesis, mutation testing, Fowler's refactoring catalog, AHA, Google's TS style guide,
and the Cardano vulnerability reference plus MLabs' Plutus guide.

## [0.29.0] — 2026-12-06

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`harbor goal launch` — the goal runs in Hermes's own loop, not harbor's.** Harbor is a Hermes workflow, so it
  should not re-implement the loop Hermes already has. `launch` creates a kanban card with `--goal`: a worker judges
  the card's title+body after every turn and continues in the same session until the judge agrees, the turn budget is
  spent, or it is blocked. The task id and board are recorded in `.harbor/goal.state.json`, so `harbor goal status`
  shows the live card; `--dispatch` runs the dispatcher once, otherwise the daemon picks it up.

  Verified end to end: `goal_mode=1`, `goal_max_turns=3`, `workspace_kind=dir` → the repo, `assignee=don-harbor`,
  `created_by=harbor` in `kanban.db` (probe card archived afterwards).

  `pursue` does not go away: it is for goals whose "done" is a command that can run locally. `launch` is for goals an
  agent has to work toward over many turns.

- **Sub-agents are the encouraged default.** The run prompt now tells the agent to `delegate_task` for
  read-to-answer-one-question, research, test authoring, and a self-review of its own diff — with the rules that make
  delegation pay (one narrow question, evidence not prose, no commits from a sub-agent, two failures means do it
  yourself). Harbor's own phases already are separate agents: the reviewer and the `## Research` summarisers.

- **`reviewProfile` in a recipe** — run the reviewer under a different profile than the author. Same code, different
  context: the reviewer does not inherit the implementer's history.

### Fixed

- **`harbor` on PATH was hijacked by a stray clone.** `~/.local/bin/harbor` pointed at
  `/media/bakon/data/Dev/onchainapps/harbor` while `~/.bun/bin/harbor` pointed at the canonical checkout; whichever won
  the PATH race decided which harbor ran. The launcher now pins the canonical path (and `bun link` in the canonical
  repo fixes the bun-managed one). This is the MEMORY gotcha, hit for real.

## [0.28.0] — 2026-12-06

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`. **A reviewer now runs by
default on any diff that touches code** — expect one extra model call per code slice. Add `"review": false` to a recipe
that must not pay it, or pass `--no-review` per run.

### Changed

- **Review is on by default, and it is scoped to code.** `review` used to be opt-in per recipe, so the default was that
  an agent's code shipped with no second reader. Now any run whose diff touches a code file (or an extension-less
  script under `src/`, `bin/`, `scripts/`) gets a reviewer agent that did not write it: read-only, diff as text,
  `VERDICT: merge|reject`, no checkout, no edits.

  | situation | reviewed? |
  |---|---|
  | code changed, recipe says nothing | **yes** (the new default) |
  | docs/config only | no — unless `review: true` or `run --review` |
  | recipe says `review: false`, or `run --no-review` | no |
  | recipe says `review: true` | yes, even docs-only |

  `merge --policy reviewed` (the default) already refuses a branch with no review record, so the two halves now line up:
  the loop reviews code, and the merge path will not skip it.

  The decision is a pure function (`shouldReview` in `review.ts`) with the reason logged on every run
  (`→ review: skipped (docs/config only: README.md)` / `→ review: 2 code file(s): …`), so a skip is never silent.

### Tests

- 6 new: code reviewed by default, docs skipped, recipe `true`/`false` override, `--no-review`/`--review`, empty diff,
  extension-less scripts. 158 tests total.

## [0.27.0] — 2026-12-06

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`harbor pursue` — a goal engine whose judge is a command.** Read Hermes's engine first (`goals.py`: per-session
  state, turn budget, deterministic quality gates before an LLM judge, wait barriers on pid/session/deadline, fail-open
  judge, auto-pause on parse/transport failure). The useful half is the gates; the judge is the half harbor does not
  need, because harbor already has a verifier a stranger can reproduce.

  ```
  GOAL: DFly2 pays for itself
  CHECK: scripts/gate/bench_spec.sh --min 2.0
  WAIT UNTIL: 2026-12-06T02:00:00Z
  DONE WHEN: the checks pass.
  ```

  ```bash
  harbor pursue --repo . --max-runs 6 --profile don-harbor
  ```

  - Loop: checks → best eligible slice → `run` → repeat. All checks pass → `goal done` with the check output as
    evidence (and one `MEMORY.md` line).
  - **A failing check is the judge**: it runs before any slice (an already-done goal costs nothing) and after every
    slice. No model call decides "done".
  - A red gate stops the loop (`run-failed`) instead of spending the rest of the budget on a red tree; an empty queue
    stops and records the failing check as an open question.
  - `WAIT UNTIL:` parks the loop (capped 6 h) — for closed GPU windows, not burned runs.
  - `--max-runs` (default 6) is the backstop; exhausting it leaves the goal `active` and names the failing check.
  - Refuses a goal with no checks: if "done" cannot be written as a command, the goal is not ready to pursue.

  Design note: `workflow/GOAL-ENGINE.md` (Hermes's state machine, the mapping, and the four things deliberately not
  built — judge model, slice generation, sub-goals, parallel runs).

### Tests

- 12 new tests: check parsing, one check's exit/timing/tail, met-after-one-slice, already-passing goal costs no run,
  budget exhaustion leaves the goal active, empty queue, red gate stops, no checks refused, no goal, re-pursuing an
  achieved goal, and queue eligibility reuse. 152 tests total.

## [0.26.0] — 2026-12-06

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`harbor goal` — a standing goal that outlives one slice.** `run` is one turn; the work that needs a goal is the
  work that does not fit in one — measured context, steps, standing orders, a `DONE WHEN`. Those were being pasted
  into chat composers, which reject or truncate a long attachment. Now the goal lives in the repo (`GOAL.md`, committed
  and diffable), with state in `.harbor/goal.state.json`:

  ```bash
  harbor goal set <file|->          # a file or stdin: no length limit
  harbor goal set --slice tasks/07.md   # extract a `GOAL:` line or `## Goal` section
  harbor goal status | show | clear
  harbor goal done "<measurement that closed it>" [--abandon]
  ```

  - Every `run` on a repo with a goal puts a **bounded** block in the prompt: the goal, its `DONE WHEN`, and the
    standing orders — don't stop at "it compiles", choose what advances DONE WHEN and record why, stop when DONE WHEN
    is met or name the measurement that kills the line.
  - A slice carrying a `GOAL:`/`## Goal` block **sets the goal itself** when the repo has none — the composer case,
    solved where the text already is.
  - Replacing an *active* goal needs `--force` and the error names it with its run count. `done` refuses to invent
    evidence and appends the measurement to `MEMORY.md` (decisions when achieved, dead ends when abandoned).
  - A hand-edited `GOAL.md` is visible in `status` (digest), so "the goal changed under the agent" is a fact, not a
    suspicion.

### Fixed

- **A wrapped `DONE WHEN:` was truncated at its first line.** The parser split the remainder on `\n`, whose first
  element was empty, and the empty-line terminator ended the clause immediately. Every real goal in the paste format
  wraps, so this was the common case, not the edge.

### Tests

- 19 new tests: parsing (wrapped DONE WHEN, sections, no-DONE-WHEN), state (idempotent re-set, `--force`, run counting
  only while active), closing (evidence → MEMORY.md, abandon → dead ends, digest follows the rewrite), prompt block
  (bounded, standing orders present), slice extraction. 140 tests total.

## [0.25.0] — 2026-12-05

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`harbor skills` — skill libraries: vendored, pinned, verified.** A recipe could already declare `skills: [...]`,
  and `run` resolved them from `<repo>/.hermes/skills/<name>`, the profile, or the hub. What was missing was where a
  repo-local skill comes **from**: every project re-cloned its skills repo by hand, at whatever commit was current
  that day, and nothing recorded which one the gate ran against. On a real case
  (`https://github.com/HarmonicLabs/hlabs-skills`) that is two skills, a clone, and no pin.

  ```bash
  harbor skills add <git-url> [--name N] [--ref main] [--subdir skills]
  harbor skills sync [--check] [--install <profile>]
  harbor skills list | remove <name>
  ```

  - `.harbor/skills.json` declares libraries; `.harbor/skills.lock.json` records the source commit and a sha256 digest
    per skill; `.hermes/skills/<name>/` is the copy the agent reads (and `run` symlinks `.hermes` into every
    worktree, so a synced skill is in the slice).
  - **`sync --check` exits 1 on drift** — an edited vendored copy, a source that moved, or a missing skill. Put it in
    a recipe and the gate stops when what the agent was told silently changes.
  - `--install <profile>` also copies the skills into a Hermes profile, category from front-matter.
  - Zero runtime dependencies: git via `Bun.spawn`, digest over the sorted file list.

### Fixed

- **`--repo .` meant "the harbor checkout", not the caller's directory.** The CLI spawns child scripts with
  `cwd=ROOT`, so every relative path flag resolved against the wrong tree — `harbor skills add --repo .` wrote into
  harbor instead of the target repo. Path-valued flags (`--repo`, `--tasks`, `--slice`, `--body`, `--file`) are now
  absolutised before the cwd changes. Found by using the new command the way a human would, not the way the test
  called the function.

### Tests

- 10 new integration tests against a real local git remote: declare → sync → lock, edited copy = drift, moved source
  = drift, deleted copy named, duplicate names refused, empty subdir is an error. 120 tests total.

## [0.24.0] — 2026-12-05

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **The gate prints the project's `Open questions` under the verdict.** `MEMORY.md`'s Open questions section is the
  frontier of the work, and the gate is the one screen a session always looks at — but a green gate is also the
  moment a session stops looking. The newest three entries now print under PASS/FAIL, travel in the verdict as
  `openQuestions` (so `--json`, `--pr` and the `run` log all carry them), and are stored in the evidence record.

  They never affect pass/fail: `verify.ts` reads them best-effort, and a missing or unreadable `MEMORY.md` is
  silence, not a failure. The verdict still says exactly what the commands said.

  This is the first half of issue #4, the one the handover ranked smallest and highest value. The measured case
  behind the issue: a recipe passed all night while the same build decoded at **25 tok/s against 63 undrafted** —
  the gate was green, the work was not done, and nothing on the screen pointed at what was unresolved.

  One parser detail worth keeping: entries are joined across a hard-wrapped line. The first version printed
  "…false of `watch`. Rewriting it" — a severed clause next to PASS — because these files are wrapped by hand.

## [0.23.2] — 2026-12-05

**Action for consumers:** `harbor upgrade`.

### Fixed

- **`harbor memory add "text" --section dead-ends` wrote `text dead-ends` into the file.** The CLI joined every
  non-flag argument, so the flag's own value became part of the sentence. Positionals are now parsed properly: a flag
  and the word after it are consumed, not appended. Caught by using the command the way an agent would instead of the
  way the test happened to call the function.

## [0.23.1] — 2026-12-05

**Action for consumers:** nothing. This is harbor's own memory, not tooling.

### Added

- **`MEMORY.md` for harbor itself** — the decision log, dead ends and gotchas this repo had been holding in
  conversation instead of in the repo. Seeded with the real ones: why the merge queue waited, why attribution moved to
  the worktree config, why the agent sandbox binds only state directories, and the traps that cost time
  (`pkill` self-match, ImageMagick dropping strokes, importing a module that ends in `process.exit`, the gateway
  rejecting `--no-restore-cwd`).

Writing it was the honest test of the format: every entry had to be something a diff cannot carry.

## [0.23.0] — 2026-12-04

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **Project memory — `MEMORY.md`, append-only, read at the start of every run.** Harbor kept *what* happened in five
  places: the gate's evidence, the ledger, the queue, the branch, the review records. None of them carried *why the
  other design was rejected*, *what was already tried and failed*, or *the trap in this environment that cost a
  morning* — exactly what a session loses when it is compacted, restarted, or handed to someone else.

  ```markdown
  ## Decisions      chosen, with the reason
  ## Dead ends      tried, failed, do not retry
  ## Gotchas        environment traps
  ## Open questions unresolved, for a human
  ```

  - **A bounded summary is injected into every prompt** (~3 kB, most recent entries per section). A 40 kB file nobody
    reads is the same as no file.
  - **Append-only, and enforced.** If a line disappears between the start and end of a run, the verdict becomes
    `memory-rewritten` **even when the gate is green** — the gate cannot see that the project's own history was edited
    to fit the story. Whitespace and reordering are not deletions.
  - `harbor memory`, `harbor memory --summary`, `harbor memory add "<why>" --section dead-ends`.
  - After a passing slice the runner appends one line: `date · agent · slice · gate digest · status`. The kind of
    entry nobody can reconstruct from a diff later.

### Verified

105 tests (11 new): scaffold completeness, section-targeted inserts, removed-line and rewrite detection, reordering
tolerated, whitespace ignored, bounded summary. End to end with a stub agent: an append passes and lands on the
branch; a rewrite fails with `gate: fail (memory-rewritten)`.

## [0.22.1] — 2026-12-04

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Changed (documentation only — the code already behaved this way)

- **Invariant 2 now says what the code does.** It read *"The loop never merges. Agents open pull requests. Humans
  merge."* — which was already false of `watch` (it merges every cycle through `merge`) and contradicted the skill
  note added in 0.21.0.

  Now: *"Nothing merges without a verdict. `run` never merges. `merge` merges only what passes the gate and — when
  the recipe enables review — only what a reviewer said `merge` about. A human may still merge by hand; nothing
  requires one. The loop never merges unreviewed."*

- **README's prohibition table and protocol list** were sharpened to match: an agent must never `git merge` or
  `git push` to a trunk; `harbor merge` is the only path, and it gates what it merges.

- **The skill** no longer contradicts itself: `watch`/`merge` are the operator's policy on a *target* repo; on
  `onchainapps/harbor` itself the agent owns the lifecycle end to end.

### Note

This edit to `AGENTS.md` required the deliberate override (`--allow-protected`) and an explicit approval — a
protected contract file changing because a rule had drifted from the code is exactly the case the override exists
for.

## [0.22.0] — 2026-12-04

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`harbor watch install | status | uninstall`** — the loop starts itself. `watch` could run a project overnight, but
  something had to start it; a terminal left open is not a scheduler.

  ```
  harbor watch install --repo DIR --profile wildw_client --review-pending --max-cost-usd 2
  ```

  Writes `~/.config/systemd/user/harbor-watch-<slug>.service`, enables it, prints how to watch it. `Restart=on-failure`
  with a burst limit, so a crashed cycle retries and a giving-up loop stays down with the reason in the ledger.

- **Preflight that refuses** — a loop that dies at 02:00 looks exactly like a loop with nothing to do. Install refuses
  when:

  | check | why |
  |---|---|
  | repo not armed (no gate, or no guardrail for the profile) | an unattended agent with no leash |
  | working tree dirty | `merge` refuses a dirty tree — every cycle would stop |
  | trunk not checked out | `merge` merges into the checked-out branch |

  Run against this machine's game repo it refuses for the last two, which is the correct answer rather than a
  service that starts and immediately stalls:

  ```
  ✗ working tree is dirty — merge would refuse: ?? _wbaudit.ts
  ✗ HEAD is 'wt/play' — merge merges into the checked-out branch, so the trunk must be checked out
  ```

### Verified

Installed, started, observed a cycle in `journalctl`, uninstalled — service active, cycle logged
(`nothing pending review` → `nothing eligible`), lock released on stop. 94 tests unchanged.

## [0.20.0] — 2026-12-04

**Action for consumers:** `harbor upgrade`. No skill change.

### Added

- **`leases` — exclusive access to what a worktree cannot isolate.** A worktree isolates files; it does not isolate
  four GPUs, a serving port, or a 160 GB model container. Taken from PR #3's diagnosis, implemented rather than
  documented:

  ```json
  "leases": ["gpu:0-3", "port:8011", "container:dfly2-b6-shexpfix.rad"]
  ```

  - taken **before the guard and before any step**, released on exit including failures
  - all-or-nothing: holding three of four GPUs is worse than holding none, because the run looks like it started
  - conflict → verdict `blocked`, naming the holder: *"gpu:0-3 held by '01-x' (pid 4242)"*
  - `ports` is now sugar for `port:` leases; existing recipes keep working

  **The honesty clause:** `port:` is verified against the machine (something outside harbor may be listening).
  `gpu:`, `container:` and anything else is a lockfile that coordinates **harbor runs only** — it cannot see a process
  harbor did not start. Both are in the doc and the code comments, because a lease that claimed more would be the same
  lie as a gate that never ran.

- Invariant 3 keeps the worktree rule and gains one sentence: file isolation is not resource isolation. The two rules
  are separate because the worktree was never what stopped two runs fighting over four cards.

### Why not the PR as written

PR #3 rewrote invariant 3 to *"a worktree is required only when another live slice touches an overlapping file"* —
unenforceable (nothing tracks what a live slice touches) and it re-opens the shared-checkout class of bug this repo
already paid for. It also documented gate behaviour that did not exist: `grep leases workflow/src` returned nothing.
The idea was right; the implementation is what landed.

### Verified

94 tests (8 new): parse, port-vs-kind checking, stale-lock reclaim, all-or-nothing release, and a real second-run
conflict. Functional: gate A holding `gpu:0-3` → gate B `blocked`; after A exits, B passes.

## [0.19.0] — 2026-12-04

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **Two-author slices — `testsFirst` in a recipe.** One agent writing the test and the implementation has the same
  blind spots twice. Now, opt-in:

  ```
  A: writes the tests from Task + Acceptance + Files + research notes — never B's plan or code
  D: reviews A's tests WITH the red-run output (every bullet covered? assertions real? red for the right reason?)
  B: implements until they pass, and cannot edit them
  ```

  - **A must be red.** The tests run before any implementation exists; a green run means they do not test the
    change, and the slice stops.
  - **A's scope is enforced**, not requested: anything changed outside `testPaths` aborts before B starts.
  - **B is graded from A's commit.** `protect` then means "the implementer did not touch it" — diffing from trunk
    would have blocked the tests A legitimately added.
  - Verified the adversarial case: an implementer that appended a vacuous `expect(1).toBe(1)` to A's test was
    stopped by `guard:protected` → `protected path modified: tests/add.test.ts`.

  Requires `testCmd` and `protect` covering `testPaths`; `run` refuses without both rather than guessing.

### Why the middle ground

Blind-A writes tests that miss the point. Fully-informed-A writes tests for B's plan and loses independence. So A
gets the task and the boundary, never the implementation — and A's output is peer-reviewed with the red run as
evidence, which is the part that catches tests that would pass on an empty implementation.

### Verified

86 tests (11 new for the pure helpers: red detection, scope including the `tests-old/` false-prefix case, and the
prompt contracts). End to end with stub agents: A → red exit 1 → review merge → B → gate pass, and the cheating
variant blocked.

## [0.18.0] — 2026-12-04

**Action for consumers:** `harbor upgrade`. No skill change.

### Added

- **`harbor sync` — harbor learns what happened while nobody was looking.** Until now `review: "merged"` was only
  ever written by harbor's own `merge`, so a PR merged by a human in the forge left the ledger row `pending`
  forever, the local trunk drifted behind origin, and `intake` would re-serve a slice whose PR had already landed.

  The check is **ancestry, not a forge API**: a merged PR is a branch that is now an ancestor of `origin/<trunk>`.
  That works with GitHub, with a bare remote, and with a repo that has no remote at all.

  ```
  sync  /path/to/repo
    reference        origin/main (fetched) · local trunk fast-forwarded
    landed elsewhere 1
      · night/01-x — merged upstream, slice marked done
    still open       1: night/02-y
  ```

  - fast-forwards the local trunk before marking anything done (otherwise the task commit lands on a stale tree)
  - appends one ledger row per landed slice, and **not one per cycle** — sync runs every cycle in `watch`
  - `--prune` removes the worktree and branch once it has landed

- `watch` runs `sync` at the top of every cycle, before reviewing or draining.

### Fixed

- **Importing `merge.ts` ran its CLI.** `process.exit(await main())` was unguarded at module scope, so `sync.ts`
  — which imports `markDone` from it — executed merge's entry point and died on *"no gate for this repo"* before
  doing anything. Six modules had the same shape; all now guard on `import.meta.main`.

### Verified

75 tests (3 new, against a bare remote and a second clone standing in for "a human clicked Merge"). Idempotent:
a second sync re-reports the landed branch but re-closes nothing. Ledger row count is unchanged across two runs.

## [0.17.0] — 2026-12-04

**Action for consumers:** `harbor upgrade`. No skill change.

### Added

- **`watch --review-pending [--max-reviews N]`** — the cycle reviews the backlog before it drains. Without it,
  `--policy reviewed` parked the loop's own output and waited for an operator to type `harbor review`, which is the
  exact stall it was meant to remove.

  Cycle order is now: **review pending → drain → pick → run → gate → review → merge.**

  ```
  cycle 1 · review night/bad: reject (72ms)
  cycle 1 · review night/ok: merge (68ms)
  parked 1 branch(es) — not merged, not failed:
    · night/bad: review said reject: scope creep
  merged 1 branch(es) into main.
  ```

  Bounded to 3 reviews per cycle by default so a backlog cannot turn one cycle into an hour of model calls.

- `reviewPending()` and `pendingBranches()` are exported: reviewing the queue is a function, not a side effect of
  watching.

### Changed

- The review store path is read per call (`reviewsDir()`), so `HARBOR_REVIEWS` can point several machines or tests at
  different stores without a reload.
- A reviewer subprocess now receives `HARBOR_REVIEW_HEAD`, so anything driving it can tell branches apart.

### Verified

72 tests (2 new): an already-judged branch is not reviewed twice; `pendingBranches` finds `night/*` ahead of trunk.
Functional: two pending branches, stub reviewer rejecting one → merge parks it and lands the other.

## [0.16.0] — 2026-12-03

**Action for consumers:** `harbor upgrade`. No skill change.

### Changed

- **`merge` now consults the reviewer, not just the gate.** `--policy reviewed` (the default) refuses to merge a
  branch a reviewer rejected, and refuses one nobody reviewed. `--policy gated` restores the old behaviour: gate
  only.

  The hole this closes: `review: true` made `run` refuse to open a PR on a rejection, but the branch still sat on
  `night/*`, and `merge` — which `watch` calls every cycle — would have merged it on a green gate. The review would
  have been decorative.

- **Parked is not failed.** A branch that policy holds back is reported, not treated as an error, and `merge` exits
  0 — so the loop keeps producing instead of stalling on a queue of unreviewed branches:

  ```
  parked 1 branch(es) — not merged, not failed:
    · night/bad: review said reject: scope creep: touches unrelated files
    policy is 'reviewed'. Nothing was pushed, nothing was lost.
  ```

- `--policy` is accepted by `watch` and passed to both its drain and its post-run merge.
- `HARBOR_REVIEWS` overrides where review records live (tests no longer touch the operator's records).

### Clarification worth writing down

`run` never merges — but **`watch` does**, every cycle, through `merge`. "The loop never merges" was always too
strong: the accurate statement is *the loop never merges without a gate and, when enabled, a reviewer*. With a
human unavailable, `watch` is the mechanism that keeps going; the human is still the one who decides the policy.

### Verified

70 tests (3 new, running the real `merge.ts`): unreviewed branches park; reviewed-merge goes in while
reviewed-reject stays out; `--policy gated` merges on the gate alone.

## [0.15.1] — 2026-12-03

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>` — the skill is the change.

### Changed

- **The skill now covers the two sub-agent paths.** It says to start at `research/NOTES.md` when it exists (per-source
  summaries with one quote each and an `UNVERIFIED:` line), and that a `review` rejection is neither a failed test
  nor a thing to argue with inside the diff — read the reasons, fix the code, or put the disagreement in the PR body.
  It also states the agent may not edit the rubric, skip the review, or "verify" by assertion.

## [0.15.0] — 2026-12-03

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

Two shapes of sub-agent, both bounded by one rule: **they read and propose, they never write code.**

### Added

- **Adversarial review — `harbor review`, and `review: true` in a recipe.** A gate proves it compiles; a reviewer asks whether a maintainer would merge it. The gap between "passes CI" and "a human takes it" is about 24 points, and a read-only reviewer is the cheap way to attack it.

  - reads the diff **as text** — no checkout, no writes, nothing to corrupt
  - must answer `VERDICT: merge` or `VERDICT: reject`; anything else is `unparseable`, never a pass
  - rejects for scope creep, no test, unhandled edges, or dishonesty (weakened test, "verified" with no command)
  - with `review: true`, a rejection keeps the branch and opens no PR (`status: review-reject`)

- **Research fan-out — `--research-agents N`, and `researchNotes` in a recipe.** One summariser per fetched source, in parallel (max 6), each writing `research/<name>.note.md` with bullets, one verbatim quote, and an `UNVERIFIED: …` line. The writing agent gets short cited notes plus an explicit statement of what each source does *not* establish. `research/NOTES.md` indexes them; a failed summariser is recorded as **failed**, not dropped.

### Verified

67 tests (8 new). End to end: gate pass → review reject → no PR, branch kept; gate pass → review merge → PR path. Fan-out: 2 sources → 2 notes in parallel + `NOTES.md`, gate passed on `research/NOTES.md`.

## [0.14.0] — 2026-12-03

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`agentSandbox: "bwrap"` — the agent, not just the gate.** Gate steps could be sandboxed since 0.9.0; the agent
  had full filesystem access, and it has more tools than the gate does. Opt-in per recipe:

  ```json
  { "agentSandbox": "bwrap" }
  ```

  Read-only root, private `/tmp`, `~/.hermes` and caches bound (writable state, read-only cache), the worktree
  writable, network intact. **Everything else in `$HOME` is read-only** — the first version bound all of `$HOME`
  so hermes could keep its state, which let the agent edit every other project on the machine. That is exactly the
  kind of over-permission this flag exists to prevent, caught by writing to `$HOME` from inside the sandbox.

- Verified against a real `hermes -z` turn (`OK`, exit 0) before shipping, not only against a stub: a sandbox that
  breaks the agent is worse than none.

### Fixed

- **`run` ignored `extends`.** It parsed the recipe file directly instead of using the shared loader, so a child
  recipe never inherited `bootstrap`, `skills` or (now) `agentSandbox`. `--recipe wild-west-boot` ran without the
  `bun install` bootstrap that lives in its parent — the gate would have failed for a reason that has nothing to do
  with the change. `run` now resolves the chain like every other consumer.

### Verified

- Stub agent inside the sandbox: `home-write=DENIED`, worktree write succeeded, gate PASS.
- `hermes -z` inside the sandbox: `OK`.
- `run --recipe wild-west-boot` now logs `→ bootstrap: bun install --frozen-lockfile` (inherited).

## [0.13.0] — 2026-12-03

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>` (the skill lists the status
vocabulary).

### Added

- **`ports` in a recipe, and a `blocked` verdict.** A gate that binds fixed ports (a dev server, a websocket zone)
  could not tell "the code is broken" from "another cycle is holding 5173" — the failure arrived as a browser
  timeout deep inside smoke. Declaring the ports makes it immediate and honest:

  ```
  → ports  [5173, 8787]
     | port(s) already in use: 5173
     | Another cycle is probably running. Gates that bind fixed ports need exclusive use — stagger the intervals.
  ✗ ports blocked

  FAIL  ports-test  blocked  0.0s  (1 steps)
  ```

  Checked before the guard and before any step. `blocked` joins the status vocabulary as a fifth word: the
  environment cannot give the gate what it needs, which is neither the code's fault nor a missing binary.

- `wild-west-boot` declares `ports: [5173, 8787]` — the game's dev server and zone socket.

### Verified

59 tests (3 new: a held port is seen, a free port is not, and only the busy ones are reported). Functional: with
5173 held, the gate returned `blocked` in 0ms with zero commands run.

### Note

Editing the recipe was itself a protected change, so this release's gate needed `--allow-protected` — the first
real use of the override added in 0.10.1.

## [0.12.1] — 2026-12-03

**Action for consumers:** `harbor upgrade`. No skill change.

### Fixed

- **Two projects with the same slice slug collided in scratch files.** `.harbor/prompt-<slug>.md`,
  `usage-<slug>.json` and the merged `gate-<slug>.json` were keyed by slug alone, so `01-readme.md` in two repos
  wrote to the same files — repo A's token usage could land on repo B's ledger row. They are now keyed by
  repo + slug (`gate-repo-45d8808f-01-readme.json`).

Found by asking the question a fleet actually poses: what happens with ten of these running.

### Verified

56 tests (1 new: same slug in two repos produces different, stable, filesystem-safe keys). Functional check: two
repos, both with `01-readme.md`, produced distinct scratch recipes and both gates passed.

## [0.12.0] — 2026-12-03

**Action for consumers:** `harbor upgrade`. No skill change.

### Added

- **`harbor ledger report --repo DIR`** — cost for one project. The ledger already recorded `repo` on every row but
  reported one total across all of them, so the number that matters (cost per accepted change) was an average of
  eight unrelated projects. It now names its scope — `all repos (8)` or `repo <path>` — so the figure cannot be
  misread.
- `status` uses the same per-repo figures, so a project's status describes that project.

### Fixed

- Small costs print to four decimals everywhere, so `$0.0067` no longer becomes `$0.01` in `status` while the
  ledger shows the real number.

### Verified

55 tests (2 new): two projects with wildly different costs report `$4.00` and `$0.02` per accepted change instead of
a blended `$2.01`; repo matching resolves `/p/./a` and `/p/a` to the same project.

## [0.11.0] — 2026-12-03

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>` — the skill gained the
research rules and the gate/guardrail distinction.

### Changed

- **`doctor` and `status` now answer two questions instead of one.** `ARMED` used to mean both "a gate exists" and
  "a deny hook is wired for this profile", so a repo that was perfectly fine to work in read as broken — and a
  hookless profile looked like a missing gate.

  | line | means |
  |---|---|
  | `gate` | a verifier exists for this repo and last passed |
  | `guardrail` | a deny hook is wired for this profile |

  New verdict when the gate is fine and the guardrail is not: **`SUPERVISED ONLY — gate ok, no guardrail: fine to
  work in, not fine to leave unattended`**. `doctor --json` gained `gateOk` and `guardrailOk`.

- **`status.ready`** now means "ready to work in" (gate ok + something queued) rather than "armed". `watch` still
  refuses without a guardrail — it checks `armed`, which remains the strict conjunction.

- **The skill** documents `## Research`, the `SUPERVISED ONLY` verdict, and that an untouched template card is never
  eligible.

### Why it matters

Wiring the deny hook into an operator's own profile would have blocked `git reset --hard` and `branch -D` — the
cleanup an operator does on purpose. The hook belongs on profiles that run unattended; the wording now says so
instead of implying the repo is broken.

## [0.10.1] — 2026-12-03

**Action for consumers:** `harbor upgrade`. No skill change.

### Fixed

- **A human had no way to make a protected change.** `protect` refused recipe and template edits — correctly for an
  agent, uselessly for the operator, who must sometimes change what "done" means. Found by the 0.10.0 release
  tripping its own guard when it edited `workflow/templates/slice.md`.

  `harbor gate <recipe> --allow-protected` now records the violation as `passed` with an explicit
  `OVERRIDE: protected path(s) modified …` line in the evidence. `run` never passes the flag, so an agent still
  cannot reach it. Verified both directions, plus a test asserting the override leaves the trace.

## [0.10.0] — 2026-12-03

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`## Research` in a slice — a bounded, human-approved window on the outside world.** A slice lists URLs
  (`label = url`, `[label](url)`, or bare); the runner fetches them with the repo's own `fetch.ts` *before* the
  agent starts, writes the text to `research/`, records each result in `research/SOURCES.md`, and exports
  `HARBOR_RESEARCH_DIR`. Max 12 sources.

Why not a browser: the gate cannot verify a claim about the world. An agent that browses can return confident,
wrong API usage that typechecks and passes. What it *can* have is a fixed set of pages chosen by a human, fetched
deterministically — same slice, same inputs — that it can cite.

The prompt now says so explicitly: cite `research/SOURCES.md`, never fill a failed source from memory, and stop
with a `needs-decision` naming the URL instead of inventing an API.

### Verified

- 9 new tests (parsing three URL shapes, dedupe, cap, prose ignored; fetch into a worktree against a local
  server; a dead URL recorded as failed rather than dropped). 49 tests total.
- End to end on a scratch repo: `research: 1/1 sources` → stub agent read `$HARBOR_RESEARCH_DIR` and wrote a
  file from the fetched text → gate PASS `f97a8c97`.

### Fixed while building this

- `research/` originally reported `0/1 usable` on a **successful** fetch, because it scraped `fetch.ts`'s
  human-facing stdout. It now reads the `SOURCE`/`STATUS`/`CHARS` header that `fetch.ts` writes into each file.

## [0.9.3] — 2026-12-03

**Action for consumers:** `harbor upgrade`. No skill change.

### Fixed

- **An untouched card was eligible.** `harbor new` writes `**Status:** ready` but left the template's placeholder
  bullets (`<command>`, `<test file>`, `<observable outcome>`, `<skill>`, `<near-miss skill>`, `<title>`), and
  `substance()` only rejected the section when it still read "Mechanical, reproducible criteria only." So a card
  nobody had filled could be claimed by the loop. The section is now refused while any placeholder remains —
  no status flip needed. Reported and fixed in PR #2, verified both ways: eligible on `main` before, refused after.
- **The guard's refusal message called every protected path a "held-out test".** A protected recipe now says what
  it is: *paths a recipe lists under `protect` are a human decision*.

### Added

- **harbor gates itself** (`workflow/recipes/harbor.json`, `primary`). Its own PRs were checked by hand, so
  "bun test and tsc passed" was a claim in a PR body rather than a verdict with a digest. The recipe protects
  `workflow/recipes/`, `workflow/templates/`, `AGENTS.md` and `POINTERS.md` — a change to what "done" means is a
  human decision, and the guard now refuses it before any step runs. Verified: editing a recipe fails the gate
  in 4ms without running anything; restoring it passes in 0.9s.
- Two recipes for `HarmonicLabs/gerolamo` (`gerolamo` fast gate, `gerolamo-full` pre-merge), merged with PR #2 and
  independently run: PASS 10.2s, 264 consensus tests in 2.21s.

## [0.9.2] — 2026-12-02

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Fixed

- **A merged slice was never marked done.** The queue served the same card every cycle: the loop redid work it had
  already merged. `merge` now flips `**Status:** ready` to `done` on a successful merge and commits that as
  `harbor-runner` — the single worst failure mode an unattended loop can have, and it was live.
- **`watch` refused to start when the queue was empty.** An empty queue is a normal state for a long-running loop,
  not a disarm. It now checks `armed` rather than `ready`; "nothing eligible" is logged and the cycle ends.
- **Two loops on one repo would race.** The lock is per repo (`<repo>/.harbor/watch.lock`): a second `watch`
  refuses with the holder's pid, a stale pid from a crashed loop is reclaimed, and the lock is released on
  SIGINT/SIGTERM.

### Verified

- Lock: second instance → `another loop is already running on <repo> (pid ...)`; dead pid → `reclaiming stale lock`;
  kill → lock removed.
- Slice closure: `gate passed → ffcce24 · slice marked done`, slice file flips to `done`, next cycle reports
  `nothing eligible — queue is empty or blocked`.
- Empty queue: `watch --once` starts, drains, finds nothing, ends cleanly instead of refusing.

## [0.9.1] — 2026-12-02

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Fixed

- **Attribution did not survive a live run.** A stubbed agent was authored correctly (`wildw_client
  <wildw_client@agent.local>`) while a live unattended cycle produced commits authored by the repo's own
  `user.name`. Environment variables only reach git if whoever spawns it passes them on. The identity is now also
  written to the **worktree's own config** (`extensions.worktreeConfig` + `git config --worktree`), so it holds
  regardless of env handling and without touching the repo's shared config.

Verified with a stub that strips `GIT_AUTHOR_*` and `GIT_COMMITTER_*` before committing: the commit still reads
`wildw_client <wildw_client@agent.local>`, and the repo's own `user.name` is unchanged.

Why it matters: attribution is how you audit which commits no human has read. A ledger that says "the agent did it"
while git says "the operator did it" makes that audit worthless.

## [0.9.0] — 2026-12-02

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`run --agent <cmd>` / `watch --agent <cmd>`** — swap the model for any command. The prompt still goes to a
  file (`HARBOR_PROMPT_FILE`), so a stub can read exactly what an agent would. This is the seam that makes the
  whole loop testable without spending a token.
- **`watch` drains before it works.** At the top of each cycle it merges any `night/*` branch a previous cycle
  left behind, and **stops** if one does not pass — instead of stacking new branches on top of an unmerged one.

### Fixed

- **`run` refused to start when the repo was on `main`.** That is the correct place for the checkout to sit: the
  run always creates its own branch inside its own worktree. It now only refuses `--reuse` against a trunk branch,
  which is the case that could actually commit to trunk. Without this the loop could not run on a repo sitting on
  its trunk — the normal state.
- **`merge` treated the queue as uncommitted work.** `tasks/`, `.worktrees/` and `.harbor/` live inside the repo
  by design; an untracked `tasks/` blocked every merge forever. They are excluded from the dirty check, and the
  offending paths are printed when it does refuse.
- **`ledger` rounded a $0.0006 run to `$0.00`.** Small costs print to four decimals; a ledger that says zero for a
  non-zero run is a ledger that lies quietly.

### Verified end to end

A full unattended cycle on a scratch repo, **with a real model**, for **$0.0006**:

```
merge: nothing to merge — no 'night/*' branches ahead of main
cycle 1 · slice 01-make-out · gate pass 17ae6d20 · merge ok
out.txt: PRESENT   →   f2f6362 merge night/01-make-out
```

That is the first live `watch` cycle: pick → run → gate → merge, with no human in it.

## [0.8.1] — 2026-12-02

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>` — the skill is the thing
that changed.

### Changed

- **The skill was rewritten for 0.8.x.** It still described the "four commands" of 0.2.0. It now opens with
  `harbor status` (one command that names its own fixes), covers slices and eligibility, states that `watch` and
  `merge` belong to the operator, and points at this changelog for what an upgrade requires.

## [0.8.0] — 2026-12-02

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`harbor watch --max-cost-usd N`** — a spend ceiling for the session, measured from the ledger rather than
  estimated. Checked *before* each cycle, so a cycle never starts that the session cannot afford, and reported in
  the per-cycle log line. Without it a loop stops on failures but keeps spending.

### Verified

`--max-cost-usd 0` stops before doing any work (`spend ceiling reached ($0.0000 of $0.00 this session)`);
`--max-cost-usd 5` runs a cycle and reports `session spend $0.0000`.

## [0.7.0] — 2026-12-02

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`harbor watch --repo DIR [--profile] [--recipe] [--interval 900] [--cycles N] [--once] [--dry-run] [--no-merge] [--max-failures 3]`**
  — the loop, unattended: pick a slice → run it → merge it, then wait. Refuses to start unless `status` says READY
  (an unattended loop on an unarmed repo is the worst case), stops after N consecutive failures instead of grinding
  all night, and appends one line per cycle to `.harbor/watch.log` because stdout scrolls and evidence should not.
- **Gate steps can see the run's context:** `HARBOR_BASE`, `HARBOR_SLICE`, `HARBOR_BRANCH` are exported to every
  gate step, so a slice can scope itself (`git diff --name-only "$HARBOR_BASE"`) instead of guessing `HEAD~1`.

### Fixed

- **A dry run minted a `night/<slug>` branch**, so the next rehearsal died on "branch already exists". Dry runs now
  use a detached worktree and leave nothing behind.
- **`run` refused to run without a recipe but did not say which one.** With no `--recipe` it now resolves the repo's
  `primary` gate, and refuses with the exact `harbor init` command when there is none.
- **An unparseable gate result was reported without a reason.** It now prints the gate's own stderr — "verify:
  --recipe is required" was invisible before this, which made a broken invocation look like a failing test.

## [0.6.1] — 2026-12-02

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Fixed

- **`doctor` read NOT ARMED whenever the last gate run had failed.** One bad branch made a healthy repo look
  disarmed. Arming now means "the gate can pass": it looks for the newest *pass* inside the window and only warns
  that a later attempt failed.
- **`run --dry-run` left its worktree behind when the gate failed.** Rehearsals accumulated orphan trees — the
  exact problem harbor exists to prevent. A dry run now always cleans up, pass or fail.

## [0.6.0] — 2026-12-02

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`. Recipes are unchanged
and remain valid — the new fields are optional.

### Added

- **`extends` in recipes.** A recipe may inherit another's fields and replace only what differs. **Arrays replace,
  they never merge**: a child that sets `steps` gets exactly its own steps. `primary` is deliberately *not*
  inherited — it means "this is the default gate", which is a property of one file, not a family.
- **`harbor recipe list` / `show <name>`** — `show` prints the fully resolved recipe, so an inherited field is
  never a guess.
- **`primary: true`** on a recipe — decides which gate the loop uses, instead of the shortest-name heuristic.
  Necessary the moment a repo has three tiers: `wild-west-boot` is shorter than `wild-west-client` and used to win.
- **`harbor merge --repo DIR [--gate] [--max] [--dry-run]`** — the merge queue. Merges `night/*` branches into
  trunk in order, runs the gate **on the merged result**, and stops at the first failure, resetting trunk to
  exactly where it was. Stopping is the bisect: the first failure is the culprit. Never pushes, never force-pushes,
  refuses a dirty tree, refuses to run without a gate.
- **`sandbox: "bwrap"` in a recipe** — each step runs in bubblewrap: read-only root, the worktree bind-mounted
  writable, private `/tmp`, pid namespace, dies with parent. Network is *not* unshared, so `bun install` still
  works. Refuses to run if `bwrap` is not on PATH.
- **`harbor run --json`** — one object on stdout, all human output on stderr.

### Verified

- `extends`: 8 tests (inheritance, replacement not merge, `primary` not inherited, cycle detection, missing steps,
  bad step, override).
- sandbox, measured on a scratch repo: without it a step wrote `$HOME/sbprobe.txt`; with it the same write failed
  and the file was absent; `curl https://registry.npmjs.org` still returned 200 inside the sandbox.
- merge queue, measured: three branches, one with a failing gate — merged none of the bad one, reset trunk,
  stopped; after removing it, merged the other two and reported "nothing to merge" on a third pass.

## [0.5.0] — 2026-12-02

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`harbor queue migrate --repo DIR [--from DIR] [--dry-run] [--force]`** — moves an existing queue into the repo
  that owns it. Refuses a non-git destination ("a queue outside version control is not a queue"), refuses to
  clobber a same-named slice unless `--force`, and prints the two follow-up commands.

Needed because 0.3.0 introduced per-repo queues but left every existing queue in the wrong place. Moving them by
hand invites exactly the duplicate-slice mistake the feature exists to prevent.

### Changed

- `harbor queue` (bare) still lists the queue; `harbor queue migrate` moves it.

## [0.4.0] — 2026-12-02

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **`harbor status [--repo DIR] [--profile NAME] [--json]`** — one command that answers "am I healthy enough to
  run a slice": version and commits behind, armed or not with the blocking reason, queue depth and eligibility,
  the last verdict for that repo with its age and digest, whether the skill is installed, and the ledger's
  cost/accepted. Exit 0 ready, 1 not ready. Every check names its own fix.

An agent that has never seen this repo should run `harbor status --repo <path>` first and nothing else.

## [0.3.0] — 2026-12-02

**Action for consumers:** `harbor upgrade`, then `harbor skill install --profile <name>`.

### Added

- **Per-repo queues.** `harbor new`, `harbor slices`, and `harbor intake` take `--repo DIR`; the queue is then
  `<repo>/tasks/`, created on demand. `--repo` is authoritative: it never silently falls back to harbor's own
  queue, because that fallback is how two projects end up sharing one.
- `harbor slices --json` — machine-readable queue (`{ tasksDir, slices: [{ file, status, size, title }] }`), so an
  agent can parse instead of scrape.

### Changed

- `harbor slices` now prints the resolved queue path in its header. If you were parsing the old header, read
  `--json` instead.

### Known limits

- No merge queue. Deliberate: nothing to queue until a gate vetoes something real.
- No bwrap sandboxing: worktrees isolate files, not syscalls.
- No typed replay/read-set. Unnecessary at one slice per night.

## [0.2.0] — 2026-12-02

First tagged release. Everything below landed in the first two days of use against a real repo
(`wild_west/client`, a Babylon.js game) — four slices taken from "the gate is closed" to "merged, costed,
attributed".

### Added

- **`harbor gate <recipe>`** — the gate. Ordered shell steps, four status words (`passed` / `failed` /
  `timeout` / `tool-error`), content-addressed evidence in `.harbor/evidence/`, exit 0 / 1 / 2.
- **Held-out guard** — `protect` paths in a recipe fail the gate *before* any command runs, checking both the
  committed diff and the untracked set. An agent cannot weaken the test that grades it.
- **`harbor doctor --repo <path> [--profile X --exec]`** — ARMED / NOT ARMED with reasons: recipe exists, gate ran
  recently, skills present, deny hook **wired** into the profile (not merely present), optionally that the hook
  passes its own test.
- **`harbor intake`** — the queue refuses work: not ready, XL, no acceptance criteria, no file boundary, unmet
  dependency. Each refusal states its reason.
- **`harbor run`** — one slice end to end: worktree → agent (one headless turn) → gate → land → ledger. Never
  merges. Flags: `--dry-run`, `--keep`, `--force`, `--no-push`, `--reuse`, `--strict`, `--recipe`, `--profile`.
- **`harbor ledger`** — `runs.jsonl` plus cost per accepted change, counting failed attempts.
- **`harbor init`** — detects a repo's package manager, typecheck/test scripts, base branch (`main` vs `master`),
  and bootstrap command; writes the recipe.
- **`harbor skill install [--profile X] [--global]`** — installs `skills/devops/harbor` into a profile so an agent
  finds the gate without being told.
- **`harbor version` / `harbor upgrade`** — version, HEAD, and how far behind origin; upgrade fast-forwards only.
- **Slice-declared gate steps** — a `## Gate` section in a slice merges extra commands into the recipe, so
  acceptance is executed rather than written down.
- Recipes: `mirror-trader`, `wild-west-client` (fast), `wild-west-boot` (typecheck + smoke), `wild-west-client-bundle`.

### Changed

- `run` sets `GIT_AUTHOR_*` / `GIT_COMMITTER_*` to the profile (`wildw_client@agent.local`) and attributes its own
  tidying commits to `harbor-runner`. Before this, every commit looked like the operator's.
- `run` links the source repo's `.hermes` into the worktree and preflights every recipe skill (`repo` / `profile` /
  `missing`) instead of letting the harness die on `unknown_skill`.
- `run` distinguishes infrastructure failures from empty work: `provider-unavailable`, `skill-unavailable`,
  `quota`, `wrong-tree`, `no-work`.
- `run` records token usage and cost from `hermes --usage-file` into the ledger.

### Fixed

- `HEAD..HEAD` is always zero commits — the base is resolved to a SHA before the worktree exists.
- A worktree is born empty: recipes carry `bootstrap`, and `run` executes it before the agent.
- `--no-restore-cwd` is rejected by the gateway and made the agent fail instantly; removed.
- A slice `## Gate` line written in markdown backticks parsed as the step id `-types`; backticks stripped.
- `doctor` reported ARMED on file presence alone (issue #1); now checks wiring, behaviour, and drift.

### Known limits

- No merge queue. Deliberate: nothing to queue until a gate vetoes something real.
- `tasks/` is global to the clone — one queue per harbor checkout.
- No bwrap sandboxing: worktrees isolate files, not syscalls.
- No typed replay/read-set. Unnecessary at one slice per night.

## [0.1.0] — unreleased

Never tagged. The pre-release state: gate, guard, and doctor only.
