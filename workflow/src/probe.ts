#!/usr/bin/env bun
/**
 * probe.ts — the two things a step can say beyond "exit 0": a measured number and a golden comparison.
 *
 * The gate records measurements; it does not judge them. Is 1.2x enough? That policy belongs in the script whose diff a
 * human reviews, not in an expression language inside a recipe. A recipe that could carry `a >= 1.2 * b` is a recipe
 * nobody can audit six months later.
 */

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Step } from "./recipe.ts";

/**
 * Pull numbers out of a step's output. Named groups are the names; a bare capture group is named from the text before
 * `=` in the match (`spec5_toks_per_s=61.2` → `spec5_toks_per_s: 61.2`).
 */
export function captureMetrics(pattern: string, output: string): Record<string, number> {
  const out: Record<string, number> = {};
  let re: RegExp;
  try {
    re = new RegExp(pattern, "g");
  } catch {
    throw new Error(`capture is not a valid regex: ${pattern}`);
  }
  for (const m of output.matchAll(re)) {
    const groups = m.groups ?? {};
    const named = Object.keys(groups);
    if (named.length) {
      for (const n of named) {
        const v = Number(groups[n]);
        if (Number.isFinite(v)) out[n] = v;
      }
      continue;
    }
    const v = Number(m[1] ?? m[0]);
    if (!Number.isFinite(v)) continue;
    const name = (m[0].split("=")[0] ?? "").trim().replace(/[^A-Za-z0-9_.-]+/g, "_") || "value";
    out[name] = v;
  }
  return out;
}

/**
 * Compare the file a step produced against its golden.
 *
 * No `tol` → exact bytes (a decoder dump either matches or it does not). With `tol` → same count of numbers, and each
 * within `tol` relative difference, which is what a float dump needs. The first run has no golden: accepting one is an
 * explicit act (`HARBOR_UPDATE_GOLDEN=1`), never an accident.
 */
export async function compareGolden(
  repo: string,
  step: Pick<Step, "golden" | "probe" | "tol">,
): Promise<{ golden: string; ok: boolean; detail: string }> {
  const goldenRel = step.golden!;
  const probeRel = step.probe ?? goldenRel;
  const goldenAbs = resolve(repo, goldenRel);
  const probeAbs = resolve(repo, probeRel);

  if (!existsSync(probeAbs)) {
    return { golden: goldenRel, ok: false, detail: `probe file not produced: ${probeRel}` };
  }
  if (process.env.HARBOR_UPDATE_GOLDEN === "1") {
    await mkdir(dirname(goldenAbs), { recursive: true });
    await Bun.write(goldenAbs, Bun.file(probeAbs));
    return { golden: goldenRel, ok: true, detail: `golden updated from ${probeRel}` };
  }
  if (!existsSync(goldenAbs)) {
    return {
      golden: goldenRel,
      ok: false,
      detail: `golden missing: ${goldenRel} — accept it with HARBOR_UPDATE_GOLDEN=1 (then review the diff)`,
    };
  }

  const probe = new Uint8Array(await Bun.file(probeAbs).arrayBuffer());
  const golden = new Uint8Array(await Bun.file(goldenAbs).arrayBuffer());
  const tol = step.tol === undefined ? null : Number(step.tol);

  if (tol === null || !Number.isFinite(tol)) {
    const same = probe.length === golden.length && probe.every((b, i) => b === golden[i]);
    return {
      golden: goldenRel,
      ok: same,
      detail: same ? `exact match (${probe.length} bytes)` : `bytes differ (probe ${probe.length} vs golden ${golden.length})`,
    };
  }

  const numbers = (buf: Uint8Array) =>
    new TextDecoder().decode(buf).match(/-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g)?.map(Number) ?? [];
  const a = numbers(probe);
  const b = numbers(golden);
  if (a.length !== b.length) {
    return { golden: goldenRel, ok: false, detail: `numeric count differs (probe ${a.length} vs golden ${b.length})` };
  }
  let worst = 0;
  let at = -1;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i]! - b[i]!) / Math.max(1, Math.abs(b[i]!));
    if (d > worst) {
      worst = d;
      at = i;
    }
  }
  return {
    golden: goldenRel,
    ok: worst <= tol,
    detail: `${a.length} values, worst rel diff ${worst.toExponential(2)} at [${at}] (tol ${tol})`,
  };
}
