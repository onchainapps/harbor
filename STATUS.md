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
| HEAD | `463cf88` · 37 commits · six tagged releases (v0.2.0 → v0.6.1) |
| code | 2,922 lines TypeScript across 14 source files · zero runtime dependencies |
| docs | 16 files + an installable skill (`skills/devops/harbor`) + CHANGELOG |
| tests | 39 pass, 0 fail (9 fetch · 5 guard · 14 queue · 8 recipe · 3 ledger/locate) |
| commands | gate · status · doctor · init · intake · slices · new · run · **watch** · merge · recipe · queue migrate · ledger · skill · version · upgrade · lesson |
| recipes | 4, three of them one `extends` chain (`wild-west-boot` and `-bundle` inherit `wild-west-client`) |
| evidence | 236 verdict records |
| ledger | 24 runs · 12 passed · 12 failed · 6 merged · $0.03 spend |
| open issues | 0 |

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
| ~~recipe duplication~~ | built — `extends` + `primary`; three wild-west recipes are now one base and two children |
| ~~merge queue~~ | built — `harbor merge` gates the merged result and stops at the first failure |
| ~~sandboxing~~ | built — `sandbox: "bwrap"`, verified blocking writes outside the worktree while keeping network |
| ~~`--json` everywhere~~ | built for gate · status · slices · intake · doctor · run |
| Per-machine queue config | `tasks/` lives in the repo now, but a repo with an unusual layout still needs `--tasks` |
| Typed replay / read-set | still unnecessary at one slice per night |
| Fleet concurrency | `run` is one slice at a time by design; `--max` exists only on `merge` |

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
