#!/usr/bin/env bun
/**
 * provenance.ts — promotion must prove it carries the incumbent's feature set.
 *
 * The failure this exists for: the daily was rebuilt from the exact source commit named in `MANIFEST` plus one hunk,
 * and the rebuild silently dropped the CED prefill split the *served* binary carried. Prefill went 3,433 → ~1.5k tok/s,
 * every gate was green, and the freeze was promoted before anyone noticed. Twice.
 *
 * `MANIFEST` names a source commit; it does not name a feature set. So a promotion slice declares what its base must
 * contain (commits, markers), the runner refuses the gate when that is false, and `harbor promote` compares the
 * candidate's recorded binary + cold prefill against the incumbent's before `CURRENT` moves.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const PROVENANCE_FILE = "PROVENANCE.json";

export interface ProvenanceSpec {
  /** Commits that must be ancestors of the branch under test. */
  commits: string[];
  /** Markers: `file:<path>` must exist; `grep:<pattern>` must match a tracked file. */
  features: string[];
  /** Freeze directory (or name) the candidate must not regress against. */
  incumbent?: string;
  /** Minimum cold prefill, tok/s. */
  prefill?: number;
}

export interface Provenance {
  sourceHead?: string;
  commits?: string[];
  features?: string[];
  binary?: { path?: string; sha256?: string };
  prefill?: { prompt?: string; tokens?: number; seconds?: number; tokPerSec?: number };
}

