#!/usr/bin/env bun
/**
 * ledger.ts — runs.jsonl: what happened, what it cost, and the one number that survives comparison.
 *
 * Cost per accepted change = (execution + review cost of the batch) / accepted changes, counting failed
 * attempts and retries. Almost nobody publishes it, which is why almost nobody can tell whether their
 * factory is worth running.
 *
 * Usage:
 *   bun workflow/src/ledger.ts append --json '<record>'
 *   bun workflow/src/ledger.ts report [--json]
 *
 * Record shape (all optional except slice/verdict):
 *   { slice, recipe, repo, verdict: "pass"|"fail", status, digest, ms, tokens, costUsd, pr?, review? }
 *   review: "merged" | "rejected" | "pending"
 */

import { existsSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const LEDGER = process.env.HARBOR_LEDGER ?? join(ROOT, "runs.jsonl");

export interface RunRecord {
  ts?: string;
  slice: string;
  recipe?: string;
  repo?: string;
  verdict: "pass" | "fail";
  status?: string;
  digest?: string;
  ms?: number;
  tokens?: number;
  costUsd?: number;
  pr?: string;
  review?: "merged" | "rejected" | "pending";
  /** Set when the worktree carried uncommitted work at cleanup: where it went, and the patch that survives it. */
  salvaged?: { branch?: string; patch?: string; files?: number };
}

export async function append(record: RunRecord): Promise<RunRecord> {
  const row = { ...record, ts: record.ts ?? new Date().toISOString() };
  await appendFile(LEDGER, `${JSON.stringify(row)}\n`);
  return row;
}

export interface Summary {
  runs: number;
  passed: number;
  failed: number;
  merged: number;
  rejected: number;
  pending: number;
  totalCostUsd: number;
  totalMs: number;
  /** The number that matters: what one merged change actually cost, failures included. */
  costPerAcceptedChange: number | null;
}

export function summarise(rows: RunRecord[]): Summary {
  const sum = (f: (r: RunRecord) => number) => rows.reduce((a, r) => a + (f(r) || 0), 0);
  const merged = rows.filter((r) => r.review === "merged").length;
  const totalCostUsd = sum((r) => r.costUsd ?? 0);
  return {
    runs: rows.length,
    passed: rows.filter((r) => r.verdict === "pass").length,
    failed: rows.filter((r) => r.verdict === "fail").length,
    merged,
    rejected: rows.filter((r) => r.review === "rejected").length,
    pending: rows.filter((r) => !r.review || r.review === "pending").length,
    totalCostUsd,
    totalMs: sum((r) => r.ms ?? 0),
    costPerAcceptedChange: merged > 0 ? totalCostUsd / merged : null,
  };
}

/** Rows for one repo. Paths are resolved so `/x/./y` and `/x/y` are the same project. */
export function filterByRepo(rows: RunRecord[], repo: string): RunRecord[] {
  const target = resolve(repo);
  return rows.filter((r) => r.repo && resolve(r.repo) === target);
}

function money(v: number): string {
  // A run that costs $0.0006 is not "$0.00" — rounding small numbers to two places is how a ledger lies quietly.
  return `$${v > 0 && v < 0.01 ? v.toFixed(4) : v.toFixed(2)}`;
}

export async function readLedger(): Promise<RunRecord[]> {
  if (!existsSync(LEDGER)) return [];
  const text = await Bun.file(LEDGER).text();
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l) as RunRecord;
      } catch {
        return null;
      }
    })
    .filter((r): r is RunRecord => r !== null && typeof r.slice === "string");
}

/* ------------------------------------------------------------------- main */

if (import.meta.main) {
  const [cmd, ...rest] = Bun.argv.slice(2);
  const arg = (n: string) => {
    const i = rest.indexOf(n);
    return i >= 0 ? rest[i + 1] : undefined;
  };

  if (cmd === "append") {
    const raw = arg("--json");
    if (!raw) {
      console.error("usage: ledger.ts append --json '<record>'");
      process.exit(2);
    }
    let rec: RunRecord;
    try {
      rec = JSON.parse(raw) as RunRecord;
    } catch {
      console.error("ledger: --json is not valid JSON");
      process.exit(2);
    }
    if (!rec.slice || !rec.verdict) {
      console.error("ledger: record needs 'slice' and 'verdict'");
      process.exit(2);
    }
    const row = await append(rec);
    console.log(JSON.stringify(row));
    process.exit(0);
  }

  if (cmd === "report" || cmd === undefined) {
    const all = await readLedger();
    // Cost is per repo. A shared total across eight projects is an average of nothing — this is the same mistake
    // as the global task queue, one level down.
    const repoArg = (() => {
      const i = rest.indexOf("--repo");
      return i >= 0 ? rest[i + 1] : undefined;
    })();
    const rows = repoArg ? filterByRepo(all, repoArg) : all;
    const s = summarise(rows);
    const scope = repoArg ? `repo ${resolve(repoArg)}` : `all repos (${new Set(all.map((r) => r.repo ?? "?")).size})`;
    if (rest.includes("--json")) {
      console.log(JSON.stringify({ ledger: LEDGER, scope, summary: s, rows }, null, 2));
      process.exit(0);
    }
    if (rows.length === 0) {
      console.log(`ledger  ${LEDGER}\n  ${scope}: nothing recorded yet`);
      process.exit(0);
    }
    const mins = (s.totalMs / 60000).toFixed(1);
    console.log(`ledger  ${LEDGER}\n  scope: ${scope}\n`);
    console.log(`  runs            ${s.runs}`);
    console.log(`  gate passed     ${s.passed}   failed ${s.failed}`);
    console.log(`  merged          ${s.merged}   rejected ${s.rejected}   pending ${s.pending}`);
    console.log(`  spend           ${money(s.totalCostUsd)}   gate time ${mins} min`);
    console.log(
      `  cost/accepted   ${s.costPerAcceptedChange === null ? "n/a (nothing merged yet)" : money(s.costPerAcceptedChange)}`,
    );
    console.log("\n  slice                          verdict  review     cost     digest");
    for (const r of rows.slice(-12)) {
      console.log(
        `  ${r.slice.slice(0, 28).padEnd(30)} ${r.verdict.padEnd(8)} ${(r.review ?? "pending").padEnd(10)} ${money(r.costUsd ?? 0).padEnd(8)} ${r.digest ?? "-"}`,
      );
    }
    process.exit(0);
  }

  console.error(`ledger: unknown command '${cmd}'`);
  process.exit(2);
}
