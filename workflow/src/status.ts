#!/usr/bin/env bun
/**
 * status.ts — one command that answers "am I healthy enough to run a slice".
 *
 * An unfamiliar agent should not have to run four commands and reconcile them. This collapses version, arming,
 * queue depth, last verdict, and cost into one verdict with the reasons attached.
 *
 * Usage:
 *   bun workflow/src/status.ts [--repo DIR] [--profile NAME] [--json]
 *
 * Exit: 0 ready · 1 not ready · 2 usage
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { judge, parseSlice, resolveTasksDir, type Slice } from "./intake.ts";
import { filterByRepo, readLedger, summarise } from "./ledger.ts";
import { recipeRepoPath } from "./recipe.ts";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const RECIPES = join(ROOT, "workflow/recipes");
const EVIDENCE = join(ROOT, ".harbor/evidence");

function arg(argv: string[], n: string): string | undefined {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function git(args: string[]): Promise<string> {
  const p = Bun.spawn(["git", "-C", ROOT, ...args], { stdout: "pipe", stderr: "pipe" });
  const text = await new Response(p.stdout).text();
  await p.exited;
  return text.trim();
}

interface Status {
  ready: boolean;
  version: string;
  head: string;
  behind: number;
  profile: string;
  repo: string | null;
  armed: boolean | null;
  gateOk: boolean | null;
  guardrailOk: boolean | null;
  blocking: { id: string; detail: string }[];
  warnings: { id: string; detail: string }[];
  queue: { tasksDir: string; total: number; eligible: number; byStatus: Record<string, number> };
  lastVerdict: { verdict: string; status: string; digest: string; ageMin: number } | null;
  ledger: ReturnType<typeof summarise>;
  skillInstalled: boolean;
}

async function main(): Promise<number> {
  const argv = Bun.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error("usage: bun workflow/src/status.ts [--repo DIR] [--profile NAME] [--json]");
    return 2;
  }
  const repoArg = arg(argv, "--repo");
  const profile = (arg(argv, "--profile") ?? process.env.HERMES_PROFILE ?? "").trim() || "default";
  const json = argv.includes("--json");
  const repo = repoArg ? resolve(repoArg) : null;

  const pkg = (await Bun.file(join(ROOT, "package.json")).json()) as { version?: string };
  const head = await git(["rev-parse", "--short", "HEAD"]);
  const behind = Number((await git(["rev-list", "--count", "HEAD..origin/main"])) || "0");

  // Arming: reuse doctor, so there is exactly one definition. Two facts, not one:
  //   gateOk      — can this repo be verified at all
  //   guardrailOk — is an unattended agent leashed (deny hook wired for the profile)
  let armed: boolean | null = null;
  let gateOk: boolean | null = null;
  let guardrailOk: boolean | null = null;
  const blocking: Status["blocking"] = [];
  const warnings: Status["warnings"] = [];
  if (repo) {
    const d = Bun.spawnSync(["bun", join(HERE, "doctor.ts"), "--repo", repo, "--profile", profile, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const r = JSON.parse(new TextDecoder().decode(d.stdout)) as {
        armed: boolean;
        gateOk?: boolean;
        guardrailOk?: boolean;
        checks: { id: string; level: string; detail: string }[];
      };
      armed = r.armed;
      gateOk = r.gateOk ?? null;
      guardrailOk = r.guardrailOk ?? null;
      for (const c of r.checks) {
        if (c.level === "fail") blocking.push({ id: c.id, detail: c.detail });
        else if (c.level === "warn") warnings.push({ id: c.id, detail: c.detail });
      }
    } catch {
      warnings.push({ id: "doctor", detail: "doctor output unparseable" });
    }
  }

  // Queue.
  const tasksDir = resolveTasksDir({ repo: repo ?? undefined });
  const byStatus: Record<string, number> = {};
  let total = 0;
  let eligible = 0;
  if (existsSync(tasksDir)) {
    const slices: Slice[] = [];
    for (const f of readdirSync(tasksDir).filter((f) => f.endsWith(".md"))) {
      slices.push(parseSlice(f, await Bun.file(join(tasksDir, f)).text()));
    }
    for (const s of slices) {
      total++;
      byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
      if (judge(s, slices).eligible) eligible++;
    }
  }

  // Newest evidence for this repo's fast recipe.
  let lastVerdict: Status["lastVerdict"] = null;
  if (repo && existsSync(RECIPES) && existsSync(EVIDENCE)) {
    const names: string[] = [];
    for (const f of readdirSync(RECIPES).filter((f) => f.endsWith(".json"))) {
      try {
        const r = (await Bun.file(join(RECIPES, f)).json()) as { name: string; repo?: string };
        if (r.repo && recipeRepoPath(r.repo) === repo) names.push(r.name);
      } catch {
        /* ignore malformed recipe */
      }
    }
    names.sort((a, b) => a.length - b.length);
    const name = names[0];
    if (name) {
      const files = readdirSync(EVIDENCE)
        .filter((f) => f.includes(name.replace(/[^\w.-]/g, "_")))
        .map((f) => ({ f, m: statSync(join(EVIDENCE, f)).mtimeMs }))
        .sort((a, b) => b.m - a.m);
      if (files[0]) {
        try {
          const j = (await Bun.file(join(EVIDENCE, files[0].f)).json()) as {
            verdict?: string;
            status?: string;
            digest?: string;
          };
          lastVerdict = {
            verdict: j.verdict ?? "?",
            status: j.status ?? "?",
            digest: j.digest ?? "-",
            ageMin: Math.round((Date.now() - files[0].m) / 60000),
          };
        } catch {
          /* ignore */
        }
      }
    }
  }

  // Cost is per repo: ten projects sharing one average is an average of nothing.
  const allRows = await readLedger();
  const ledger = summarise(repo ? filterByRepo(allRows, repo) : allRows);
  const skillInstalled = existsSync(join(process.env.HOME ?? "", ".hermes/profiles", profile, "skills/devops/harbor"))
    || existsSync(join(process.env.HOME ?? "", ".hermes/skills/devops/harbor"));

  if (!skillInstalled)
    warnings.push({
      id: "skill",
      detail: `harbor skill not installed for profile '${profile}' — run: harbor skill install --profile ${profile}`,
    });

  // Ready to work in: the gate exists and there is something queued. Unattended (`watch`) additionally needs the
  // guardrail, and `watch` checks `armed` for that itself — this verdict is for a supervised session.
  const ready = (gateOk ?? true) && eligible > 0;
  const status: Status = {
    ready,
    version: pkg.version ?? "0.0.0",
    head,
    behind,
    profile,
    repo,
    armed,
    gateOk,
    guardrailOk,
    blocking,
    warnings,
    queue: { tasksDir, total, eligible, byStatus },
    lastVerdict,
    ledger,
    skillInstalled,
  };

  if (json) {
    console.log(JSON.stringify(status, null, 2));
    return ready ? 0 : 1;
  }

  const mark = (ok: boolean) => (ok ? "✓" : "✗");
  console.log(`harbor ${status.version} (${head})${behind > 0 ? `  ← ${behind} behind origin` : ""}`);
  if (repo) console.log(`repo    ${repo}`);
  console.log(`profile ${profile}`);
  console.log("");
  if (repo) {
    console.log(`  ${mark(gateOk ?? false)} gate               ${gateOk ? "ok — verifier exists and last passed" : "no usable verifier"}`);
    console.log(
      `  ${guardrailOk ? "✓" : "!"} guardrail          ${guardrailOk ? "deny hook wired for this profile" : "absent — fine for supervised work, `watch` will refuse"}`,
    );
    console.log(
      `  ${mark(eligible > 0)} queue              ${eligible} eligible of ${total}  (${tasksDir})`,
    );
    if (lastVerdict) {
      const okV = lastVerdict.verdict === "pass";
      console.log(
        `  ${mark(okV)} last verdict       ${lastVerdict.verdict} (${lastVerdict.status}) ${lastVerdict.ageMin}m ago · ${lastVerdict.digest}`,
      );
    } else {
      console.log(`  - last verdict       none recorded for this repo`);
    }
  } else {
    console.log(`  ${mark(eligible > 0)} queue              ${eligible} eligible of ${total}  (${tasksDir})`);
  }
  console.log(`  ${skillInstalled ? "✓" : "!"} skill installed    ${skillInstalled ? "harbor in devops" : "run: harbor skill install"}`);
  console.log(
    `  - ledger             ${status.ledger.runs} runs · ${status.ledger.merged} merged · ${status.ledger.failed} failed · cost/accepted ${
      status.ledger.costPerAcceptedChange === null
        ? "n/a"
        : `$${status.ledger.costPerAcceptedChange > 0 && status.ledger.costPerAcceptedChange < 0.01 ? status.ledger.costPerAcceptedChange.toFixed(4) : status.ledger.costPerAcceptedChange.toFixed(2)}`
    }`,
  );

  if (blocking.length) {
    console.log("\nblocking:");
    for (const b of blocking) console.log(`  ✗ ${b.id}: ${b.detail}`);
  }
  if (total === 0) {
    console.log(
      repo
        ? `\nno queue at ${tasksDir} — create one:  harbor new 01-first-slice "..." --repo ${repo}`
        : `\nqueue is empty — create one:  harbor new 01-first-slice "..."`,
    );
  }
  if (warnings.length) {
    console.log("\nwarnings:");
    for (const w of warnings) console.log(`  ! ${w.id}: ${w.detail}`);
  }
  console.log(
    `\n${
      ready
        ? guardrailOk
          ? "READY — supervised work, or `harbor watch`"
          : "READY for supervised work — `harbor watch` will refuse until a guardrail is wired"
        : "NOT READY — fix the ✗ above"
    }`,
  );
  return ready ? 0 : 1;
}

// Guard: this module is importable — sync.ts imports markDone from here, and an unguarded
// `process.exit(await main())` made importing it run the whole CLI (which then exited on
// 'no gate for this repo' before the caller did anything).
if (import.meta.main) process.exit(await main());
