#!/usr/bin/env bun
/**
 * run.ts — one slice, end to end.
 *
 * intake → worktree → agent (one headless turn) → gate → PR → ledger
 *
 * The loop is deterministic except for step 3. That is deliberate: a prompt-driven cron cannot veto its own
 * output, cannot record cost per accepted change, and cannot fail closed.
 *
 * Usage:
 *   bun workflow/src/run.ts --repo <path> --slice tasks/01-x.md [--recipe <name>]
 *                          [--profile <agent>] [--base <ref>] [--dry-run] [--keep]
 *
 * --dry-run does everything except invoking the agent and pushing: it proves the plumbing on a throwaway repo.
 *
 * Exit: 0 slice completed and gated · 1 failed at some stage · 2 usage
 */

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { append, type RunRecord } from "./ledger.ts";
import { judgeLocal, parseSlice } from "./intake.ts";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const PROMPT_PATH = join(ROOT, "workflow/night-shift/PROMPT.md");
const RECIPES = join(ROOT, "workflow/recipes");
const VERIFY = join(HERE, "verify.ts");

interface Opts {
  repo: string;
  slice: string;
  recipe: string;
  profile: string;
  base: string;
  dryRun: boolean;
  keep: boolean;
  force: boolean;
}

function parse(): Opts {
  const argv = Bun.argv.slice(2);
  const arg = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error(
      "usage: run.ts --repo <path> --slice <file> [--recipe NAME] [--profile AGENT] [--base REF] [--dry-run] [--keep]",
    );
    process.exit(2);
  }
  const repo = arg("--repo");
  const slice = arg("--slice");
  if (!repo || !slice) {
    console.error("run: --repo and --slice are required");
    process.exit(2);
  }
  return {
    repo: resolve(repo),
    slice: resolve(slice),
    recipe: arg("--recipe") ?? "",
    profile: arg("--profile") ?? "",
    base: arg("--base") ?? "HEAD",
    dryRun: argv.includes("--dry-run"),
    keep: argv.includes("--keep"),
    force: argv.includes("--force"),
  };
}

async function sh(cwd: string, cmd: string[], env?: Record<string, string>): Promise<number> {
  const p = Bun.spawn(cmd, {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, ...(env ?? {}) },
  });
  return await p.exited;
}

async function out(cwd: string, cmd: string[]): Promise<{ code: number; text: string }> {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const text = await new Response(p.stdout).text();
  return { code: await p.exited, text: text.trim() };
}

function slugOf(slicePath: string): string {
  return slicePath.split("/").pop()!.replace(/\.md$/, "");
}

