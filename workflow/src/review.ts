#!/usr/bin/env bun
/**
 * review.ts — a second opinion on one diff, from an agent that did not write it.
 *
 * Why this exists: a gate proves the code compiles and the tests pass. It cannot tell you whether a maintainer
 * would merge the change. The published number is a 24-point gap between "passes CI" and "a human would take it",
 * and the cheap way to attack that gap is a reviewer with a rubric who never touches the code.
 *
 * Hard rules, because a reviewer that writes is just a second author:
 *   · it reads the diff as TEXT — no checkout, no file writes, nothing to corrupt
 *   · its answer must contain `VERDICT: merge` or `VERDICT: reject`; anything else is `unparseable`, not a pass
 *   · it never merges, never pushes, never edits
 *
 * Usage:
 *   bun workflow/src/review.ts --repo DIR --head BRANCH [--base main] [--slice tasks/07.md]
 *                             [--profile NAME] [--agent '<cmd>'] [--json]
 *
 * Exit: 0 merge · 1 reject or unparseable · 2 usage
 */

import { existsSync, readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { hermesOneshot, parseAgentRoute, type AgentRoute } from "./agent.ts";

const HERE = new URL(".", import.meta.url).pathname;
const ROOT = resolve(HERE, "../..");
export const reviewsDir = (): string => process.env.HARBOR_REVIEWS ?? join(ROOT, ".harbor/reviews");
/** Big diffs get cut: a reviewer that cannot see the whole thing must say so, not pretend. */
const DIFF_LIMIT = 60_000;

export interface Review {
  verdict: "merge" | "reject" | "unparseable";
  reasons: string[];
  head: string;
  base: string;
  diffBytes: number;
  truncated: boolean;
  agent: string;
  ms: number;
  savedTo?: string;
}

async function git(repo: string, args: string[]): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: `${o}${e}`.trim() };
}

/** Binary-ish artifacts and docs are not code: a reviewer reading a markdown-only diff is a wasted model call. */
const CODE_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts",
  ".py", ".rs", ".go", ".java", ".kt", ".kts", ".scala", ".rb", ".php", ".cs", ".fs",
  ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".m", ".mm", ".swift", ".zig", ".nim",
  ".sh", ".bash", ".zsh", ".fish", ".ps1", ".lua", ".pl", ".ex", ".exs", ".erl", ".hs", ".ml",
  ".sql", ".sol", ".move", ".cairo", ".wat", ".wasm",
  ".vue", ".svelte", ".astro", ".glsl", ".wgsl", ".hlsl",
]);

export function isCodeFile(path: string): boolean {
  const p = path.trim().toLowerCase();
  if (!p) return false;
  // A file with no extension is code when it lives in a source-ish place (`bin/`, `scripts/`) or is executable-looking.
  const dot = p.lastIndexOf(".");
  const slash = p.lastIndexOf("/");
  if (dot < 0 || dot < slash) return /(^|\/)(src|lib|app|bin|scripts|workflow\/src)\//.test(p);
  return CODE_EXT.has(p.slice(dot));
}

/**
 * Decide whether this diff gets a reviewer.
 *
 * The rule is "an agent that writes code gets reviewed by an agent that did not", so the default is on and the only
 * things that turn it off are explicit: `review: false` in the recipe, `--no-review`, or a diff that touches no code.
 * `--review` forces it either way (a policy change or a docs-only slice can still want a second opinion).
 */
export function shouldReview(opts: {
  recipeReview?: boolean;
  files: string[];
  force?: boolean;
  disabled?: boolean;
}): { review: boolean; why: string } {
  if (opts.disabled) return { review: false, why: "--no-review" };
  if (opts.force) return { review: true, why: "forced by --review" };
  if (opts.recipeReview === false) return { review: false, why: "recipe sets review: false" };
  if (!opts.files.length) return { review: false, why: "empty diff" };
  const code = opts.files.filter(isCodeFile);
  if (code.length) return { review: true, why: `${code.length} code file(s): ${code.slice(0, 3).join(", ")}` };
  if (opts.recipeReview === true) return { review: true, why: "recipe sets review: true (docs-only diff)" };
  return { review: false, why: `docs/config only: ${opts.files.slice(0, 3).join(", ")}` };
}

