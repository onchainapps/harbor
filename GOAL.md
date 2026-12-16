GOAL: Close the audit criticals before the first mainnet block (epoch 675, 2026-12-20 21:44Z): (1) the block store validates its index and tail on every read and refuses a second writer (directory lock); (2) the mempool fails closed - no unvalidated admission or forging path; (3) Dijkstra sub-transactions are validated by the SUBLEDGER rules and is_valid=false Dijkstra transactions run the always-run phase-1 rules.

Measured context (AUDIT.md, 2026-12-14; commit 53ab351 HEAD; mainnet producer live on AOT + praos + strictDatum):
- Slice 6 (storage): src/storage/chunkStore.ts parseIndex (140-163) and readBlockBytes/tip (250-281) trust the secondary/primary indices without validation - zero-length, duplicate-slot and orphan tail entries are served (the 2026-12-11 nonce incident root cause; only the nonce replay uses selectedChainFromTip 855c51b). No directory lock (chunkStore.ts:99-106; volatileStore.ts:75-81). recoverTail (318-345) can truncate a whole chunk to 0 if the primary index is unreadable. Hash index not rewritten after truncateAfter (478-511 vs 537-541). Volatile put ignores short writes (189-195).
- Slice 5 (mempool): fail-open path - mempool init failure is caught and the node continues with unvalidated txs (src/network/index.ts:331-334); N2N appends to SharedMempool when no mempool (N2NTxSubmissionHost.ts:117-130); N2C appendUnvalidated (LocalTxSubmitHost.ts:100-103); BlockProducer forges from SharedMempool with only txSanity when mempoolSnapshot is absent (BlockProducer.ts:636-656). mempool.validate:false selects the same path.
- Slice 2 (Dijkstra): SUBLEDGER incomplete for sub-txs - child scripts/Plutus, child required datums, child metadata binding; phase-2 runs only when the top-level tx has redeemers (dijkstraRules.ts:26,254; txRules.ts:151; blockRulesPure.ts:608). is_valid=false Dijkstra tx skips the always-run phase-1 rules except collateral (blockRulesPure.ts:505-511). Dingo references: ledger/dijkstra_required_datum_test.go, dijkstra_child_metadata_test.go, dijkstra_validity_scoping_test.go, dijkstra_invalid_tx_governance_test.go.

Steps:
1. Storage read path: parseIndex/readBlockBytes validate every entry (offsets strictly increasing, non-zero length, within the file, slot within the chunk's slot range, no duplicate slot); tip() returns only the last valid entry; readBlockBytes refuses invalid entries (recoverTail stays the only repair path). Directory lock: an exclusive lock file taken by ChunkStore.open/VolatileStore.open when not readOnly (second writer refused with a clear error; released on close/process exit). recoverTail: an unreadable primary must not zero a chunk - fall back to the secondary/valid entries or fail loudly. truncateAfter/pruneRewrite rewrite the hash index. Volatile put loops on short writes. Tests: torn-tail fixtures (zero-length/duplicate/orphan) are never served; second open refused; recoverTail with a corrupt primary keeps the blocks.
2. Mempool fail-closed: with no validating mempool (init failure or validate:false) N2N/N2C/API admission is refused and the producer refuses to forge from an unvalidated pool (fail with a clear log). Tests: no mempool -> no acceptance; producer with dryRun/pool without snapshot refuses.
3. Dijkstra: SUBLEDGER rules for sub-transactions' scripts (phase-2 evaluation of child bodies, redeemer index mapping), required datums, metadata binding; for is_valid=false Dijkstra txs run the always-run phase-1 rules (fee/inputs/witnesses/etc. as Dingo's dijkstra_validity_scoping_test does). Tests mirroring the Dingo cases.

Standing orders: harbor gate gerolamo before the first edit and after the last; evidence only; do not touch protected paths (src/config/*/); no push without Mike's go; commit per task with the gate digest.

DONE WHEN:
CHECK: harbor gate gerolamo
CHECK: bun test ./src --timeout 30000
CHECK: bun test tests/e2e/suite.test.ts
CHECK: git status --porcelain --untracked-files=no

---

**ACHIEVED** 2026-12-15 — audit criticals closed: storage tail validation+dir lock+recoverTail+hash index (ee2a5df, 0dc52f6, 4d6a8e8, 481ef43), mempool fail-closed (6657a8f), Dijkstra is_valid=false always-run rules (2efff45), SUBLEDGER sub-tx phase-2 (89dbb42), child required datums (311f40f), child metadata binding (d84e9db); gate 4bffc53b5614c2b9, full suite 1658 pass, e2e 9 pass / 1 skip
