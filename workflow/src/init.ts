#!/usr/bin/env bun
/**
 * init.ts — write a gate recipe for a repo you have never seen.
 *
 * The handover bottleneck is not the code, it is "which commands does this repo build and test with". Detect
 * them, write a recipe, and print the three commands that prove it works. Everything the agent then does is
 * the same as any other project.
 *
 * Usage:
 *   bun workflow/src/init.ts --repo /path/to/repo [--name slug] [--force] [--dry-run]
 *
 * Exit: 0 recipe written (or would be) · 1 nothing detected · 2 usage
 */

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const RECIPES = join(ROOT, "workflow/recipes");

interface Detected {
  steps: { id: string; cmd: string; timeoutSec: number; probe?: string; golden?: string; tol?: string }[];
  bootstrap: string[];
  base: string;
  evidence: string[];
  /** Command that runs the program end to end, when the repo has one — the seed for a `-smoke` recipe. */
  smoke?: string;
}

function arg(argv: string[], n: string): string | undefined {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
}

function has(repo: string, ...paths: string[]): boolean {
  return paths.some((p) => existsSync(join(repo, p)));
}

export type Template = "cardano-aiken" | "cardano-plutus" | "cardano-node" | "bun" | "cargo" | "go" | "unknown";

function globHas(repo: string, glob: string): boolean {
  try {
    for (const _ of new Bun.Glob(glob).scanSync({ cwd: repo, dot: false })) return true;
  } catch {
    /* an unreadable glob is just "not detected" */
  }
  return false;
}

/**
 * Which kind of project this is. Cardano first: an Aiken validator directory and a Haskell/Plutus repo look like
 * "nothing to run" to a generic detector, and those are the two this operator actually points at.
 */
export function detectTemplate(repo: string): Template {
  if (has(repo, "aiken.toml") || globHas(repo, "**/*.ak")) return "cardano-aiken";
  if (has(repo, "cabal.project") || globHas(repo, "*.cabal") || has(repo, "plutus-project.cabal")) return "cardano-plutus";
  if (has(repo, "Cargo.toml")) {
    // The node, the ledger, and most of the Cardano Rust tooling are cargo; the label is still useful in the recipe.
    return has(repo, "cardano-node.cabal", "crates", "node/src", "ouroboros-consensus") ? "cardano-node" : "cargo";
  }
  if (has(repo, "go.mod")) return "go";
  if (has(repo, "package.json")) return "bun";
  return "unknown";
}