const RUBRIC = `You are reviewing a change you did not write, for a project that merges by human judgement.

Answer with exactly one line of the form:
VERDICT: merge
or
VERDICT: reject

Then list the reasons as bullets. Judge only these, in this order:

1. **Scope** — does the diff do what the task describes, and nothing else? Adjacent refactors, drive-by
   formatting and unrelated files are rejections, even when they are improvements.
2. **Would a maintainer merge this?** Not "does it compile". Read it the way a tired reviewer at 18:00 would:
   is there a test, is the behaviour actually demonstrated, is anything left half-done or asserted-but-unchecked?
3. **Correctness at the edges** — empty input, missing field, the error path, the case the task did not mention.
4. **Security** — what does the caller control here, and does the code actually check it? Injection, path traversal,
   deserialisation, authN/authZ, resource bounds, time/ordering, secrets in code or logs. A check that exists only in
   a comment or a type annotation is not a check. Reject when an attacker-controlled input reaches a sink unguarded.
5. **Dishonesty** — a test weakened, a comment claiming more than the code does, a TODO standing in for work,
   output that says "verified" without a command that proves it.

Reject if any of 1–5 fails. Do not reject for style preferences, naming, or "I would have done it differently".
If the diff is too large or truncated to judge, say so and reject — an unreviewable change is not mergeable.`;

export async function runReview(opts: {
  repo: string;
  base: string;
  head: string;
  sliceText?: string;
  agentCmd?: string;
  profile?: string;
  /** Per-run Hermes -m / --provider overlay. Profile stays identity (issue #32). */
  route?: AgentRoute;
  json?: boolean;
  /** Replace the default rubric+diff prompt. Used by the tests-first peer review, which judges tests. */
  customPrompt?: string;
}): Promise<Review> {
  const started = Date.now();

  const diff = await git(opts.repo, ["diff", `${opts.base}...${opts.head}`]);
  if (diff.code !== 0) {
    return {
      verdict: "unparseable",
      reasons: [`could not diff ${opts.base}...${opts.head}: ${diff.out.split("\n")[0]}`],
      head: opts.head,
      base: opts.base,
      diffBytes: 0,
      truncated: false,
      agent: opts.agentCmd ?? "hermes",
      ms: Date.now() - started,
    };
  }

  const truncated = diff.out.length > DIFF_LIMIT;
  const body = truncated ? `${diff.out.slice(0, DIFF_LIMIT)}\n\n[… diff truncated at ${DIFF_LIMIT} chars]` : diff.out;

  const prompt = opts.customPrompt ?? [
    RUBRIC,
    "",
    "## Task the change was meant to do",
    opts.sliceText?.trim() || "(no slice supplied — judge scope against the task description in the diff itself)",
    "",
    `## Diff (${opts.base}...${opts.head}, ${diff.out.length} bytes)`,
    "```diff",
    body,
    "```",
  ].join("\n");

  const key = `${opts.head.replace(/[^\w.-]/g, "-")}-${Date.now()}`;
  const promptPath = join(ROOT, ".harbor", `review-prompt-${key}.md`);
  await mkdir(join(ROOT, ".harbor"), { recursive: true });
  await Bun.write(promptPath, prompt);

  const cmd = opts.agentCmd
    ? ["bash", "-lc", opts.agentCmd]
    : hermesOneshot(prompt, { profile: opts.profile, route: opts.route });

  const proc = Bun.spawn(cmd, {
    cwd: opts.repo,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HARBOR_REVIEW_PROMPT: promptPath, HARBOR_REVIEW_HEAD: opts.head },
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  await proc.exited;

  const answer = `${stdout}\n${stderr}`;
  const m = /VERDICT:\s*(merge|reject)/i.exec(answer);
  const verdict: Review["verdict"] = m ? (m[1]!.toLowerCase() as "merge" | "reject") : "unparseable";

  const noise = /\.profile:|\.deno\/env|No such file or directory/;
  const reasons = answer
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[-*]\s+\S/.test(l))
    .map((l) => l.replace(/^[-*]\s+/, ""))
    .filter((l) => !noise.test(l))
    .slice(0, 12);

  const fallback =
    answer
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !noise.test(l))
      .slice(-3)
      .join(" ") || "(no answer)";

  await mkdir(reviewsDir(), { recursive: true });
  const saved = join(reviewsDir(), `${new Date().toISOString().replace(/[:.]/g, "-")}-${key}.json`);
  const record: Review = {
    verdict,
    reasons: reasons.length ? reasons : [fallback],
    head: opts.head,
    base: opts.base,
    diffBytes: diff.out.length,
    truncated,
    agent: opts.agentCmd ?? `hermes${opts.profile ? ` -p ${opts.profile}` : ""}`,
    ms: Date.now() - started,
    savedTo: saved,
  };
  await Bun.write(saved, JSON.stringify(record, null, 2));
  return record;
}

