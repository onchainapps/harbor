#!/usr/bin/env bun
/**
 * recipe.ts — one place that knows how to load a recipe, including `extends`.
 *
 * Before this, verify / doctor / status / run each parsed recipe JSON their own way. Three parsers is three
 * opinions about what a recipe is, and the day they disagree the gate and the doctor disagree with it.
 *
 * Inheritance rule, deliberately dumb: **arrays replace, they never merge.** A child that sets `steps` gets
 * exactly its own steps; a child that sets nothing inherits the parent's. Merging arrays by index is how you get
 * a gate whose steps depend on file order.
 *
 * Usage (as a CLI):
 *   bun workflow/src/recipe.ts show <name|path>     # print the resolved recipe
 *   bun workflow/src/recipe.ts list                 # every recipe, with repo + primary flag
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const HERE = dirname(new URL(import.meta.url).pathname);
export const ROOT = resolve(HERE, "../..");
export const RECIPES_DIR = join(ROOT, "workflow/recipes");

/**
 * Resolve a recipe's `repo` field to an absolute path.
 *
 * Absolute paths are used as-is. A relative `repo` is relative to the harbor checkout that owns the recipes
 * (`workflow/recipes/../..`), so `"."` means harbor's own repo wherever the checkout lives (issue #35).
 */
export function recipeRepoPath(repo: string): string {
  return isAbsolute(repo) ? resolve(repo) : resolve(ROOT, repo);
}

/** Does this recipe target `repo`? A missing `repo` matches nothing, as `pickGate` has always behaved. */
export function recipeMatchesRepo(r: { repo?: string }, repo: string): boolean {
  if (!r.repo) return false;
  return recipeRepoPath(r.repo) === resolve(repo);
}

export interface Step {
  id: string;
  cmd: string;
  timeoutSec?: number;
  required?: boolean;
  /**
   * Pull numbers out of the step's output into the evidence, e.g. `"spec5_toks_per_s=(?<toks>[0-9.]+)"`.
   * Harbor records the measurement; the policy (is 1.2x enough?) stays in the script that exits non-zero.
   */
  capture?: string;
  /** File the step produced, compared against `golden` after the step runs. */
  probe?: string;
  /** Reference file for the probe, relative to the repo. */
  golden?: string;
  /** Float tolerance for a numeric probe (`1e-2`). Without it, the comparison is exact bytes. */
  tol?: number | string;
  /**
   * Regexes that must appear in what the step printed — stdout/stderr, plus the log file named by `log`. This is how
   * "the program said it did the thing" becomes a verdict: an agent cannot watch the program run, it can only read
   * what the program said.
   */
  expect?: string[];
  /**
   * Path (relative to the repo) of the log file the step's program wrote. Recorded in the evidence — bytes, lines,
   * digest, last 25 lines — and searched by `expect`. Declared without `expect` it still asserts "this run left a
   * log": missing or empty fails the step.
   */
  log?: string;
}

export interface Recipe {
  name: string;
  /** Target repo: absolute, or relative to this harbor checkout (`"."` = harbor itself). */
  repo?: string;
  notes?: string;
  /** Ref the guard diffs against. Default: auto-detect main → master → origin/HEAD. */
  base?: string;
  /** Path prefixes a change may not touch. Checked before any step runs. */
  protect?: string[];
  /** Environment prep for a fresh worktree (run.ts only; verify.ts ignores it). */
  bootstrap?: string[];
  /** Skills the agent must load (run.ts only). */
  skills?: string[];
  /** The gate the loop should use by default for this repo. Beats the "shortest name" heuristic. */
  primary?: boolean;
  /** Another recipe (name or path) to inherit from. Arrays in this file replace the parent's. */
  extends?: string;
  /**
   * Ports this gate needs exclusively (a dev server, a websocket zone). Checked before any step runs: if one is
   * already listening, the gate is `blocked` rather than failing somewhere deep inside a browser timeout.
   */
  ports?: number[];
  /**
   * Resources this gate must own exclusively: `port:5173`, `gpu:0-3`, `container:name`. `port:` is verified against
   * the machine; the rest are lockfiles that coordinate *harbor runs*. All-or-nothing: holding three of four GPUs
   * is worse than holding none.
   */
  leases?: string[];
  /**
   * Run each step inside bubblewrap: read-only root, the repo bind-mounted writable, private /tmp, pid namespace.
   * Opt-in, because it costs startup time and needs `bwrap` on the machine. `npm`/`bun install` still works
   * (network is not unshared) — the point is that a step cannot write outside its worktree.
   */
  sandbox?: "none" | "bwrap";
  /**
   * Wrap the AGENT in bubblewrap too. Gate steps get `sandbox`; this is the other half — the agent has more tools
   * than the gate and, until this existed, full filesystem access. Opt-in: it needs `bwrap`, and the agent's own
   * state directory must stay writable or it cannot log in, keep sessions, or write evidence.
   */
  agentSandbox?: "none" | "bwrap";
  /**
   * Adversarial review on the branch before the loop opens a PR. **On by default** for any diff that touches code —
   * the agent that wrote it does not get to be its own reader. `false` opts out; a docs-only diff is skipped unless
   * this is `true` or the run passes `--review`.
   */
  review?: boolean;
  /** Profile that runs the reviewer. Defaults to the run's profile; another profile gives the reviewer its own context. */
  reviewProfile?: string;
  /**
   * Two-author slices: one agent writes the tests (peer-reviewed, proven red), a second implements until they pass.
   * Requires `protect` to cover `testPaths`, or the implementer could edit the tests it is graded by.
   */
  testsFirst?: boolean;
  /** Command that runs the tests, used for the red check and as the slice's own gate step. */
  testCmd?: string;
  /** Where a test author may write. Defaults to `tests/`. */
  testPaths?: string[];
  /** How many summariser agents may run over this slice's `## Research` sources in parallel. 0 = off. */
  researchNotes?: number;
  steps: Step[];
}

