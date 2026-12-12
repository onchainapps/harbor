GOAL: Gerolamo preprod runs the latest HEAD as an AOT build and a live e2e suite (transactions, Plutus, collateral, datum edges) passes against it, before the mainnet BP cutover.

Measured context (2026-12-12):
- Preprod VM .190 (Gerolamo VM 113, user `bakon`, key `id_ed25519`): docker containers gerolamo-preprod-producer / gerolamo-preprod-relay / gerolamo-dingo93, up 4 days, image built from the repo Dockerfile with `bun src/index.ts` (JIT, oven/bun:1.4.2), version 0.0.1-dev16 - i.e. BEFORE 855c51b/2d4bfa5/1961bf0. Relay API on 192.168.1.190:3050 (3050->3030), N2N 3011->3001, n2n-ws 3014. Producer container has its own API port (read from compose).
- Repo HEAD night/26-past-horizon 4e22077: nonce replay + self-check, issues 3/4, explorer fix; suite 1610 pass; gate 15088a25e75ebd11. No e2e suite exists (only scripts/*-smoke.ts).
- Mainnet BP cutover is blocked on the Haskell cnode stop (sudo password on .110) and should wait for this suite: the mempool Data-decode gap (issues 1/2, upstream cbor/plutus-data) can put a tx in a block that other nodes reject.
- AOT: the bun-aot skill recipe (canary Bun, `bun build --compile --aot` / `bun compile`, `--asset package.json`); the JIT standalone fails on explorerWorker/validationWorker dynamic imports, the AOT compiler handles them. Build on the deployment platform (x86-64 Debian).

Steps:
1. Preprod upgrade: sync the repo tree into the .190 build context, rebuild the gerolamo image from HEAD, restart producer + relay, verify version/build info at the API, tip, producer schedule/forging, and the nonce/self-check metrics.
2. AOT image: add a Dockerfile AOT stage (canary Bun, `bun build --compile --aot ./src/index.ts --outfile /app/gerolamo-aot --asset package.json`), tag `gerolamo:aot`, run the producer on it; verify `--help`, startup, tip, and that the producer still schedules/forges. Keep the JIT image for rollback.
3. e2e suite `tests/e2e/` (bun test, live node via E2E_URL, skipped unless set): funded preprod key from E2E_SKEY_FILE (gitignored), tx build/sign with @harmoniclabs/cardano-ledger-ts + crypto.
   Cases: (a) simple ADA transfer -> 202, included in a block, /utxo shows the output; (b) garbage CBOR -> 4xx; (c) report datum triggers (d8 02 / 5f5f) -> refused (currently accepted: the known gap, the test must fail until the re-vendor); (d) Plutus V1/V2 always-succeeds -> phase-2 valid, included; (e) always-fails -> phase-2 invalid, collateral spent, not in chain, resubmission after inclusion refused (issue 4); (f) inline datum roundtrip via /utxo; (g) duplicate submission and mempool rejection.
4. Wire the suite into the harbor gate only when E2E_URL is set (keep the unit suite hermetic), and record the preprod evidence.

Standing orders:
- harbor gate gerolamo before the first repo edit and after the last; never edit the recipe/AGENTS/POINTERS.
- Remote state verified with docker/journal/metrics on the host, never a claim.
- Preprod only for transactions; nothing on mainnet. The Haskell BP stays the mainnet producer until the cutover.
- No push without Mike's go.

DONE WHEN:
CHECK: harbor gate gerolamo
CHECK: bun test ./src --timeout 30000
CHECK: bun test tests/e2e/suite.test.ts
CHECK: git status --porcelain --untracked-files=no
