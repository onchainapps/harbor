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
 *                          [--profile <agent>] [--agent-model M] [--agent-provider P]
 *                          [--base <ref>] [--dry-run] [--keep]
 *
 * --dry-run does everything except invoking the agent and pushing: it proves the plumbing on a throwaway repo.
 *
 * Exit: 0 slice completed and gated · 1 failed at some stage · 2 usage
 */

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { append, type RunRecord } from "./ledger.ts";
import { judgeLocal, parseSlice, section, setSliceStatus } from "./intake.ts";
import { loadRecipe, pickGate } from "./recipe.ts";
import { fetchResearch, summariseSources } from "./research.ts";
import { runKey } from "./paths.ts";
import { runReview, shouldReview } from "./review.ts";
import { authorPrompt, implementPrompt, isRed, outsideTestPaths, testReviewPrompt } from "./tests-first.ts";
import { MEMORY_FILE, appendMemory, lostLines, readMemory, summarise } from "./memory.ts";
import { removeWorktree, salvage } from "./salvage.ts";
import { acceptanceArtifacts, classifyInfra, missingArtifacts, recipeLooksDocsOnly, sliceFiles, touchesSlice } from "./policy.ts";
import { checkProvenance, parseProvenance } from "./provenance.ts";
import { GOAL_FILE, goalBlock, goalFromSlice, readGoal, recordRun, setGoal } from "./goal.ts";
import { describeRoute, hermesOneshot, parseAgentRoute, type AgentRoute } from "./agent.ts";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
const PROMPT_PATH = join(ROOT, "workflow/night-shift/PROMPT.md");
const RECIPES = join(ROOT, "workflow/recipes");
const VERIFY = join(HERE, "verify.ts");

/**
 * In `--json` mode every human line goes to stderr, so stdout is a single parseable object. An agent should never
 * have to scrape progress chatter to find a verdict.
 */
const JSON_MODE = Bun.argv.includes("--json");
const log = (...a: unknown[]) => { const s = a.map(String).join(" ") + "\n"; JSON_MODE ? process.stderr.write(s) : process.stdout.write(s); };
const logWarn = (...a: unknown[]) => process.stderr.write(a.map(String).join(" ") + "\n");

interface Opts {
  repo: string;
  slice: string;
  recipe: string;
  profile: string;
  /** Per-run Hermes -m / --provider overlay. Profile stays identity (issue #32). */
  route: AgentRoute;
  base: string;
  dryRun: boolean;
  keep: boolean;
  force: boolean;
  noPush: boolean;
  reuse: boolean;
  strict: boolean;
  json: boolean;
  /** Override the agent with an arbitrary command (stub/script). Used to test the loop without an LLM. */
  agent: string;
  /** Summariser agents over `## Research` sources. 0 = off; the recipe may set a default. */
  researchAgents: number;
  /** Set/refresh the standing goal from a file (or `-` for stdin) as part of the run. */
  goal: string;
  /** Skip the reviewer even when the diff touches code. */
  noReview: boolean;
  /** Review even a docs-only diff. */
  reviewAll: boolean;
  /** Resume a kept branch at the review phase (issue #28): re-run only what failed. */
  resume: string;
}

function parse(): Opts {
  const argv = Bun.argv.slice(2);
  const arg = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (argv.includes("--help") || argv.includes("-h")) {
    console.error(
      "usage: run.ts --repo <path> --slice <file> [--recipe NAME] [--profile AGENT] [--agent-model M] [--agent-provider P] [--base REF] [--dry-run] [--keep] [--goal FILE|-]",
    );
    process.exit(2);
  }
  const repo = arg("--repo");
  const slice = arg("--slice");
  if (!repo || (!slice && !argv.includes("--resume"))) {
    console.error("run: --repo and --slice are required (or --repo and --resume <branch>)");
    process.exit(2);
  }
  return {
    repo: resolve(repo),
    slice: slice ? resolve(slice) : "",
    recipe: arg("--recipe") ?? "",
    profile: arg("--profile") ?? "",
    route: parseAgentRoute(argv),
    base: arg("--base") ?? "HEAD",
    dryRun: argv.includes("--dry-run"),
    keep: argv.includes("--keep"),
    force: argv.includes("--force"),
    noPush: argv.includes("--no-push"),
    reuse: argv.includes("--reuse"),
    strict: argv.includes("--strict"),
    json: argv.includes("--json"),
    agent: argv.includes("--agent") ? (arg("--agent") ?? "") : "",
    researchAgents: Number(arg("--research-agents") ?? "0") || 0,
    goal: arg("--goal") ?? "",
    noReview: argv.includes("--no-review"),
    reviewAll: argv.includes("--review"),
    resume: arg("--resume") ?? "",
  };
}

async function sh(cwd: string, cmd: string[], env?: Record<string, string>): Promise<number> {
  if (JSON_MODE) {
    // stdout is reserved for the single result object. Child output (git, bun install) goes to stderr.
    const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...(env ?? {}) } });
    const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    process.stderr.write(o);
    process.stderr.write(e);
    return await p.exited;
  }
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

/**
 * Run a command, stream it to the console AND keep the text. The agent's own output is the only evidence of
 * *why* it failed — a provider outage, a missing skill, and an empty turn all exit non-zero and otherwise look
 * identical from the outside.
 */
async function shCaptured(
  cwd: string,
  cmd: string[],
  env?: Record<string, string>,
): Promise<{ code: number; text: string }> {
  const p = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...(env ?? {}) },
  });
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  process.stdout.write(o);
  process.stderr.write(e);
  return { code: await p.exited, text: `${o}\n${e}` };
}

function slugOf(slicePath: string): string {
  return slicePath.split("/").pop()!.replace(/\.md$/, "");
}

/* ------------------------------------------------------------------ main */