/** `## Provenance` in a slice: `commit <sha>`, `feature file:<path>`, `feature grep:<pattern>`, `incumbent <freeze>`. */
export function parseProvenance(sliceText: string): ProvenanceSpec {
  const lines = sliceText.split("\n");
  const start = lines.findIndex((l) => /^##\s*Provenance\s*$/i.test(l.trim()));
  const spec: ProvenanceSpec = { commits: [], features: [] };
  if (start < 0) return spec;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^##\s/.test(line)) break;
    const m = /^\s*[-*]?\s*(commit|feature|incumbent|prefill)\s*:?\s*(.+)$/i.exec(line);
    if (!m) continue;
    const value = m[2]!.replace(/`/g, "").trim();
    switch (m[1]!.toLowerCase()) {
      case "commit":
        spec.commits.push(value);
        break;
      case "feature":
        spec.features.push(value);
        break;
      case "incumbent":
        spec.incumbent = value;
        break;
      case "prefill": {
        const n = Number(value.replace(/[^0-9.]/g, ""));
        if (Number.isFinite(n) && n > 0) spec.prefill = n;
        break;
      }
    }
  }
  return spec;
}

interface GitRun {
  code: number;
  out: string;
}
function git(repo: string, args: string[]): GitRun {
  const p = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: p.stdout.toString().trim() };
}

/**
 * Does this tree carry what the promotion requires? Checked before the gate, so a rebuild missing the incumbent's
 * feature set fails as `provenance-missing` instead of passing a gate that never asked.
 */
export async function checkProvenance(
  repo: string,
  spec: ProvenanceSpec,
): Promise<{ ok: boolean; missing: string[] }> {
  const missing: string[] = [];
  for (const c of spec.commits) {
    if (git(repo, ["merge-base", "--is-ancestor", c, "HEAD"]).code !== 0) missing.push(`commit ${c} is not on this branch`);
  }
  for (const f of spec.features) {
    if (f.startsWith("file:")) {
      if (!existsSync(join(repo, f.slice(5).trim()))) missing.push(`marker file missing: ${f.slice(5).trim()}`);
    } else if (f.startsWith("grep:")) {
      const pattern = f.slice(5).trim();
      if (git(repo, ["grep", "-q", "-i", "-e", pattern]).code !== 0) missing.push(`marker not found: ${pattern}`);
    } else if (!/^file:|^grep:/.test(f)) {
      if (git(repo, ["grep", "-q", "-i", "-e", f]).code !== 0) missing.push(`marker not found: ${f}`);
    }
  }
  if (spec.prefill) {
    const p = readProvenance(repo);
    if (p?.prefill?.tokPerSec && p.prefill.tokPerSec < spec.prefill) {
      missing.push(`cold prefill ${p.prefill.tokPerSec} tok/s < required ${spec.prefill}`);
    }
  }
  return { ok: missing.length === 0, missing };
}

export function readProvenance(dir: string): Provenance | null {
  try {
    return JSON.parse(readFileSync(join(dir, PROVENANCE_FILE), "utf8")) as Provenance;
  } catch {
    return null;
  }
}

export function sha256File(path: string): string {
  const h = createHash("sha256");
  h.update(readFileSync(path));
  return h.digest("hex");
}

/** Compare a candidate freeze against the incumbent: features must be a superset, and prefill must not regress. */
export function compareProvenance(
  incumbent: Provenance,
  candidate: Provenance,
  opts: { checkPrefill?: boolean } = {},
): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const inc = new Set((incumbent.features ?? []).map((f) => f.toLowerCase()));
  const cand = new Set((candidate.features ?? []).map((f) => f.toLowerCase()));
  for (const f of inc) if (!cand.has(f)) problems.push(`candidate lacks incumbent feature: ${f}`);

  const incRate = incumbent.prefill?.tokPerSec;
  const candRate = candidate.prefill?.tokPerSec;
  if (opts.checkPrefill !== false) {
    if (!candRate) problems.push("candidate has no recorded cold prefill — measure it before promoting");
    else if (incRate && candRate < incRate) problems.push(`cold prefill regressed: ${candRate} < ${incRate} tok/s`);
  }
  if (candidate.binary?.sha256 && incumbent.binary?.sha256 === candidate.binary.sha256 && !(candidate.commits ?? []).length) {
    problems.push("candidate binary is byte-identical to the incumbent but names no new commits — promotion proves nothing");
  }
  return { ok: problems.length === 0, problems };
}

/** Write a PROVENANCE file into a freeze: source HEAD, commits, features, binary hash, prefill. */
export async function writeProvenance(dir: string, data: Provenance): Promise<string> {
  const path = join(dir, PROVENANCE_FILE);
  await Bun.write(path, `${JSON.stringify(data, null, 2)}\n`);
  return path;
}

/** Freeze directories under a models root, newest first — the candidates a promote check can name. */
export function listFreezes(root: string): string[] {
  try {
    return readdirSync(root)
      .filter((f) => existsSync(join(root, f, PROVENANCE_FILE)))
      .sort()
      .reverse()
      .map((f) => resolve(root, f));
  } catch {
    return [];
  }
}

/* -------------------------------------------------------------------- CLI */

function argOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error(
      "usage: harbor promote --incumbent <freeze-dir> --candidate <freeze-dir> [--prefill] [--json]\n" +
        "       harbor promote --check-slice <slice.md> --repo <path> [--json]",
    );
    process.exit(2);
  }
  const json = argv.includes("--json");

  // Mode 1: check a promotion slice's provenance against a tree (the same check `run` performs before its gate).
  const slicePath = argOf(argv, "--check-slice");
  if (slicePath) {
    const repo = resolve(argOf(argv, "--repo") ?? ".");
    const spec = parseProvenance(await Bun.file(slicePath).text());
    const res = await checkProvenance(repo, spec);
    if (json) console.log(JSON.stringify({ repo, spec, ...res }, null, 2));
    else if (res.ok) console.log(`provenance ok — ${spec.commits.length} commit(s), ${spec.features.length} marker(s)`);
    else {
      console.error("provenance missing:");
      for (const m of res.missing) console.error(`  ✗ ${m}`);
    }
    process.exit(res.ok ? 0 : 1);
  }

  // Mode 2: compare two freezes.
  const incDir = resolve(argOf(argv, "--incumbent") ?? "");
  const candDir = resolve(argOf(argv, "--candidate") ?? "");
  if (!incDir || !candDir || incDir === resolve(".") || candDir === resolve(".")) {
    console.error("promote: --incumbent and --candidate are required");
    process.exit(2);
  }
  const inc = readProvenance(incDir);
  const cand = readProvenance(candDir);
  if (!inc || !cand) {
    const which = !inc ? incDir : candDir;
    console.error(`promote: no ${PROVENANCE_FILE} in ${which} — write one with the binary hash and cold prefill first`);
    process.exit(1);
  }
  const res = compareProvenance(inc, cand, { checkPrefill: !argv.includes("--no-prefill") });
  if (json) console.log(JSON.stringify({ incumbent: incDir, candidate: candDir, ...res }, null, 2));
  else if (res.ok) {
    console.log(`promote ok: ${candDir.split("/").pop()} carries ${(cand.features ?? []).length} feature(s)`);
    console.log(`  binary ${cand.binary?.sha256?.slice(0, 12) ?? "unrecorded"} · prefill ${cand.prefill?.tokPerSec ?? "?"} tok/s`);
  } else {
    console.error("promote refused:");
    for (const p of res.problems) console.error(`  ✗ ${p}`);
  }
  process.exit(res.ok ? 0 : 1);
}