async function main(): Promise<number> {
  const o = parse();
  const slug = slugOf(o.slice);
  const branch = `night/${slug}`;
  const started = Date.now();

  if (!existsSync(o.repo)) {
    console.error(`run: repo does not exist: ${o.repo}`);
    return 2;
  }
  if (!existsSync(o.slice)) {
    console.error(`run: slice does not exist: ${o.slice}`);
    return 2;
  }
  if (!existsSync(PROMPT_PATH)) {
    console.error(`run: missing prompt at ${PROMPT_PATH}`);
    return 2;
  }

  // 0. the slice has to be a slice. Same rules as `harbor intake`, enforced here too, because a runner that
  //    only trusts the caller is a runner that runs template stubs at 2am.
  const sliceText = await Bun.file(o.slice).text();
  const parsed = parseSlice(o.slice.split("/").pop()!, sliceText);
  const local = judgeLocal(parsed);
  if (local && !o.force) {
    console.error(`run: refusing '${parsed.slug}': ${local.reason}`);
    console.error("     fix the slice, or pass --force if you are deliberately overriding the queue.");
    return 1;
  }
  if (local) console.warn(`! --force: running a slice intake would reject (${local.reason})`);

  // 0b. the recipe: name (workflow/recipes/<name>.json) or path. bootstrap runs in a fresh worktree.
  let bootstrap: string[] = [];
  let skills: string[] = [];
  if (o.recipe) {
    const rp = o.recipe.endsWith(".json") ? resolve(o.recipe) : join(RECIPES, `${o.recipe}.json`);
    if (existsSync(rp)) {
      const r = (await Bun.file(rp).json()) as { bootstrap?: string[]; skills?: string[] };
      bootstrap = r.bootstrap ?? [];
      skills = r.skills ?? [];
    } else {
      console.warn(`! recipe not found at ${rp} — the gate will run with no recipe`);
    }
  }

  // 1. refuse to work on a protected branch
  const ref = await out(o.repo, ["git", "rev-parse", "--abbrev-ref", "HEAD"]);
  if (["main", "master", "trunk"].includes(ref.text)) {
    console.error(`run: refusing to work on '${ref.text}' — check out the canonical branch first`);
    return 1;
  }

  // 2. worktree isolation
  const wt = join(o.repo, ".worktrees/night", slug);
  await mkdir(join(o.repo, ".worktrees/night"), { recursive: true });
  if (existsSync(wt)) {
    console.error(`run: worktree already exists: ${wt} (remove it, or use --keep next time)`);
    return 1;
  }
  console.log(`→ worktree ${wt}  (branch ${branch} from ${o.base})`);
  const mk = await sh(o.repo, ["git", "worktree", "add", "-b", branch, wt, o.base]);
  if (mk !== 0) {
    console.error("run: could not create worktree");
    return 1;
  }

  // 2b. a worktree is born empty: no node_modules, no .env, no installed deps. Bootstrap it, or the gate
  //     fails for a reason that has nothing to do with the agent's work.
  if (bootstrap.length) {
    for (const cmd of bootstrap) {
      console.log(`→ bootstrap: ${cmd}`);
      if ((await sh(wt, ["bash", "-c", cmd])) !== 0) {
        console.error(`run: bootstrap failed: ${cmd}`);
        await sh(o.repo, ["git", "worktree", "remove", "--force", wt]);
        return 1;
      }
    }
  } else if (!o.dryRun) {
    console.warn("! no bootstrap in the recipe — if the repo needs deps, the gate will fail for the wrong reason");
  }

  // 3. the agent
  const prompt = `${await Bun.file(PROMPT_PATH).text()}\n\n${sliceText}`;
  let agentOk = true;

  if (o.dryRun) {
    console.log("→ agent: SKIPPED (--dry-run); prompt length would be", prompt.length, "chars");
  } else {
    console.log(`→ agent: hermes -z <prompt> --in ${wt}${o.profile ? ` (profile ${o.profile})` : ""}${skills.length ? ` skills ${skills.join(",")}` : ""}`);
    const cmd = ["hermes", "-z", prompt, "--in", wt];
    if (o.profile) cmd.push("-p", o.profile);
    if (skills.length) cmd.push("--skills", skills.join(","));
    agentOk = (await sh(wt, cmd)) === 0;
    if (!agentOk) console.log("! agent exited non-zero — continuing to the gate, the code may still be good");
  }

  // 4. the gate — this is the only thing that decides pass/fail
  const verifyArgs = [
    VERIFY,
    ...(o.recipe ? ["--recipe", o.recipe] : []),
    "--repo",
    wt,
    "--json",
  ];
  const gateProc = Bun.spawn(["bun", ...verifyArgs], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const gateOut = await new Response(gateProc.stdout).text();
  const gateExit = await gateProc.exited;

  let verdict: RunRecord["verdict"] = gateExit === 0 ? "pass" : "fail";
  let status = "unknown";
  let digest = "";
  try {
    const v = JSON.parse(gateOut) as { verdict?: string; status?: string; digest?: string };
    verdict = v.verdict === "pass" ? "pass" : "fail";
    status = v.status ?? status;
    digest = v.digest ?? digest;
  } catch {
    status = "unparseable-gate-output";
  }
  console.log(`→ gate: ${verdict} (${status}) ${digest}`);

  // 5. land it (never merge, never main)
  let pr = "";
  if (verdict === "pass" && !o.dryRun) {
    const dirty = await out(wt, ["git", "status", "--porcelain"]);
    if (dirty.text) {
      await sh(wt, ["git", "add", "-A"]);
      await sh(wt, ["git", "commit", "-m", `night/${slug}: work from the run (agent left it uncommitted)`]);
    }
    if ((await sh(wt, ["git", "push", "-u", "origin", branch])) !== 0) {
      console.log("! push failed — branch is local only");
      verdict = "fail";
      status = "push-failed";
    } else {
      const body = `Gate: ${verdict} (${status}) ${digest}\n\nSlice: ${o.slice}\n`;
      const prOut = await out(wt, ["gh", "pr", "create", "--title", slug, "--body", body, "--head", branch]);
      pr = prOut.text.split("\n").find((l) => l.startsWith("https://")) ?? "";
      if (pr) console.log(`→ pr: ${pr}`);
    }
  }

  // 6. ledger
  const rec: RunRecord = {
    slice: slug,
    recipe: o.recipe || "-",
    repo: o.repo,
    verdict,
    status,
    digest,
    ms: Date.now() - started,
    ...(pr ? { pr } : {}),
    review: "pending",
  };
  await append(rec);

  // 7. cleanup
  if (!o.keep) {
    if (verdict === "pass") {
      await sh(o.repo, ["git", "worktree", "remove", "--force", wt]);
      console.log("→ worktree removed (branch kept; PR is the artifact)");
    } else {
      console.log(`→ worktree kept for inspection: ${wt}`);
    }
  }

  if (verdict !== "pass") {
    console.log(`\nSTOPPED — ${status}. Branch ${branch} ${pr ? "has a PR" : "is not a PR"}.`);
    return 1;
  }
  console.log(`\nDONE — ${slug} passed the gate${pr ? `: ${pr}` : ""}. A human merges.`);
  return agentOk ? 0 : 0;
}

process.exit(await main());