/** Where a skill can resolve from. Repo-local skills are discovered by cwd; profile skills by `--skills`. */
function resolveSkill(name: string, repo: string, profile: string): "repo" | "profile" | "missing" {
  const home = process.env.HOME ?? "";
  const repoSkill = join(repo, ".hermes/skills", name, "SKILL.md");
  if (existsSync(repoSkill)) return "repo";
  const paths = [
    join(home, ".hermes/skills", name, "SKILL.md"),
    profile ? join(home, ".hermes/profiles", profile, "skills", name, "SKILL.md") : "",
    join(home, ".hermes/profiles/default/skills", name, "SKILL.md"),
  ].filter(Boolean);
  return paths.some((p) => existsSync(p)) ? "profile" : "missing";
}

async function main(): Promise<number> {
  const o = parse();

  // `--resume <branch>`: the run already produced a branch; only a phase failed (usually the reviewer's transport).
  // Re-run that phase against the existing branch instead of making a human reconstruct gate + review by hand.
  if (o.resume) {
    if (!existsSync(o.repo)) {
      console.error(`run: repo does not exist: ${o.repo}`);
      return 2;
    }
    const base = o.base !== "HEAD" ? o.base : "main";
    const sliceText = o.slice && existsSync(o.slice) ? await Bun.file(o.slice).text() : undefined;
    const rv = await runReview({ repo: o.repo, base, head: o.resume, sliceText, profile: o.profile || undefined, route: o.route });
    const status = rv.verdict === "merge" ? "review-merge" : rv.verdict === "reject" ? "review-reject" : "review-pending";
    log(`resume ${o.resume}: ${rv.verdict} · ${rv.diffBytes} bytes · ${rv.ms}ms`);
    for (const x of rv.reasons.slice(0, 4)) log(`   · ${x}`);
    await append({
      slice: o.resume,
      recipe: o.recipe || "-",
      repo: o.repo,
      verdict: rv.verdict === "merge" ? "pass" : "fail",
      status,
      review: rv.verdict === "merge" ? "merged" : rv.verdict === "reject" ? "rejected" : "pending",
    });
    return rv.verdict === "merge" ? 0 : 1;
  }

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
  if (local) logWarn(`! --force: running a slice intake would reject (${local.reason})`);

  // 0b. the recipe: name (workflow/recipes/<name>.json) or path. bootstrap runs in a fresh worktree.
  if (!o.recipe) {
    // No recipe named? Use the repo's primary gate rather than running an agent and then having nothing to
    // check it against. Refusing is better than a run whose verdict means nothing.
    const g = await pickGate(o.repo);
    if (!g) {
      console.error(`run: no gate for ${o.repo} — 'harbor init --repo ${o.repo}' first. A run without a gate is a guess.`);
      return 1;
    }
    o.recipe = g;
    log(`→ gate: ${g} (primary for this repo)`);
  }
  let bootstrap: string[] = [];
  let skills: string[] = [];
  let agentSandbox: "none" | "bwrap" = "none";
  let memoryRewritten = 0;
  // Review defaults ON: an agent that writes code gets a second reader that did not write it. `review: false` in the
  // recipe and `--no-review` are the only opt-outs; a docs-only diff is skipped unless `review: true` or `--review`.
  let wantReview: boolean | undefined = undefined;
  /** Reviewer profile; empty = same as the run. A separate profile is a cleaner second opinion. */
  let reviewProfile = "";
  let recipeResearchNotes = 0;
  let testsFirst = false;
  let testCmd = "";
  let testPaths: string[] = ["tests/"];
  let recipeProtect: string[] = [];
  if (o.recipe) {
    // Use the shared loader, not raw JSON: a recipe that `extends` another must inherit its bootstrap, skills and
    // sandbox settings, and reading the file directly silently dropped all three.
    try {
      const r = await loadRecipe(o.recipe);
      bootstrap = r.bootstrap ?? [];
      skills = r.skills ?? [];
      agentSandbox = r.agentSandbox ?? "none";
      wantReview = r.review;
      reviewProfile = r.reviewProfile ?? "";
      recipeResearchNotes = r.researchNotes ?? 0;
      testsFirst = r.testsFirst === true;
      testCmd = r.testCmd ?? "";
      testPaths = r.testPaths ?? ["tests/"];
      recipeProtect = r.protect ?? [];
    } catch (err) {
      logWarn(`! ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 0c. preflight the skills. `--skills` only resolves profile/hub skills; a repo-local skill is discovered
  //     from the cwd, which is why 2c links .hermes into the worktree. An unresolvable skill aborts the whole
  //     agent turn at the harness ("Error: unknown_skill"), so it must be caught here, not after the worktree
  //     is built. Learned the hard way on the first live run.
  const passSkills: string[] = [];
  for (const s of skills) {
    const where = resolveSkill(s, o.repo, o.profile);
    if (where === "missing") {
      console.error(`run: skill '${s}' is not installed (checked the repo, your profile, and the hub)`);
      console.error("     install it, drop it from the recipe, or run without it. Not starting the agent.");
      return 1;
    }
    if (where === "profile") passSkills.push(s);
    else log(`→ skill ${s}: repo-local, will resolve from the worktree cwd`);
  }

  // 0d. arming check. A run on an unarmed repo is a run whose guardrails are assumptions.
  {
    const prof = o.profile || "default";
    const d = Bun.spawnSync(["bun", join(HERE, "doctor.ts"), "--repo", o.repo, "--profile", prof, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const report = JSON.parse(new TextDecoder().decode(d.stdout)) as {
        armed: boolean;
        checks: { id: string; level: string; detail: string }[];
      };
      if (!report.armed) {
        const fails = report.checks.filter((c) => c.level === "fail");
        logWarn(`! not armed for profile '${prof}': ${fails.map((f) => `${f.id} (${f.detail})`).join("; ")}`);
        if (o.strict) {
          console.error("  --strict: refusing to run on an unarmed repo.");
          return 1;
        }
      } else {
        log(`→ doctor: ARMED for profile '${prof}'`);
      }
    } catch {
      logWarn("! doctor could not be parsed — continuing without the arming check");
    }
  }

  // 1. the trunk is the *right* place to stand. The run always creates its own branch in its own worktree, so
  //    "HEAD is main" is normal, not dangerous — refusing it made the loop unusable on a repo sitting on trunk.
  //    What must be refused is `--reuse` pointing at a protected branch: that would commit straight to trunk.
  const ref = await out(o.repo, ["git", "rev-parse", "--abbrev-ref", "HEAD"]);
  const onProtected = ["main", "master", "trunk"].includes(ref.text);
  if (o.reuse && onProtected) {
    console.error(`run: --reuse with '${ref.text}' checked out would commit to the trunk — refusing`);
    return 1;
  }
  if (onProtected) log(`→ branching from ${ref.text} (the run never commits to it)`);

  // 2. worktree isolation
  const wt = join(o.repo, ".worktrees/night", slug);
  // Resolve the base ONCE. `--base HEAD` is a moving label; comparing against it later gives `HEAD..HEAD`,
  // which is always zero commits — that bug made a perfectly good run report "the agent produced nothing".
  const baseSha = (await out(o.repo, ["git", "rev-parse", o.base])).text || "HEAD";
  await mkdir(join(o.repo, ".worktrees/night"), { recursive: true });
  if (existsSync(wt)) {
    console.error(`run: worktree already exists: ${wt} (remove it, or use --keep next time)`);
    return 1;
  }
  log(`→ worktree ${wt}  (branch ${branch} from ${o.base})`);
  // A dry run gets a detached worktree: no branch means the rehearsal leaves nothing to collide with next time.
  // (Before this, every dry run minted a `night/<slug>` branch and the next rehearsal died on "already exists".)
  const mk = o.dryRun && !o.reuse
    ? await sh(o.repo, ["git", "worktree", "add", "--detach", wt, o.base])
    : await sh(o.repo, ["git", "worktree", "add", ...(o.reuse ? [] : ["-b", branch]), wt, o.reuse ? branch : o.base]);
  if (mk !== 0) {
    const exists = (await out(o.repo, ["git", "rev-parse", "--verify", "--quiet", branch])).code === 0;
    console.error("run: could not create worktree");
    if (exists && !o.reuse) {
      console.error(`  branch '${branch}' already exists — pass --reuse to continue on it, or delete it first.`);
    }
    return 1;
  }

  // 2b. Attribution, per worktree. Env alone is not enough: a live agent run produced commits authored by the
  // repo's own `user.name`, which defeats the whole point of knowing which commits no human has read. Setting it
  // in the worktree's own config survives env sanitisation and overrides the repo config without touching it.
  const agentName = o.profile || "harbor-agent";
  await sh(o.repo, ["git", "config", "extensions.worktreeConfig", "true"]);
  await sh(wt, ["git", "config", "--worktree", "user.name", agentName]);
  await sh(wt, ["git", "config", "--worktree", "user.email", `${agentName}@agent.local`]);

  // 2c. a worktree is born empty: no node_modules, no .env, no installed deps — and no .hermes, which is
  //     where the repo's skills and deny hook live. Bootstrap it, or the gate fails for a reason that has
  //     nothing to do with the agent's work.
  if (bootstrap.length) {
    for (const cmd of bootstrap) {
      log(`→ bootstrap: ${cmd}`);
      if ((await sh(wt, ["bash", "-c", cmd])) !== 0) {
        console.error(`run: bootstrap failed: ${cmd}`);
        await sh(o.repo, ["git", "worktree", "remove", "--force", wt]);
        return 1;
      }
    }
  } else if (!o.dryRun) {
    logWarn("! no bootstrap in the recipe — if the repo needs deps, the gate will fail for the wrong reason");
  }

  // 2c. carry the repo's agent config into the worktree. `.hermes/` is usually untracked, so a worktree gets
  //     no skills and no deny hook. Linking the source repo's copy is the difference between "the loop follows
  //     the repo's rules" and "the loop runs naked".
  const srcHermes = join(o.repo, ".hermes");
  if (existsSync(srcHermes) && !existsSync(join(wt, ".hermes"))) {
    await sh(wt, ["ln", "-s", srcHermes, join(wt, ".hermes")]);
    log("→ linked .hermes (skills + hooks) into the worktree");
  }

  // 3. the agent
  // Research first: if the slice names URLs, fetch them into the worktree as text. The agent gets sources it can
  // cite, not a browser it can wander in. Failures are recorded in research/SOURCES.md rather than swallowed.
  const research = await fetchResearch({
    sliceText,
    worktree: wt,
    slug,
    fetchScript: join(ROOT, "fetch.ts"),
  });
  if (research) {
    const ok = research.sources.filter((s) => s.ok).length;
    log(`→ research: ${ok}/${research.sources.length} sources → ${research.dir.replace(o.repo, ".")}`);
    for (const s of research.sources.filter((x) => !x.ok)) logWarn(`  ! ${s.name}: ${s.note}`);

    // Fan-out: one summariser per source, bounded. The writer then gets short cited notes and an explicit
    // "UNVERIFIED: ..." line per source, instead of a page it will skim.
    const width = o.researchAgents || recipeResearchNotes;
    if (width > 0) {
      const notes = await summariseSources({
        sources: research.sources,
        worktree: wt,
        agentCmd: o.agent || undefined,
        profile: o.profile || undefined,
        route: o.route,
        taskFile: o.slice,
        concurrency: width,
      });
      log(`→ research notes: ${notes.filter((n) => n.ok).length}/${notes.length} summarised`);
    }
  }
  // Two-author slices: A writes the tests (peer-reviewed, proven red), B implements. A test author who sees only
  // the Acceptance section writes tests that miss the point; one who sees B's plan loses independence. A gets the
  // task, the file boundary and the research — never the implementation.
  let phaseAPrompt = "";
  let implBase = "";
  if (testsFirst && !o.dryRun) {
    if (!testCmd) {
      logWarn("! testsFirst needs `testCmd` in the recipe — refusing to guess the test command");
      return 1;
    }
    const covered = testPaths.every((tp) => (recipeProtect ?? []).some((p) => tp.startsWith(p) || p === tp));
    if (!covered) {
      logWarn(`! testsFirst needs \`protect\` to cover ${testPaths.join(", ")} — otherwise the implementer can edit the tests it is graded by`);
      return 1;
    }

    const notesText = existsSync(join(wt, "research", "NOTES.md"))
      ? await Bun.file(join(wt, "research", "NOTES.md")).text()
      : "";
    phaseAPrompt = authorPrompt({ sliceText, researchNotes: notesText, testPaths, testCmd });
    log("→ phase A: tests author (sees the task, not the implementation)");
    const a = await shCaptured(
      wt,
      o.agent
        ? ["bash", "-lc", o.agent]
        : hermesOneshot(phaseAPrompt, { profile: o.profile || undefined, route: o.route, inDir: wt }),
      {
        HARBOR_PHASE: "tests",
        HARBOR_TEST_PATHS: testPaths.join(","),
      },
    );
    if (a.code !== 0) logWarn("! tests author exited non-zero — checking what it left behind");

    const changed = (await out(wt, ["git", "diff", "--name-only", `${baseSha}..HEAD`])).text
      .split("\n")
      .filter(Boolean);
    const untracked = (await out(wt, ["git", "ls-files", "--others", "--exclude-standard"])).text
      .split("\n")
      .filter(Boolean);
    const outside = outsideTestPaths([...changed, ...untracked], testPaths);
    if (outside.length) {
      logWarn(`! tests author touched files outside ${testPaths.join(", ")}: ${outside.join(", ")}`);
      return 1;
    }
    if (changed.length === 0 && untracked.length === 0) {
      logWarn("! tests author wrote nothing");
      return 1;
    }
    if (untracked.length) {
      await sh(wt, ["git", "add", "-A"]);
      await sh(wt, ["git", "commit", "-m", `tests: acceptance for ${slug} (authored before implementation)`]);
    }

    // The red run: a test that is green before the change is not a test of the change.
    const redRun = Bun.spawn(["bash", "-c", testCmd], { cwd: wt, stdout: "pipe", stderr: "pipe" });
    const redOut = await new Response(redRun.stdout).text();
    const redErr = await new Response(redRun.stderr).text();
    const redExit = await redRun.exited;
    const red = { exit: redExit, tail: `${redOut}\n${redErr}`.split("\n").filter(Boolean).slice(-12) };
    if (!isRed(red)) {
      logWarn(`! the tests are GREEN before any implementation (exit ${redExit}) — they do not test this change`);
      return 1;
    }
    log(`→ phase A: red run exits ${redExit} (as it should)`);

    // Peer review of the tests, with the red run as evidence.
    const testDiff = (await out(wt, ["git", "diff", `${baseSha}..HEAD`])).text;
    const tr = await runReview({
      repo: o.repo,
      base: baseSha,
      head: branch,
      customPrompt: testReviewPrompt({ diff: testDiff.slice(0, 40_000), red, sliceText, testCmd }),
      agentCmd: o.agent || undefined,
      profile: o.profile || undefined,
      route: o.route,
    });
    log(`→ phase A review: ${tr.verdict} · ${tr.ms}ms`);
    for (const x of tr.reasons.slice(0, 3)) log(`   · ${x}`);
    if (tr.verdict !== "merge") {
      logWarn("! the tests were rejected — stopping before any implementation exists");
      return 1;
    }
    // From here the implementer is graded against A's tests, not against trunk: `protect` then means "B did not
    // touch it" instead of "nothing changed since main" — otherwise the guard blocks the tests A legitimately added.
    implBase = (await out(wt, ["git", "rev-parse", "HEAD"])).text;
  }

  // The worktree path goes in the prompt, in capitals, because a profile with project history will happily walk
  // back to the checkout it remembers. That is exactly how one run committed three times in `client/`.
  const header = `## WORK IN THIS DIRECTORY AND NOWHERE ELSE

    ${wt}

Before any edit: run \`pwd\` and confirm it prints that exact path. If it does not, \`cd\` there. Never work in
\`wild_west/client\` or any other checkout — those are other people's trees. Commit only inside this worktree.

`;
  // Project memory: the why that commits do not carry. Read every run, bounded to a few hundred tokens.
  const memoryBefore = await readMemory(wt);
  const memoryView = summarise(memoryBefore);
  if (memoryView) log(`→ memory: ${memoryView.split("\n").length} lines of project context in the prompt`);

  const basePrompt = await Bun.file(PROMPT_PATH).text();
  const memoryBlock = memoryView
    ? `\n## Project memory — why, from previous sessions\n\nAppend to it (${MEMORY_FILE}) when you learn something durable: a decision and its reason, a dead end, a gotcha. Do not rewrite it.\n\n${memoryView}\n`
    : `\n## Project memory\n\nNo ${MEMORY_FILE} yet. If you learn something durable — a rejected approach, an environment trap — append one line to it.\n`;
  // Standing goal. Read from the source repo (the worktree may predate GOAL.md), and if the slice carries a long
  // goal while the repo has none, set it here: a chat composer rejects or truncates long goals, a slice file does not.
  let goalText = (await readGoal(o.repo)) ?? (await readGoal(wt));
  // `--goal <file|->`: the agent that just received a long goal persists it in the same command it already runs.
  // An existing active goal is not overwritten by a run — setGoal refuses, and the run uses what is there.
  if (o.goal) {
    const text =
      o.goal === "-" ? await new Response(Bun.stdin.stream()).text() : await Bun.file(o.goal).text();
    const res = await setGoal(o.repo, text).catch((e: unknown) => {
      logWarn(`! --goal not applied: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    });
    if (res) {
      goalText = text;
      await Bun.write(join(wt, GOAL_FILE), `${text.trim()}\n`);
      log(`→ goal: set from --goal (${GOAL_FILE})`);
    }
  }
  if (!goalText) {
    const embedded = goalFromSlice(sliceText);
    if (embedded) {
      const res = await setGoal(o.repo, embedded).catch(() => null);
      if (res) {
        goalText = embedded;
        await Bun.write(join(wt, GOAL_FILE), `${embedded}\n`);
        log(`→ goal: set from the slice (${GOAL_FILE})`);
      }
    }
  }
  const goalTextOut = goalText ? `\n${goalBlock(goalText)}\n` : "";
  if (goalText) {
    log(`→ goal: ${goalText.split("\n")[0]!.replace(/^GOAL:\s*/i, "").slice(0, 80)}`);
    await recordRun(o.repo).catch(() => {});
  }

  const prompt = testsFirst
    ? `${basePrompt}${memoryBlock}${goalTextOut}\n\n${header}${implementPrompt({ sliceText, testPaths })}`
    : `${basePrompt}${memoryBlock}${goalTextOut}\n\n${header}${sliceText}`;
  let agentOk = true;
  let infraFailure: string | null = null;
  let lastAgentText = "";
  let tokensUsed = 0;
  let costUsd = 0;
  if (o.dryRun) {
    log("→ agent: SKIPPED (--dry-run); prompt length would be", prompt.length, "chars");
  } else {
    log(
      o.agent
        ? `→ agent: STUB ${o.agent.slice(0, 60)}${o.agent.length > 60 ? "…" : ""}`
        : `→ agent: hermes -z <prompt> --in ${wt}${describeRoute(o.profile || undefined, o.route)}${passSkills.length ? ` skills ${passSkills.join(",")}` : ""}`,
    );
    // NOTE: --no-restore-cwd is rejected by the gateway ("Unsupported gateway CLI options"), and --in is the
    // documented mechanism ("the gateway keeps the session's frozen cwd"). Isolation is therefore enforced by
    // the prompt header below plus the wrong-tree check after the run, not by a flag.
    const cmd = hermesOneshot(prompt, {
      profile: o.profile || undefined,
      route: o.route,
      inDir: wt,
      skills: passSkills,
    });
    // A stub agent is how the loop gets tested without a model. The prompt still goes to a file, so a stub can
    // read the same thing a real agent would: this is the seam that makes run/watch/merge deterministically testable.
    const key = runKey(o.repo, slug);
    const promptPath = join(ROOT, ".harbor", `prompt-${key}.md`);
    await mkdir(join(ROOT, ".harbor"), { recursive: true });
    await Bun.write(promptPath, prompt);
    // The agent is the biggest attack surface in the loop: more tools than the gate, and until now full filesystem
    // access. `agentSandbox: "bwrap"` gives it a read-only root, its own state dir writable, network, and the
    // worktree — nothing else. Verified against a real `hermes -z` turn before this shipped.
    const home = process.env.HOME ?? "";
    const agentCmdRaw = o.agent ? ["bash", "-lc", o.agent] : cmd;
    // Bind the minimum: the agent's own state (writable), package caches (read-only), sockets. Everything else in
    // $HOME stays read-only — binding all of $HOME writable would let it edit every other project on the machine.
    const binds: string[] = [];
    const bind = (p: string, rw = true) => {
      if (existsSync(p)) binds.push(rw ? "--bind" : "--ro-bind", p, p);
    };
    bind(join(home, ".hermes"));          // config, auth, sessions
    bind(join(home, ".cache"));           // tool caches
    bind(join(home, ".bun"), false);      // bun's install cache is read-only
    bind("/run");                         // sockets some CLIs expect
    const agentCmd =
      agentSandbox === "bwrap"
        ? [
            "bwrap",
            "--ro-bind", "/", "/",
            "--dev", "/dev",
            "--proc", "/proc",
            "--tmpfs", "/tmp",
            ...binds,
            "--bind", wt, wt,               // the only project tree it can write
            "--die-with-parent",
            "--unshare-pid",
            "--chdir", wt,
            ...agentCmdRaw,
          ]
        : agentCmdRaw;
    // Usage is the ledger's headline number; without it cost-per-accepted-change is a fiction.
    const usagePath = join(ROOT, ".harbor", `usage-${key}.json`);
    await mkdir(join(ROOT, ".harbor"), { recursive: true });
    cmd.push("--usage-file", usagePath);
    // Attribution. Env for this process tree, worktree config for anything that ignores env (see 2b).
    const agentEnv = {
      GIT_AUTHOR_NAME: agentName,
      GIT_AUTHOR_EMAIL: `${agentName}@agent.local`,
      GIT_COMMITTER_NAME: agentName,
      GIT_COMMITTER_EMAIL: `${agentName}@agent.local`,
    };
    const ran = await shCaptured(wt, agentCmd, {
      ...agentEnv,
      HARBOR_PROMPT_FILE: promptPath,
      HARBOR_WORKTREE: wt,
      HARBOR_SLICE: slug,
      ...(research ? { HARBOR_RESEARCH_DIR: research.dir } : {}),
    });
    agentOk = ran.code === 0;
    lastAgentText = ran.text;

    // Append-only memory. A memory an agent can rewrite is a memory that will be rewritten to fit the story.
    const memoryAfter = await readMemory(wt);
    const lost = lostLines(memoryBefore, memoryAfter);
    if (lost.length) {
      logWarn(`! ${MEMORY_FILE} is append-only — ${lost.length} line(s) were removed or rewritten:`);
      for (const l of lost.slice(0, 3)) logWarn(`   - ${l.slice(0, 100)}`);
      logWarn("  restoring nothing automatically: the diff is yours to explain.");
      memoryRewritten = lost.length;
    }
    if (existsSync(usagePath)) {
      try {
        const u = (await Bun.file(usagePath).json()) as {
          total_tokens?: number;
          estimated_cost_usd?: number;
          input_tokens?: number;
          output_tokens?: number;
        };
        tokensUsed = u.total_tokens ?? 0;
        costUsd = u.estimated_cost_usd ?? 0;
        log(
          `→ usage: ${tokensUsed} tokens (in ${u.input_tokens ?? "?"} / out ${u.output_tokens ?? "?"}) · $${costUsd.toFixed(4)}`,
        );
      } catch {
        logWarn("! usage file present but unreadable — ledger will record 0");
      }
    }
    if (!agentOk) {
      // Distinguish infrastructure from the slice. These read identically as "exit non-zero" otherwise, and
      // the difference decides whether you retry, fix your config, or rewrite the task.
      const t = lastAgentText ?? "";
      if (/didn't respond in time|Connection error|temporarily unavailable|ECONNREFUSED|Provider said/i.test(t)) {
        infraFailure = "provider-unavailable";
      } else if (/unknown_skill|Skill .* not found/i.test(t)) {
        infraFailure = "skill-unavailable";
      } else if (/rate limit|quota|402|429/i.test(t)) {
        infraFailure = "quota";
      }
      log(
        infraFailure
          ? `! agent could not run: ${infraFailure} — infrastructure, not the slice`
          : "! agent exited non-zero — continuing to the gate, the code may still be good",
      );
    }
  }

  // 3b. Three ways a run can lie if the gate speaks first: the agent never ran, the branch did not change what the
  // slice said it would, or the Acceptance names an artifact the branch does not contain. None of them is a verdict on
  // the code, so the gate is not run (issues #27, #28).
  let preGate: { status: string; why: string } | null = null;
  if (infraFailure) {
    preGate = { status: "blocked-infra", why: `the agent never ran: ${infraFailure}` };
  } else if (!o.dryRun) {
    const dirty = (await out(wt, ["git", "status", "--porcelain"]))
      .text.split("\n")
      .filter(Boolean)
      .map((l) => l.replace(/^\s*\S+\s+/, "").trim());
    const committed = (await out(wt, ["git", "diff", "--name-only", baseSha, "HEAD"])).text.split("\n").filter(Boolean);
    const changed = [...new Set([...committed, ...dirty])];
    const listed = sliceFiles(sliceText);
    if (listed.length && !touchesSlice(listed, changed)) {
      preGate = {
        status: "no-op",
        why: `slice lists ${listed.slice(0, 3).join(", ")}; the branch changed ${changed.join(", ") || "nothing"}`,
      };
    } else {
      const missing = missingArtifacts(acceptanceArtifacts(sliceText), (f) => existsSync(join(wt, f)));
      if (missing.length) {
        preGate = { status: "acceptance-missing", why: `Acceptance names ${missing.join(", ")}; not present on the branch` };
      }
    }
    // Provenance: a promotion/daily slice names the commits and feature markers its base must carry. A rebuild that
    // silently dropped the incumbent's engine work must fail here, not pass a gate that never asked (issue #30).
    if (!preGate) {
      const prov = parseProvenance(sliceText);
      if (prov.commits.length || prov.features.length) {
        const res = await checkProvenance(wt, prov);
        if (!res.ok) preGate = { status: "provenance-missing", why: res.missing.join("; ") };
      }
    }
    // A docs gate cannot judge a code slice. Warn loudly rather than pretend the verdict means the build works.
    if (!preGate && listed.length && listed.some((f) => /\.(ts|tsx|js|py|rs|go|hs|ak|sol)$/.test(f))) {
      const rp = o.recipe ? (o.recipe.endsWith(".json") ? resolve(o.recipe) : join(RECIPES, `${o.recipe}.json`)) : "";
      if (rp && existsSync(rp)) {
        const rec = (await Bun.file(rp).json()) as { steps?: { cmd: string }[] };
        if (recipeLooksDocsOnly(rec.steps ?? [])) {
          logWarn(`! gate "${o.recipe}" has no compiler or test step, but the slice touches code — this verdict proves little`);
        }
      }
    }
  }

  // 4. the gate — this is the only thing that decides pass/fail
  // A slice may name extra gate steps in a `## Gate` section. Those run IN the gate, not as prose, which is the
  // fix for L8: "acceptance the gate does not run" is acceptance nobody checks.
  let recipeForGate = o.recipe;
  {
    const gateLines = section(sliceText, "Gate")
      .split("\n")
      .map((l) => l.replace(/^\s*[-*]\s*/, "").replace(/`/g, "").trim())
      .filter((l) => l && !l.startsWith(">"));
    if ((gateLines.length || implBase) && o.recipe) {
      const rp = o.recipe.endsWith(".json") ? resolve(o.recipe) : join(RECIPES, `${o.recipe}.json`);
      if (existsSync(rp)) {
        const base = (await Bun.file(rp).json()) as { steps: { id: string; cmd: string }[] } & Record<string, unknown>;
        const extra = gateLines.map((line, i) => {
          const [maybeId, ...rest] = line.split(":");
          const cmd = rest.length ? rest.join(":").trim() : line;
          return { id: (rest.length ? maybeId : `slice-${i + 1}`).replace(/[^\w.-]/g, "-"), cmd, timeoutSec: 600 };
        });
        const merged = {
          ...base,
          name: `${base.name}-slice`,
          // The guard must diff the implementer's work, not the whole branch including A's tests.
          ...(implBase ? { base: implBase } : {}),
          steps: [...base.steps, ...extra],
        };
        const tmp = join(ROOT, ".harbor", `gate-${runKey(o.repo, slug)}.json`);
        await mkdir(join(ROOT, ".harbor"), { recursive: true });
        await Bun.write(tmp, JSON.stringify(merged, null, 2));
        recipeForGate = tmp;
        if (extra.length) log(`→ gate: +${extra.length} slice step(s) from ## Gate`);
        if (implBase) log("→ gate: guard is measured from the tests commit (implementer's base)");
      }
    }
  }

  const verifyArgs = [
    VERIFY,
    ...(recipeForGate ? ["--recipe", recipeForGate] : []),
    "--repo",
    wt,
    "--json",
  ];
  let gateOut = "";
  let gateErr = "";
  let gateExit = 1;
  if (preGate) {
    gateOut = JSON.stringify({ verdict: "fail", status: preGate.status, digest: "" });
    gateErr = preGate.why;
    logWarn(`! gate skipped: ${preGate.why}`);
  } else {
  const gateProc = Bun.spawn(["bun", ...verifyArgs], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    // Gate steps get the base the run started from, so a slice can scope itself without guessing HEAD~1.
    env: { ...process.env, HARBOR_BASE: baseSha, HARBOR_SLICE: slug, HARBOR_BRANCH: branch },
  });
  gateOut = await new Response(gateProc.stdout).text();
  gateErr = await new Response(gateProc.stderr).text();
  gateExit = await gateProc.exited;
  }

  let verdict: RunRecord["verdict"] = gateExit === 0 ? "pass" : "fail";
  let status = "unknown";
  let digest = "";
  let questions: string[] = [];
  try {
    const v = JSON.parse(gateOut) as {
      verdict?: string;
      status?: string;
      digest?: string;
      openQuestions?: string[];
    };
    verdict = v.verdict === "pass" ? "pass" : "fail";
    status = v.status ?? status;
    digest = v.digest ?? digest;
    questions = v.openQuestions ?? [];
  } catch {
    status = "unparseable-gate-output";
    // Never swallow why. A gate that crashed and a gate that failed look identical from the outside otherwise.
    const why = `${gateErr}\n${gateOut}`.split("\n").filter(Boolean).slice(0, 6).join("\n");
    logWarn(`! the gate did not return JSON (exit ${gateExit}):`);
    logWarn(why || "(no output at all)");
  }
  // A memory the agent rewrote voids the run even if the gate is green: the gate cannot see that the project's own
  // history was edited to fit the story.
  if (memoryRewritten) {
    verdict = "fail";
    status = "memory-rewritten";
  }
  log(`→ gate: ${verdict} (${status}) ${digest}`);
  // The frontier travels with the verdict. A green gate is the moment a session would otherwise stop looking.
  if (questions.length) {
    log(`→ open questions (${MEMORY_FILE}):`);
    for (const q of questions) log(`   · ${q}`);
  }

  // 4a. Record the outcome in project memory — one line, the kind a human cannot reconstruct from a diff later.
  if (verdict === "pass") {
    try {
      await appendMemory(wt, "decisions", `${slug} · gate ${digest} · ${status}`, { by: agentName });
      await sh(wt, ["git", "add", MEMORY_FILE]);
      await sh(wt, ["git", "commit", "-qm", `memory: ${slug} (${status})`]);
    } catch (err) {
      logWarn(`! could not record the run in ${MEMORY_FILE}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 4b. Adversarial review — read-only: it reads the diff as text, gets no checkout, and cannot write. A gate says
  // "it compiles and the tests pass"; this asks whether a maintainer would merge it. A rejection opens nothing.
  // Default ON for any diff that touches code: the agent that wrote it does not get to be its own reader.
  if (verdict === "pass" && !o.dryRun) {
    // The agent usually leaves its work uncommitted, and the reviewer reads the *branch* — without this the diff it
    // sees is only the memory commit, so a code change is reported as "docs/config only". Commit first, review second.
    if ((await out(wt, ["git", "status", "--porcelain"])).text) {
      await sh(wt, ["git", "add", "-A"]);
      await shCaptured(
        wt,
        ["git", "commit", "-m", `night/${slug}: work from the run (agent left it uncommitted)`],
        {
          GIT_AUTHOR_NAME: "harbor-runner",
          GIT_AUTHOR_EMAIL: "harbor-runner@agent.local",
          GIT_COMMITTER_NAME: "harbor-runner",
          GIT_COMMITTER_EMAIL: "harbor-runner@agent.local",
        },
      );
    }
    const changed = (await out(o.repo, ["git", "diff", "--name-only", `${baseSha}..${branch}`])).text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const decision = shouldReview({
      recipeReview: wantReview,
      files: changed,
      force: o.reviewAll,
      disabled: o.noReview,
    });
    if (!decision.review) {
      log(`→ review: skipped (${decision.why})`);
    } else {
      log(`→ review: ${decision.why}`);
      const reviewArgs = {
        repo: o.repo,
        base: baseSha,
        head: branch,
        sliceText,
        agentCmd: o.agent || undefined,
        profile: reviewProfile || o.profile || undefined,
        route: o.route,
      };
      let rv = await runReview(reviewArgs);
      // One retry on a transport failure: the branch is fine, the reviewer's gateway was not (issue #28).
      if (rv.verdict === "unparseable" && classifyInfra(rv.reasons.join("\n"))) {
        logWarn("! reviewer transport failed — one retry in 3s");
        await new Promise((r) => setTimeout(r, 3000));
        rv = await runReview(reviewArgs);
      }
      log(`→ review: ${rv.verdict} · ${rv.diffBytes} bytes${rv.truncated ? " (truncated)" : ""} · ${rv.ms}ms`);
      for (const x of rv.reasons.slice(0, 4)) log(`   · ${x}`);
      if (rv.verdict !== "merge") {
        verdict = "fail";
        // A reviewer that could not be reached (429, gateway draining, timeout) is infrastructure, not a judgement.
        // It must not block the slice, and it must not be reported as a rejection (issue #28).
        const infra = rv.verdict === "unparseable" && classifyInfra(rv.reasons.join("\n"));
        if (infra) {
          status = "blocked-infra";
          logWarn("! review transport failed — branch kept as review-pending; resumable with `harbor review --head " + branch + "`");
        } else if (rv.verdict === "unparseable") {
          status = "review-pending";
          logWarn("! reviewer answered without a verdict — branch kept as review-pending; slice stays ready");
        } else
        status = `review-${rv.verdict}`;
        // A rejected slice must not still read `ready`: the board would show it as queued and `pursue` would claim it
        // again without a human deciding that a rejected change should be retried.
        if (status.startsWith("review-reject"))
        try {
          const sliceFile = resolve(o.slice);
          const before = await Bun.file(sliceFile).text();
          const after = setSliceStatus(
            before,
            "blocked",
            `review-${rv.verdict} ${new Date().toISOString()} — ${rv.reasons[0] ?? "no reason given"}; not retried until a human resets the status`,
          );
          if (after !== before) await Bun.write(sliceFile, after);
          log(`→ slice: ${slug} marked blocked (review-${rv.verdict})`);
        } catch (err) {
          logWarn(`! could not update the slice status: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // 5. land it (never merge, never main)
  let pr = "";
  const remotes = await out(wt, ["git", "remote"]);
  const hasRemote = remotes.text.trim().length > 0;
  const canPush = !o.noPush && hasRemote;

  if (!hasRemote) {
    logWarn("! no git remote in this repo — branch stays local: no push, no PR");
  }

  if (verdict === "pass" && !o.dryRun) {
    const dirty = await out(wt, ["git", "status", "--porcelain"]);
    if (dirty.text) {
      await sh(wt, ["git", "add", "-A"]);
      // Attribute the runner's own tidying to the runner, not to the operator.
      await shCaptured(
        wt,
        ["git", "commit", "-m", `night/${slug}: work from the run (agent left it uncommitted)`],
        {
          GIT_AUTHOR_NAME: "harbor-runner",
          GIT_AUTHOR_EMAIL: "harbor-runner@agent.local",
          GIT_COMMITTER_NAME: "harbor-runner",
          GIT_COMMITTER_EMAIL: "harbor-runner@agent.local",
        },
      );
    } else {
      const commits = await out(wt, ["git", "rev-list", "--count", `${baseSha}..HEAD`]);
      if (commits.text === "0") {
        if (infraFailure) {
          logWarn(`! the agent never ran: ${infraFailure}`);
          verdict = "fail";
          status = infraFailure;
        } else {
          // Did it work somewhere else? A restored cwd is invisible from here, but the source repo moving is not.
          const elsewhere = await out(o.repo, ["git", "rev-list", "--count", `${baseSha}..HEAD`]);
          if (Number(elsewhere.text) > 0) {
            logWarn("! the agent committed in the SOURCE repo, not in this worktree — wrong tree");
            logWarn(`  isolation failed: it worked in ${o.repo}, on ${ref.text}`);
            verdict = "fail";
            status = "wrong-tree";
          } else {
            logWarn("! the branch has no commits — the agent produced nothing");
            verdict = "fail";
            status = "no-work";
          }
        }
      }
    }
  }

  if (verdict === "pass" && !o.dryRun && canPush) {
    if ((await sh(wt, ["git", "push", "-u", "origin", branch])) !== 0) {
      log("! push failed — branch is local only");
      status = "push-failed";
    } else {
      const body = `Gate: ${verdict} (${status}) ${digest}\n\nSlice: ${o.slice}\n`;
      const prOut = await out(wt, ["gh", "pr", "create", "--title", slug, "--body", body, "--head", branch]);
      pr = prOut.text.split("\n").find((l) => l.startsWith("https://")) ?? "";
      if (pr) log(`→ pr: ${pr}`);
    }
  } else if (verdict === "pass" && !o.dryRun) {
    status = "passed-local-only";
    log(`→ local only: review with \`git -C ${o.repo} log --oneline ${baseSha.slice(0, 8)}..${branch}\``);
  }

  // 6. cleanup + salvage. This runs BEFORE the ledger line, because a salvage is part of the outcome: a worktree that
  // was carrying uncommitted work is exactly what has been lost before (issue #11). Never delete it — commit to
  // `wip/*`, export a patch, then remove.
  let salvaged: { branch?: string; patch?: string; files?: number } | null = null;
  if (!o.keep) {
    if (verdict === "pass" || o.dryRun) {
      const first = removeWorktree(o.repo, wt);
      if (first.removed) {
        log("→ worktree removed (branch kept; PR is the artifact)");
      } else {
        const s = await salvage(wt, { slug }).catch((err: unknown) => {
          logWarn(`! salvage failed: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        });
        if (s?.status === "saved") {
          salvaged = { branch: s.branch, patch: s.patch, files: s.files };
          log(`→ salvage: ${s.files} unsaved file(s) → ${s.branch}${s.patch ? ` · patch ${s.patch}` : ""}`);
          if (verdict === "pass") status = "dirty";
        }
        const second = removeWorktree(o.repo, wt);
        if (second.removed) log("→ worktree removed after salvage");
        else logWarn(`! worktree kept for inspection: ${wt}`);
      }
    } else {
      log(`→ worktree kept for inspection: ${wt}`);
    }
  }

  // 7. ledger
  const rec: RunRecord = {
    slice: slug,
    recipe: o.recipe || "-",
    repo: o.repo,
    verdict,
    status,
    digest,
    ms: Date.now() - started,
    ...(tokensUsed ? { tokens: tokensUsed } : {}),
    ...(costUsd ? { costUsd } : {}),
    ...(pr ? { pr } : {}),
    ...(salvaged ? { salvaged } : {}),
    review: "pending",
  };
  await append(rec);

  if (JSON_MODE) {
    // One object on stdout, everything human on stderr. `run` used to print prose and leave an agent scraping it.
    process.stdout.write(
      `${JSON.stringify(
        {
          slice: slug,
          recipe: rec.recipe,
          repo: o.repo,
          branch,
          verdict,
          status,
          digest,
          tokens: tokensUsed,
          costUsd,
          ms: rec.ms,
          pr: pr || null,
          worktree: existsSync(wt) ? wt : null,
          ledger: rec,
        },
        null,
        2,
      )}\n`,
    );
  }

  if (verdict !== "pass") {
    log(`\nSTOPPED — ${status}. Branch ${branch} ${pr ? "has a PR" : "is not a PR"}.`);
    return 1;
  }
  log(`\nDONE — ${slug} passed the gate${pr ? `: ${pr}` : ""}. A human merges.`);
  return 0;
}

// Guard: this module is importable — sync.ts imports markDone from here, and an unguarded
// `process.exit(await main())` made importing it run the whole CLI (which then exited on
// 'no gate for this repo' before the caller did anything).
if (import.meta.main) process.exit(await main());
