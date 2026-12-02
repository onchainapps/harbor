# harbor — status report

Generated 2026-12-02. Everything below is measured on this machine, not intended.

---

## 1. Where it stands

**`harbor` is a working verification layer with a single-shot runner.** Gate, guard, queue, ledger, arming
check, recipe generation, and one-slice orchestration all function and have all been exercised against real
repos. Four slices have been through it; three are merged.

| | |
|---|---|
| repo | https://github.com/onchainapps/harbor (private) |
| HEAD | `0d17ee6` · 26 commits · clean · main == origin/main |
| code | 2,022 lines TypeScript, ~330 of them tests · zero runtime dependencies |
| docs | 15 files + an installable skill (`skills/devops/harbor`) |
| tests | 28 pass, 0 fail (9 fetch · 5 guard · 14 queue) |
| recipes | 4 — `mirror-trader`, `wild-west-client`, `wild-west-boot`, `wild-west-client-bundle` |
| evidence | 134 verdict records |
| ledger | 11 runs · 6 passed · 5 failed · 1 merged · $0.02 spend · **cost/accepted $0.02** |
| open issues | 0 (#1 fixed in `e409552`, closed) |

## 2. What actually works (each verified, with the command that proves it)

| Capability | Command | Proof |
|---|---|---|
| Run a gate | `harbor gate <recipe>` | `mirror-trader` PASS 17.0s · `wild-west-client` PASS 4.3s |
| Held-out guard | `protect` in recipe | 5 integration tests: committed edit, untracked new file, missing base → all fail correctly |
| Verdict vocabulary | `--pr` / `--json` | `passed` / `failed` / `timeout` / `tool-error` distinguished; digest in the filename |
| Queue refusal | `harbor intake` | refuses not-ready, XL, no acceptance, no file boundary, unmet deps — each with a reason |
| One slice end to end | `harbor run` | worktree → agent → gate → land; `--dry-run`, `--keep`, `--force`, `--no-push` |
| Cost accounting | `harbor ledger` | real: 4,276,142 tokens · $0.0094 for slice 01; cost/accepted now $0.02 |
| Arming check | `harbor doctor --profile X --exec` | wired + behaviour + drift; ARMED for `wildw_client`, NOT ARMED for `default` |
| Recipe generation | `harbor init` | detected npm vs bun, main vs master, bootstrap + steps |
| Continue a branch | `--reuse` | resumed slice 01 after a wrong-tree run without losing commits |
| Slice-declared gate steps | `## Gate` in the slice | merged into the recipe — acceptance is executed, not written down (L8) |
| Isolation failure named | `wrong-tree` status | reports "committed in the source repo" instead of "no work" |
| Agent-discoverable | `harbor skill install --profile X` | `hermes -p wildw_client skills list` → `harbor · devops · enabled` |

## 3. What it has done on a real project

**`wild_west/client`** — a Babylon.js game, 50+ worktrees, 245 kanban cards of history.

| Slice | Agent | Result |
|---|---|---|
| `00-fix-babylon-import` | don-hermes | 1-line fix, `e5ab2f9`, **merged** |
| `02-smoke-dev-ticket` | wildw_client | +310 lines, gate PASS, **merged** `2312f6d` |
| `01-protocol-guards` | wildw_client | 28/28 types (was 10), 91 tests, +788 lines, **merged** `b4f4584` |
| `03-wire-guard` | wildw_client | one call site in `server/index.ts`, gate has 4 steps incl. two greps |

Slice 02 is the case study that matters: `bun run smoke` had been failing for an unknown period. The agent
found a previously-adopted launch profile in the repo's own research directory that had never landed on `play`,
adopted it, and seeded a real account through the normal login API instead of adding an auth bypass. Root cause
of the final failure was a **30s boot ceiling against a measured 36.6–39.7s boot**.

Post-merge, on `wt/play`:

```
bun run smoke → pass: true, failures: [], renderer: webgpu, harness ready 39071ms
```

That means `smoke` can now become the middle gate tier: **typecheck 4.3s → boots ~40s → bundle 525s.**

## 4. What does not work, or is not built

| Gap | Consequence |
|---|---|
| ~~`--reuse`~~ | built — resumes an existing `night/*` branch |
| ~~token capture~~ | built — `--usage-file` → ledger rows carry tokens + cost |
| ~~gate ≠ acceptance~~ | built — `## Gate` steps run inside the gate (L8); it caught a failing coverage test the old gate called green |
| ~~`run` ignores `doctor`~~ | built — runs the arming check; `--strict` refuses on unarmed |
| **Per-slice `## Gate` parser** | markdown backticks once produced the id `-types`; fixed, but the parser is still line-based |
| Merge queue | not built, deliberately: nothing to queue until a gate vetoes something real |
| Per-repo task queues | `tasks/` is global to the clone |
| bwrap sandboxing | worktrees isolate files, not syscalls |
| Replay / typed edits | unnecessary at one slice per night |
| `client/` still drifts | the leftover checkout carries 3 commits from the wrong-tree run and pre-existing dirty files; `client/.hermes` is still untracked |

## 5. The lessons, as code

Eight recorded in `workflow/LESSONS.md`, each from a real failure:

| # | Lesson |
|---|---|
| L1 | A sweep ate the canonical tree — name the tree **before** pruning |
| L2 | An 8.5-minute gate is not a gate — split fast / pre-merge |
| L3 | The deny list already existed — audit before building |
| L4 | A worktree is born without `.hermes` — link it, and preflight skills |
| L5 | `HEAD..HEAD` is always zero commits — resolve the base to a SHA |
| L6 | The agent chased a step the slice had ruled out — bound it with a timeout, not prose |
| L7 | A gate step that needs credentials is not a gate step |
| L8 | The gate passed and the slice was not done — a recipe gate is the floor, not the acceptance |

## 6. Awaiting you

1. **`client/` still drifts** — three commits from the wrong-tree run sit on `wt/t_86bdd369`, plus pre-existing
   dirty files and an untracked `.hermes/`. Either the tree gets retired or `.hermes` gets tracked; both are your
   call.
2. **Fold `smoke` into `wild-west-client`** — `wild-west-boot` exists and passes in 38.7s; making it the default
   is a policy change, not a technical one.
3. **`harbor skill install --global`** — currently installed for `wildw_client` only. Global is one command when
   you want every profile to know the gate exists.

## 7. Honest assessment

The verification half is done and it is the half that matters. The orchestration half is one runner and a
ledger: enough to run a slice a night, not enough to run a fleet — the correct stopping point while the merged
count is three and cost-per-accepted-change has just become measurable at **$0.02**.

Four things it has actually changed on the game: 58 orphan worktrees reclaimed, a smoke test root-caused to a
30-second timeout pretending a 39-second boot was a hang, 788 lines of inbound validation that the server now
calls on every message, and one honest number where there used to be a guess.