/** Detect the smallest set of commands that proves "this still builds and its tests still pass". */
export function detect(repo: string): Detected {
  const evidence: string[] = [];
  const steps: Detected["steps"] = [];
  let bootstrap: string[] = [];
  let smoke: string | undefined;

  const template = detectTemplate(repo);
  evidence.push(`template: ${template}`);

  if (template === "cardano-aiken") {
    // `aiken check` runs the type checker *and* the tests written in validators/tests; `build` compiles the blueprint.
    steps.push({ id: "fmt", cmd: "aiken fmt --check", timeoutSec: 120 });
    steps.push({ id: "check", cmd: "aiken check", timeoutSec: 600 });
    // The blueprint is a golden file with a build attached: if it exists, pin it, so a change to the compiled
    // validators shows up as a diff in evidence instead of a surprise at deploy.
    steps.push(
      has(repo, "plutus.json")
        ? { id: "build", cmd: "aiken build", probe: "plutus.json", golden: "gate/goldens/plutus.json", timeoutSec: 600 }
        : { id: "build", cmd: "aiken build", timeoutSec: 600 },
    );
    evidence.push("aiken.toml or *.ak present", has(repo, "plutus.json") ? "blueprint pinned as a golden" : "no plutus.json yet");
    return { steps, bootstrap, base: baseOf(repo), evidence };
  }

  if (template === "cardano-plutus") {
    // A Plutus repo is a Haskell project: build first (slow, but it is the type check), then the test suite.
    steps.push({ id: "build", cmd: "cabal build all", timeoutSec: 1800 });
    steps.push({ id: "test", cmd: "cabal test all", timeoutSec: 1800 });
    evidence.push("cabal.project / *.cabal present");
    return { steps, bootstrap, base: baseOf(repo), evidence };
  }

  const pkgPath = join(repo, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(require("node:fs").readFileSync(pkgPath, "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    evidence.push(`package.json scripts: ${Object.keys(scripts).join(", ") || "(none)"}`);

    const pm = has(repo, "bun.lock", "bun.lockb") ? "bun" : has(repo, "pnpm-lock.yaml") ? "pnpm" : "npm";
    bootstrap = [pm === "bun" ? "bun install --frozen-lockfile" : pm === "pnpm" ? "pnpm install --frozen-lockfile" : "npm ci"];
    evidence.push(`package manager: ${pm}`);

    const run = (s: string) => (pm === "bun" ? `bun run ${s}` : pm === "pnpm" ? `pnpm ${s}` : `npm run ${s}`);

    // Types first: cheapest and catches the most.
    if (scripts.typecheck) steps.push({ id: "typecheck", cmd: run("typecheck"), timeoutSec: 300 });
    else if (has(repo, "tsconfig.json") && pkgPath) steps.push({ id: "typecheck", cmd: "bunx tsc --noEmit", timeoutSec: 300 });

    if (scripts.test) steps.push({ id: "test", cmd: run("test"), timeoutSec: 600 });
    // A smoke/boot script runs the program, not its tests — that is where a log belongs, so it gets its own
    // recipe (`<name>-smoke`) instead of slowing the loop gate down.
    const smokeScript = ["smoke", "boot"].find((k) => scripts[k]);
    if (smokeScript) {
      smoke = run(smokeScript);
      evidence.push(`smoke script exists (${smoke}) — seeded into the -smoke recipe, kept OUT of the loop gate`);
    }

    // Bundle last: it is usually the expensive one and it is a pre-merge check, not a per-slice check.
  } else if (has(repo, "Cargo.toml")) {
    bootstrap = [];
    steps.push({ id: "check", cmd: "cargo check --quiet", timeoutSec: 600 });
    steps.push({ id: "test", cmd: "cargo test --quiet", timeoutSec: 900 });
    evidence.push("cargo project");
  } else if (has(repo, "go.mod")) {
    steps.push({ id: "build", cmd: "go build ./...", timeoutSec: 600 });
    steps.push({ id: "test", cmd: "go test ./...", timeoutSec: 900 });
    evidence.push("go module");
  }

  // Base ref: prefer whatever this repo actually calls its trunk.
  const base = baseOf(repo);

  return { steps, bootstrap, base, evidence, ...(smoke ? { smoke } : {}) };
}

function baseOf(repo: string): string {
  return has(repo, ".git/refs/heads/main") ? "main" : has(repo, ".git/refs/heads/master") ? "master" : "main";
}

/** Seed `gate/goldens/plutus.json` from the current blueprint, so the first gate can pass. */
export async function seedBlueprintGolden(repo: string): Promise<string | null> {
  const blueprint = join(repo, "plutus.json");
  const golden = join(repo, "gate/goldens/plutus.json");
  if (!existsSync(blueprint) || existsSync(golden)) return null;
  await mkdir(dirname(golden), { recursive: true });
  await Bun.write(golden, Bun.file(blueprint));
  return golden;
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error("usage: bun workflow/src/init.ts --repo <path> [--name slug] [--force] [--dry-run]");
    process.exit(2);
  }
  const repoArg = arg(argv, "--repo");
  if (!repoArg) {
    console.error("init: --repo is required");
    process.exit(2);
  }
  const repo = resolve(repoArg);
  const force = argv.includes("--force");
  const dry = argv.includes("--dry-run");
  if (!existsSync(join(repo, ".git"))) {
    console.error(`init: ${repo} is not a git repo — a gate without branches has no rollback`);
    process.exit(1);
  }

  const d = detect(repo);
  if (d.steps.length === 0) {
    console.error("init: nothing to run — no package.json test/typecheck, no cargo, no go.mod");
    console.error("      write the recipe by hand: a gate has to be able to say pass or fail");
    process.exit(1);
  }

  const name = arg(argv, "--name") ?? basename(repo).replace(/[^\w.-]/g, "-");
  const path = join(RECIPES, `${name}.json`);
  if (existsSync(path) && !force) {
    console.error(`init: ${path} already exists (use --force to overwrite)`);
    process.exit(1);
  }

  const recipe = {
    name,
    repo,
    base: d.base,
    protect: ["tests/held-out/"],
    bootstrap: d.bootstrap,
    notes: `generated by harbor init — ${d.evidence.join("; ")}. Keep the fast steps here; move bundle/e2e into ${name}-full.`,
    steps: d.steps,
  };

  if (dry) {
    console.log(JSON.stringify(recipe, null, 2));
    process.exit(0);
  }

  await mkdir(RECIPES, { recursive: true });
  await Bun.write(path, `${JSON.stringify(recipe, null, 2)}\n`);
  await mkdir(join(repo, ".harbor"), { recursive: true });

  // A smoke/boot script is how the program itself runs — and a run is where an agent can see anything at all. Give
  // it its own recipe with a `log` step: `expect` is where the events that prove the program booted get listed, so
  // "it works" becomes something the gate can read instead of something a session has to take on faith.
  let smokePath: string | undefined;
  if (d.smoke) {
    smokePath = join(RECIPES, `${name}-smoke.json`);
    if (!existsSync(smokePath) || force) {
      const smokeRecipe = {
        name: `${name}-smoke`,
        repo,
        base: d.base,
        protect: recipe.protect,
        bootstrap: d.bootstrap,
        notes:
          "runs the program, not its tests — a smoke script is where the program is allowed to be slow. `log` is the " +
          "file the run wrote; `expect` is what a healthy run must say. Fill `expect` with the events that prove it " +
          "booted (add a line per state transition in the program if there are none), and point `log` at wherever " +
          "the program already writes. A missing/empty log or an unmatched expect fails the step: an agent cannot " +
          "watch the program, it can only read what the program said.",
        steps: [
          {
            id: "smoke",
            cmd: `mkdir -p logs && ${d.smoke} > logs/smoke.log 2>&1`,
            log: "logs/smoke.log",
            timeoutSec: 120,
          },
        ],
      };
      await Bun.write(smokePath, `${JSON.stringify(smokeRecipe, null, 2)}\n`);
    }
  }

  // Seed the blueprint golden from the current build, so the first gate can pass. The next intentional change to the
  // validators then shows up as a reviewable diff (or is accepted with HARBOR_UPDATE_GOLDEN=1).
  const seeded = await seedBlueprintGolden(repo);
  if (seeded) console.log(`  seeded:   ${seeded.replace(`${repo}/`, "")} from the current blueprint\n`);

  console.log(`wrote ${path}\n`);
  console.log(`  detected: ${d.evidence.join("\n            ")}`);
  console.log(`  base:     ${d.base}`);
  console.log(`  bootstrap:${recipe.bootstrap.length ? " " + recipe.bootstrap.join(", ") : " (none)"}`);
  for (const s of recipe.steps) console.log(`  gate:     ${s.id} → ${s.cmd}  (timeout ${s.timeoutSec}s)`);
  if (smokePath) console.log(`  smoke:    ${smokePath}  (runs the program; declare what it must log)`);
  console.log(`
Next, in this order:
  1. harbor gate ${name}              # is the baseline green? measure the time
  2. harbor doctor --repo ${repo}
  3. harbor new 01-first-slice "..."  # then fill Acceptance + Files${
    smokePath ? `\n  4. harbor gate ${name}-smoke       # then fill \`expect\`: the events a healthy run must log` : ""
  }
If step 1 takes more than ~60s, split the recipe: fast steps stay, slow ones become ${name}-full.`);
  process.exit(0);
}
