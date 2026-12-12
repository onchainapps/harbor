#!/usr/bin/env bun
/**
 * policy.ts — the rules that stop a run from lying about itself.
 *
 * Three false positives motivated this (issues #26, #27, #28):
 *   · a gate passing on a branch where the agent changed nothing it was asked to change (docs-only "pass");
 *   · the gate running at all when the agent never started (provider-unavailable, 429, gateway draining);
 *   · a goal reported healthy while its checks did not move, because unrelated slices kept passing gates.
 *
 * Each is a pure decision over data the runner already has, so each is testable without a model or a build.
 */

/** Infrastructure, not the slice. Retry, do not judge. */
export function classifyInfra(text: string): boolean {
  return /provider[-_ ]unavailable|gateway draining|update_paused|rate limit|\b429\b|too many requests|timed? ?out|ECONNRESET|ECONNREFUSED|\b50[234]\b|queue is full|no healthy upstream/i.test(
    text,
  );
}

/** The paths under `## Files` in a slice: backticks stripped, bullets only. */
export function sliceFiles(sliceText: string): string[] {
  const lines = sliceText.split("\n");
  const start = lines.findIndex((l) => /^##\s*Files\s*$/i.test(l.trim()));
  if (start < 0) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^##\s/.test(line)) break;
    const m = /^\s*[-*]\s+(.+)$/.exec(line);
    if (!m) continue;
    const path = m[1]!.replace(/`/g, "").trim();
    if (path) out.push(path);
  }
  return out;
}

const norm = (p: string) => p.replace(/^\.\//, "").trim();

/**
 * Did the change touch anything the slice said it would?
 *
 * Prefix match in both directions: a slice listing `src/parser/` covers `src/parser/x.ts`, and a slice listing one file
 * covers a rename of it. A branch where only `MEMORY.md` moved is *not* work, which is the whole point.
 */
export function touchesSlice(files: string[], changed: string[]): boolean {
  const want = files.map(norm);
  const got = changed.map(norm);
  return got.some((g) =>
    want.some(
      (w) =>
        g === w ||
        g.startsWith(w.endsWith("/") ? w : `${w}/`) || // a listed dir covers a changed file
        w.startsWith(g.endsWith("/") ? g : `${g}/`), // a changed dir covers a listed file
    ),
  );
}

/** Backticked paths in `## Acceptance` — a report or artifact the slice promises to produce. */
export function acceptanceArtifacts(sliceText: string): string[] {
  const lines = sliceText.split("\n");
  const start = lines.findIndex((l) => /^##\s*Acceptance\s*$/i.test(l.trim()));
  if (start < 0) return [];
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i]!)) break;
    body.push(lines[i]!);
  }
  const out: string[] = [];
  for (const m of body.join("\n").matchAll(/`([^`\n]+)`/g)) {
    const p = m[1]!.trim();
    // A path, not prose: has a slash or a known artifact extension, and no spaces.
    if (/\s/.test(p)) continue;
    if (!p.includes("/") && !/\.(md|json|log|bin|txt|csv|patch|wasm|plutus)$/i.test(p)) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

export function missingArtifacts(artifacts: string[], exists: (path: string) => boolean): string[] {
  return artifacts.filter((a) => !exists(a));
}

/**
 * Does this slice advance an unmet check?
 *
 * A slice declares `**Advances:** docs/reports/02-sidecar-experts.md` (or the command itself). Matching is by substring
 * in either direction, so `advances: build/bin/rad-validate` matches `test -x build/bin/rad-validate`.
 */
export function advancesMatch(advances: string | undefined, unmet: string[]): boolean {
  if (!advances) return false;
  const a = advances.toLowerCase();
  return unmet.some((check) => {
    const c = check.toLowerCase();
    return a.includes(c) || c.includes(a);
  });
}

const DOCS_CMD = /\b(markdownlint|vale|mdbook|lychee|link[- ]?check|prettier --check .*\.md|docs?)\b/i;
const CODE_CMD = /\b(tsc|bun test|cargo|go test|cmake|make|cabal|aiken|pytest|vitest|jest|eslint|ruff|clippy|gcc|cc )\b/i;

/** A recipe with no compiler or test command anywhere is a docs gate; it must not judge a code slice. */
export function recipeLooksDocsOnly(steps: { cmd: string }[]): boolean {
  const all = steps.map((s) => s.cmd).join("\n");
  if (CODE_CMD.test(all)) return false;
  return steps.length > 0 && (DOCS_CMD.test(all) || !CODE_CMD.test(all));
}
