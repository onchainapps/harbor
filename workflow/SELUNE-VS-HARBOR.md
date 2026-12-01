# Selûne vs harbor — what ports to TypeScript, what doesn't, what we should steal

Read from the source, not the marketing: `~/Dev/HarmonicLabs/selune` (clone at 2026-12-01) plus the
[README](https://github.com/CharlesHoskinson/selune) and `plugins/language-adapters/typescript.adapter.json`.

---

## 1. What Selûne actually is

Nine mechanisms, in dependency order:

| # | Mechanism | What it does |
|---|---|---|
| 1 | **Cell** | a locked, detached git worktree with a private object store; agent commands run inside `bwrap` |
| 2 | **Typed edits** | agents submit `Rename`, `ReplaceBody`, `ChangeSignature`, `AddDependency` … not free-form writes |
| 3 | **Read set + digests** | each plan records the definitions it looked at and the digest it saw: `if:sha256:` for interface, `body:sha256:` for body |
| 4 | **Propose → validate** | `agentic propose` builds a candidate tree; `agentic validate` runs the integrity gate, `moon check`, `moon test`, each in the sandbox |
| 5 | **Evidence records** | content-addressed by SHA-256, one record per check, verdict from a fixed set of ten words; commit recomputes every hash and refuses altered records |
| 6 | **Typed replay** | if the branch moved between read and commit, re-apply the operations on the new head, re-validate only affected deps, re-run only affected tests |
| 7 | **CAS commit** | branch advance is compare-and-swap; status is `replayed_and_committed` / `conflict` / `rejected` |
| 8 | **Held-out tests** | `held_out_tests/` cannot be changed by an agent; weakening a test needs a token from a reviewer who never saw the diff |
| 9 | **MARS obligations** | an obligation language (`obligations.mars`) stating requirements, policies and evidence; `moon prove` for Z3/Quint/Lean goals |

## 2. What is language-bound and what is not

| Mechanism | Bound to MoonBit? | Note |
|---|---|---|
| Cell / worktree / bwrap | **No** | plain git + a sandbox; works for any repo |
| Held-out tests + token gate | **No** | pure path policy |
| Evidence records + hashes | **No** | hashing a verdict is language-agnostic |
| CAS commit / queue | **No** | git's compare-and-swap |
| Typed edits | **Partly** | needs a language server + codemod API. *TS has the best of these* (`ts-morph`, TS compiler API) |
| Interface/body digests | **Partly** | MoonBit uses `moon info`. TS equivalent: emitted `.d.ts` + normalized AST — **and Selûne already specifies exactly that** |
| Typed replay | **Mostly** | the engine lives in MoonBit (`libs/cli`, `libs/queue`); an adapter declares support but the replay logic is MoonBit |
| Compiler fact store (SQLite) | **Yes, today** | built from `moonc` facts; TS would use `scip-typescript` (**also already specified**) |
| MARS obligations | **Yes** | the MARS compiler is MoonBit (`libs/mars`) |
| Z3/Quint/Lean proofs | **Yes** | only meaningful because MARS emits them |

**The important find:** `plugins/language-adapters/typescript.adapter.json` already exists. Selûne considers
TypeScript a first-class target for the gate half of the platform:

```json
"trust_tier": "tier_b_lsp_scip",
"fact_extractor": { "command": "scip-typescript" },
"validator": { "check_cmd": ["npx","tsc","--noEmit"], "test_cmd": ["npm","test"] },
"edit_capabilities": { "supported_ops": ["Rename","ReplaceBody","ChangeSignature",…], "structural_ast_edits": true },
"evidence_mapping": { "pass_status": "passed", "missing_tool_status": "tool-error", "no_silent_upgrades": true }
```

So "TypeScript-centric" is not a rewrite of Selûne's ideas — it is *already a declared tier*. What you cannot
run on a TS repo is the MoonBit half: MARS, the proof kernels, and the replay engine.

## 3. What harbor already has, and the delta

| Selûne mechanism | harbor today | Delta |
|---|---|---|
| Cell (worktree + sandbox) | invariant #3, one slice one worktree | no `bwrap`. Local sandbox is a worktree, not a jail |
| Gate (check + test) | `verify.ts` + recipes ✅ | recipes are the adapter; no `.d.ts` digesting |
| Evidence | JSON per run, timestamped ✅ | **not content-addressed**, no verdict enum, no hash recompute on use |
| Held-out tests | ❌ | cheap to add, high value |
| CAS commit | ❌ | the human merges, so git's own CAS is doing the work |
| Typed edits | ❌ | agents write files freely |
| Replay | ❌ | unnecessary at 1 slice/night |
| Obligations | ❌ | `slice.md` Acceptance is prose |

## 4. Recommendation — adopt four, postpone two, skip three

### Adopt now (cheap, and they fix real holes)

1. **Verdict enum + `tool-error` distinction.** A missing binary is not a failing test. Today `exit 127` and
   `exit 1` are both "fail"; Selûne separates `failed` / `timeout` / `tool-error` / `unknown`, which is what
   stops you chasing a phantom test failure at 02:00.
2. **Content-addressed evidence.** SHA-256 over the verdict body, digest in the filename, recomputed when read.
   Turns the evidence directory from "a pile of JSON" into something an agent cannot quietly edit into a pass.
3. **Held-out path guard.** Recipe declares `"protect": ["tests/held-out/", "obligations/"]`; the gate fails if
   the diff touches them. This is the single highest-leverage line in Selûne and it costs ~20 lines here.
4. **Obligations as a slice field.** `## Obligations` in `slice.md`: machine-checkable assertions that map 1:1
   to a gate step. TS gives us three cheap oracles Selûne pays Z3 for: `tsc` strictness, `fast-check`
   properties, and schema validation (`zod`/`arktype`) at runtime boundaries.

### Postpone (needs a problem we don't have yet)

5. **Typed edits + read-set replay.** This exists because agents race on one branch. harbor is one slice per
   night with a human merge gate, so the race does not occur. Revisit at `--max 3`.
6. **bwrap sandboxing.** A worktree isolates files, not syscalls. Worth it the moment an agent runs untrusted
   commands; not worth it for a nightly loop on your own repos.

### Skip

7. **MARS / Z3 / Quint proofs.** MoonBit-native, and the research says the value is in *cheap* oracles. TS has
   no equivalent worth building.
8. **The MoonBit compiler fact store.** `scip-typescript` exists if we ever need symbol-level impact analysis;
   today the gate runs fast enough that "rerun the tests" is cheaper than "compute the affected set".
9. **A second platform.** harbor stays a gate + queue + ledger. Selûne is a platform; we need a checkpoint.

## 5. The one-line answer

**Yes, and TypeScript is the easier target for the half of Selûne we actually need** — typed edits via
`ts-morph`, interface digests via emitted `.d.ts`, facts via `scip-typescript`, gate via `tsc` + `bun test`.
Selûne's TypeScript adapter proves the design; harbor already implements the gate. The four cheap adoptions
above close the meaningful gap in an afternoon, and the expensive parts (replay, proofs) are solving problems
that arrive with concurrency and formal requirements — neither of which we have.

**Where Selûne is ahead and we should not pretend otherwise:** content-addressed evidence with hash
verification, held-out test protection, and the discipline of a pinned toolchain digest (`tc:sha256:`) carried
into every record.