/** Latest review verdict per branch head, newest file wins. */
export async function latestReviews(dir: string): Promise<Map<string, Review>> {
  const out = new Map<string, Review>();
  if (!existsSync(dir)) return out;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort(); // ISO-prefixed names sort chronologically
  for (const f of files) {
    try {
      const r = (await Bun.file(join(dir, f)).json()) as Review;
      if (r.head) out.set(r.head, r);
    } catch {
      /* an unreadable record must not hide the readable ones */
    }
  }
  return out;
}

/** Branches ahead of trunk that the loop produced. */
export async function pendingBranches(repo: string, trunk = "HEAD", pattern = "night/*"): Promise<string[]> {
  const p = Bun.spawn(["git", "-C", repo, "branch", "--no-merged", trunk, "--list", pattern, "--format=%(refname:short)"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * Review whatever the previous cycles produced but nobody reviewed, newest policy included.
 *
 * This is the piece that makes `watch --policy reviewed` self-sustaining: without it the loop parks its own output
 * and waits for an operator to type `harbor review`, which is the stall it was supposed to remove.
 */
export async function reviewPending(opts: {
  repo: string;
  trunk?: string;
  profile?: string;
  agentCmd?: string;
  route?: AgentRoute;
  max?: number;
  sliceDir?: string;
}): Promise<{ branch: string; review?: Review; skipped?: string }[]> {
  const branches = await pendingBranches(opts.repo, opts.trunk ?? "HEAD");
  const already = await latestReviews(reviewsDir());
  const todo = branches.filter((b) => !already.has(b)).slice(0, opts.max ?? 3);

  const results: { branch: string; review?: Review; skipped?: string }[] = [];
  for (const branch of todo) {
    const slug = branch.replace(/^night\//, "");
    const sliceFile = join(opts.sliceDir ?? opts.repo, "tasks", `${slug}.md`);
    const sliceText = existsSync(sliceFile) ? await Bun.file(sliceFile).text() : undefined;
    results.push({
      branch,
      review: await runReview({
        repo: opts.repo,
        base: opts.trunk ?? "HEAD",
        head: branch,
        sliceText,
        profile: opts.profile,
        agentCmd: opts.agentCmd,
        route: opts.route,
      }),
    });
  }
  return results;
}

/* ------------------------------------------------------------------- CLI */

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const arg = (n: string, d?: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : d;
  };
  const repo = arg("--repo");
  const head = arg("--head");
  if (!repo || !head) {
    console.error("usage: review.ts --repo DIR --head BRANCH [--base main] [--slice FILE] [--profile NAME] [--agent-model M] [--agent-provider P] [--agent CMD] [--json]");
    process.exit(2);
  }
  const sliceFile = arg("--slice");
  const r = await runReview({
    repo: resolve(repo),
    base: arg("--base", "main")!,
    head,
    sliceText: sliceFile ? await Bun.file(sliceFile).text() : undefined,
    agentCmd: arg("--agent"),
    profile: arg("--profile"),
    route: parseAgentRoute(argv),
    json: argv.includes("--json"),
  });

  if (argv.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.log(`review  ${r.head} vs ${r.base}  · ${r.diffBytes} bytes${r.truncated ? " (TRUNCATED)" : ""} · ${r.ms}ms`);
    console.log(`\n${r.verdict.toUpperCase()}`);
    for (const x of r.reasons) console.log(`  · ${x}`);
    console.log(`\nevidence: ${r.savedTo}`);
  }
  process.exit(r.verdict === "merge" ? 0 : 1);
}