function candidates(ref: string, near?: string): string[] {
  const list: string[] = [];
  if (isAbsolute(ref)) list.push(ref);
  else {
    if (near) list.push(join(near, `${ref}.json`), join(near, ref));
    list.push(join(RECIPES_DIR, `${ref}.json`), join(RECIPES_DIR, ref), resolve(ref));
  }
  return list;
}

/** Load a recipe, resolving `extends` chains. Throws with a readable message on anything malformed. */
export async function loadRecipe(ref: string, depth = 0, near?: string): Promise<Recipe> {
  if (depth > 5) throw new Error(`extends chain deeper than 5 — probable cycle at '${ref}'`);

  const path = candidates(ref, near).find((p) => existsSync(p));
  if (!path) throw new Error(`recipe not found: ${ref} (looked in ${RECIPES_DIR})`);

  const raw = (await Bun.file(path).json()) as Recipe;
  if (!raw.name) throw new Error(`recipe has no name: ${path}`);

  let merged: Recipe = raw;
  if (raw.extends) {
    // A bare `extends: "base"` means "the sibling next to me", then the shared recipes dir.
    const parent = await loadRecipe(raw.extends, depth + 1, dirname(path));
    merged = {
      ...parent,
      ...raw,
      // Arrays replace. Explicit, documented, and the only rule that survives contact with a tired operator.
      steps: raw.steps?.length ? raw.steps : parent.steps,
      protect: raw.protect ?? parent.protect,
      bootstrap: raw.bootstrap ?? parent.bootstrap,
      skills: raw.skills ?? parent.skills,
      base: raw.base ?? parent.base,
      repo: raw.repo ?? parent.repo,
      sandbox: raw.sandbox ?? parent.sandbox,
      agentSandbox: raw.agentSandbox ?? parent.agentSandbox,
      review: raw.review ?? parent.review,
      testsFirst: raw.testsFirst ?? parent.testsFirst,
      testCmd: raw.testCmd ?? parent.testCmd,
      testPaths: raw.testPaths ?? parent.testPaths,
      researchNotes: raw.researchNotes ?? parent.researchNotes,
      ports: raw.ports ?? parent.ports,
      leases: raw.leases ?? parent.leases,
      // `primary` is NOT inherited: it means "this recipe is the default gate", which is a property of one file,
      // not of a family. Inheriting it made every child tie with its parent and fall back to name length.
      primary: raw.primary === true,
      name: raw.name,
    };
  }

  if (!merged.steps?.length) throw new Error(`recipe '${merged.name}' has no steps — a gate must say pass or fail`);
  for (const s of merged.steps) {
    if (!s.id || !s.cmd) throw new Error(`recipe '${merged.name}' has a step without id/cmd: ${JSON.stringify(s)}`);
    if (s.expect !== undefined && !Array.isArray(s.expect))
      throw new Error(`recipe '${merged.name}' step '${s.id}': expect must be an array of regexes`);
    if (s.log !== undefined && typeof s.log !== "string")
      throw new Error(`recipe '${merged.name}' step '${s.id}': log must be a path`);
  }
  return merged;
}

/** All recipes on disk, unresolved (only the cheap fields), for scanning. */
export async function listRecipes(): Promise<{ file: string; name: string; repo?: string; extends?: string; primary: boolean }[]> {
  if (!existsSync(RECIPES_DIR)) return [];
  const out: { file: string; name: string; repo?: string; extends?: string; primary: boolean }[] = [];
  for (const f of readdirSync(RECIPES_DIR).filter((f) => f.endsWith(".json")).sort()) {
    try {
      const r = (await Bun.file(join(RECIPES_DIR, f)).json()) as Recipe;
      out.push({ file: f, name: r.name ?? f.replace(/\.json$/, ""), repo: r.repo, extends: r.extends, primary: r.primary === true });
    } catch {
      out.push({ file: f, name: f.replace(/\.json$/, ""), primary: false });
    }
  }
  return out;
}

/** The gate the loop should use for a repo: `primary: true` wins, else the shortest name (repo before repo-boot). */
export async function pickGate(repo: string): Promise<string | null> {
  const resolved: Recipe[] = [];
  for (const entry of await listRecipes()) {
    try {
      const r = await loadRecipe(entry.file.replace(/\.json$/, ""));
      if (recipeMatchesRepo(r, repo)) resolved.push(r);
    } catch {
      /* a broken recipe should not hide the working ones */
    }
  }
  if (!resolved.length) return null;
  resolved.sort((a, b) => Number(b.primary === true) - Number(a.primary === true) || a.name.length - b.name.length);
  return resolved[0]!.name;
}

/* ------------------------------------------------------------------- CLI */

if (import.meta.main) {
  const [cmd, ref] = Bun.argv.slice(2);
  if (cmd === "list") {
    for (const r of await listRecipes()) {
      console.log(
        `${r.name.padEnd(26)} ${r.primary ? "primary" : "       "} ${r.extends ? `extends ${r.extends}` : ""} ${r.repo ?? ""}`,
      );
    }
    process.exit(0);
  }
  if (cmd === "show" && ref) {
    try {
      console.log(JSON.stringify(await loadRecipe(ref), null, 2));
      process.exit(0);
    } catch (err) {
      console.error(`recipe: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }
  console.error("usage: bun workflow/src/recipe.ts list | show <name|path>");
  process.exit(2);
}
