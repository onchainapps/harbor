#!/usr/bin/env bun
/**
 * server.ts — harbor's dashboard API + static host. One page, many projects.
 *
 * Read-only on purpose: the dashboard shows what the gate said, what the loop did and what is queued. Anything that
 * changes state stays in the CLI, where it is gated and recorded — a dashboard button that merges is how a verification
 * workflow stops being one.
 *
 *   bun server.ts                 # http://localhost:8788
 *   PORT=9000 bun server.ts
 *
 *   GET /api/projects             which repos harbor knows about, and why it knows them
 *   GET /api/state?p=<repo path>  everything the UI needs for one project, one round trip
 *   GET /api/evidence/:digest     one verdict record
 *   GET /api/health               liveness
 *
 * Where the data comes from — no database, no agent in the loop:
 *   projects      workflow/recipes/*.json → `repo`, plus distinct `repo` values in runs.jsonl, plus harbor itself
 *   gate          .harbor/evidence/*.json filtered by `verdict.repo`
 *   runs          runs.jsonl filtered by `repo`
 *   queue/goal    <project>/tasks/*.md, <project>/GOAL.md + <project>/.harbor/goal.state.json
 *   memory        <project>/MEMORY.md
 *   reviews       .harbor/reviews/*.json, attributed by "does this head branch exist in that project"
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const HERE = import.meta.dir;
const REPO = resolve(HERE, "..");
const DIST = join(HERE, "dist");
const PORT = Number(process.env.PORT ?? 8788);
const HISTORY = 12;
const RUNS = 80;

export interface Step {
  id: string;
  cmd: string;
  status: string;
  exit: number | null;
  ms: number;
  tail?: string[];
}

export interface Verdict {
  verdict: "pass" | "fail";
  status: string;
  recipe: string;
  repo: string;
  startedAt: string;
  ms: number;
  digest: string;
  steps: Step[];
  failedOn?: string;
  openQuestions?: string[];
  /** Captured numbers from `capture` steps, namespaced by step (`bench.toks`). */
  metrics?: Record<string, number>;
}

interface Run {
  slice: string;
  recipe: string;
  repo: string;
  verdict: string;
  status: string;
  digest: string;
  ms: number;
  review?: string;
  ts: string;
}

interface ReviewRecord {
  verdict: "merge" | "reject" | "unparseable";
  head: string;
  base: string;
  diffBytes: number;
  truncated: boolean;
  ms: number;
  reasons: string[];
}

export interface Project {
  id: string;
  name: string;
  path: string;
  exists: boolean;
  recipes: string[];
  /** Where harbor learned this project exists. */
  seenIn: ("recipe" | "ledger" | "self" | "evidence")[];
}

interface State {
  project: Project;
  meta: {
    harborVersion: string;
    head: string;
    branch: string;
    dirty: boolean;
    now: string;
    hasGit: boolean;
  };
  gate: Verdict | null;
  history: Verdict[];
  runs: Run[];
  queue: { file: string; title: string; status: string; size: string }[];
  goal: null | {
    title: string;
    doneWhen?: string;
    checks: string[];
    status: string;
    runs: number;
    evidence?: string;
    hermesTask?: string;
    hermesBoard?: string;
  };
  reviews: { total: number; merge: number; reject: number; unparseable: number; latest: ReviewRecord[] };
  memory: { openQuestions: string[]; decisions: number; deadEnds: number; gotchas: number };
  /** Dirty worktrees, wip/* rescue branches and exported patches for this project. */
  salvage: {
    dirty: { path: string; files: number }[];
    wip: { branch: string; when: string }[];
    patches: { file: string; bytes: number }[];
  };
  /** Captured numbers across the evidence history: one series per metric key. */
  metrics: { key: string; points: { digest: string; at: string; value: number }[] }[];
  /** What harbor ships, what a project vendors, and how far the install reached. */
  skills: {
    local: { category: string; name: string; description: string }[];
    libraries: { name: string; url: string; ref: string; commit?: string; skills: { name: string; digest?: string }[] }[];
    installed: { profiles: number; harbor: number; codeAudit: number };
  };
}

/* ---------------------------------------------------------------- helpers */

function sh(cmd: string[], cwd = REPO): string {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return p.stdout.toString().trim();
}

/**
 * The test suite writes evidence, ledger lines and review records for mkdtemp repos. Those are real files but not
 * real work: a dashboard that counts them reports fixtures as activity. A *missing* repo is not a fixture — the
 * wild_west worktree is gone and its ledger entries are still real history.
 */
function isFixture(repoPath: string | undefined): boolean {
  if (!repoPath) return false;
  const p = resolve(repoPath);
  return p.startsWith(resolve("/tmp")) || p.includes("/.hermes/");
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function listFiles(dir: string, ext: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(ext))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

function sameRepo(a: string | undefined, b: string): boolean {
  if (!a) return false;
  return resolve(a) === resolve(b);
}

/* --------------------------------------------------------------- projects */

let cache: { at: number; list: Project[] } | null = null;

function readRecipes(): { name: string; repo?: string }[] {
  const dir = join(REPO, "workflow/recipes");
  const out: { name: string; repo?: string }[] = [];
  for (const f of listFiles(dir, ".json")) {
    const r = readJson<{ name?: string; repo?: string }>(join(dir, f));
    if (r) out.push({ name: r.name ?? f.replace(/\.json$/, ""), repo: r.repo });
  }
  return out;
}

export function discoverProjects(): Project[] {
  if (cache && Date.now() - cache.at < 5000) return cache.list;
  const byPath = new Map<string, Project>();
  const add = (path: string, name: string, seen: Project["seenIn"][number], recipe?: string) => {
    const id = resolve(path);
    const p = byPath.get(id) ?? { id, name, path: id, exists: existsSync(id), recipes: [], seenIn: [] };
    if (!p.seenIn.includes(seen)) p.seenIn.push(seen);
    if (recipe && !p.recipes.includes(recipe)) p.recipes.push(recipe);
    byPath.set(id, p);
  };

  // 1. A recipe that targets a repo is a project. This is the only place harbor records "this repo is gatEed".
  for (const r of readRecipes()) {
    if (r.repo && !isFixture(r.repo)) add(r.repo, basename(resolve(r.repo)), "recipe", r.name);
  }
  // 2. A repo with ledger entries is a project even if its recipe was removed.
  const ledger = join(REPO, "runs.jsonl");
  if (existsSync(ledger)) {
    for (const line of readFileSync(ledger, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as Run;
        if (!r.repo || isFixture(r.repo)) continue;
        add(r.repo, basename(resolve(r.repo)), "ledger");
      } catch {
        /* one bad line must not hide the projects */
      }
    }
  }
  // 3. A repo with evidence has been gated — that is a project even with no recipe and no ledger line.
  const evDir = join(REPO, ".harbor/evidence");
  for (const f of listFiles(evDir, ".json").slice(0, 500)) {
    const v = readJson<Verdict>(join(evDir, f));
    if (v?.repo && !isFixture(v.repo)) add(v.repo, basename(resolve(v.repo)), "evidence");
  }

  // 4. Harbor is always a project.
  add(REPO, "harbor", "self", "harbor");
  const self = byPath.get(REPO);
  if (self) self.name = "harbor";

  const list = [...byPath.values()].sort((a, b) => {
    if (a.id === REPO) return -1;
    if (b.id === REPO) return 1;
    return a.name.localeCompare(b.name);
  });
  cache = { at: Date.now(), list };
  return list;
}

function projectByPath(id: string | null): Project | null {
  const list = discoverProjects();
  if (!id) return list[0] ?? null;
  return list.find((p) => p.id === resolve(id)) ?? null;
}

/* ---------------------------------------------------------------- readers */

function evidenceFor(project: string): Verdict[] {
  const dir = join(REPO, ".harbor/evidence");
  const out: Verdict[] = [];
  for (const f of listFiles(dir, ".json").slice(0, HISTORY * 80)) {
    const v = readJson<Verdict>(join(dir, f));
    if (!v || !v.verdict) continue;
    if (!sameRepo(v.repo, project)) continue;
    out.push(v);
    if (out.length >= HISTORY) break;
  }
  return out;
}

function runsFor(project: string): Run[] {
  const path = join(REPO, "runs.jsonl");
  if (!existsSync(path)) return [];
  const out: Run[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Run;
      if (isFixture(r.repo) || !sameRepo(r.repo, project)) continue;
      out.push(r);
    } catch {
      /* skip */
    }
  }
  return out.slice(-RUNS).reverse();
}

function queueFor(project: string): State["queue"] {
  const dir = join(project, "tasks");
  const out: State["queue"] = [];
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  } catch {
    return out;
  }
  for (const f of files) {
    const text = readFileSync(join(dir, f), "utf8");
    out.push({
      file: f,
      title: /^#\s*(.+)$/m.exec(text)?.[1]?.trim() ?? f,
      status: /^\*\*Status:\*\*\s*(\S+)/m.exec(text)?.[1] ?? "?",
      size: /^\*\*Size:\*\*\s*(\S+)/m.exec(text)?.[1] ?? "?",
    });
  }
  return out;
}

function goalFor(project: string): State["goal"] {
  const text = existsSync(join(project, "GOAL.md")) ? readFileSync(join(project, "GOAL.md"), "utf8") : null;
  if (!text) return null;
  const state = readJson<{
    status?: string;
    runs?: number;
    evidence?: string;
    hermesTask?: string;
    hermesBoard?: string;
  }>(join(project, ".harbor/goal.state.json"));
  const checks: string[] = [];
  for (const m of text.matchAll(/^CHECK\s*:\s*(.+)$/gim)) checks.push(m[1]!.trim());
  const block = /^##\s+Checks\b[^\n]*\n([\s\S]*?)(?=\n##\s|\n[A-Z][A-Z ]{2,}\s*:|\s*$)/im.exec(text);
  if (block) {
    for (const line of block[1]!.split("\n")) {
      const t = line.trim();
      if (/^[-*]\s+/.test(t)) checks.push(t.replace(/^[-*]\s+/, "").replace(/^`|`$/g, "").trim());
    }
  }
  const dwRaw = /^DONE WHEN\s*:\s*([\s\S]*)$/im.exec(text)?.[1] ?? "";
  const doneWhen = dwRaw.split("\n").slice(0, 3).join(" ").replace(/\s+/g, " ").trim().slice(0, 400) || undefined;
  return {
    title: /^GOAL\s*:\s*(.+)$/im.exec(text)?.[1]?.trim() ?? "untitled goal",
    doneWhen,
    checks: [...new Set(checks)],
    status: state?.status ?? "unset",
    runs: state?.runs ?? 0,
    evidence: state?.evidence,
    hermesTask: state?.hermesTask,
    hermesBoard: state?.hermesBoard,
  };
}

function reviewsFor(project: string): State["reviews"] {
  const dir = join(REPO, ".harbor/reviews");
  const files = listFiles(dir, ".json");
  const out: State["reviews"] = { total: files.length, merge: 0, reject: 0, unparseable: 0, latest: [] };
  // A missing repo cannot answer "which branches exist" — and `git -C <gone>` throws, which used to 500 the page.
  if (!existsSync(project)) return out;
  // A review record carries no repo, only a head branch — attribute it to the project that still has that branch.
  // Unit tests write records into this repo, so a raw count is mostly fixtures.
  const branches = new Set(
    sh(["git", "branch", "--format=%(refname:short)"], project)
      .split("\n")
      .map((b) => b.trim())
      .filter(Boolean),
  );
  for (const f of files) {
    const r = readJson<ReviewRecord>(join(dir, f));
    if (!r?.verdict || !branches.has(r.head)) continue;
    out[r.verdict]++;
    if (out.latest.length < 6) out.latest.push(r);
  }
  return out;
}

function memoryFor(project: string): State["memory"] {
  const path = join(project, "MEMORY.md");
  const out: State["memory"] = { openQuestions: [], decisions: 0, deadEnds: 0, gotchas: 0 };
  if (!existsSync(path)) return out;
  const lines = readFileSync(path, "utf8").split("\n");
  const section = (name: string): string => {
    const start = lines.findIndex((l) => l.trim() === `## ${name}`);
    if (start < 0) return "";
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      if (/^##\s/.test(lines[i]!)) {
        end = i;
        break;
      }
    }
    return lines.slice(start + 1, end).join("\n");
  };
  const count = (s: string) => s.split("\n").filter((l) => l.trim().startsWith("- ")).length;
  out.decisions = count(section("Decisions"));
  out.deadEnds = count(section("Dead ends"));
  out.gotchas = count(section("Gotchas"));
  out.openQuestions = section("Open questions")
    .split("\n")
    .filter((l) => l.trim().startsWith("- "))
    .map((l) => l.trim().slice(2).replace(/\s+/g, " "))
    .slice(-3);
  return out;
}

function stateFor(project: Project): State {
  const pkg = readJson<{ version?: string }>(join(REPO, "package.json")) ?? {};
  const hasGit = project.exists && existsSync(join(project.path, ".git"));
  const history = evidenceFor(project.path);
  return {
    project,
    meta: {
      harborVersion: pkg.version ?? "0.0.0",
      head: hasGit ? sh(["git", "rev-parse", "--short", "HEAD"], project.path) || "no git" : "no git",
      branch: hasGit ? sh(["git", "rev-parse", "--abbrev-ref", "HEAD"], project.path) || "?" : "—",
      dirty: hasGit ? sh(["git", "status", "--porcelain"], project.path).length > 0 : false,
      now: new Date().toISOString(),
      hasGit,
    },
    gate: history[0] ?? null,
    history,
    runs: runsFor(project.path),
    queue: queueFor(project.path),
    goal: goalFor(project.path),
    reviews: reviewsFor(project.path),
    memory: memoryFor(project.path),
    salvage: salvageFor(project.path),
    metrics: metricsFor(history),
    skills: skillsFor(project.path),
  };
}

/** The skill section: what harbor ships (repo `skills/`), what this project vendors, and where it is installed. */
function skillsFor(project: string): State["skills"] {
  const out: State["skills"] = { local: [], libraries: [], installed: { profiles: 0, harbor: 0, codeAudit: 0 } };

  // Shipped skills: skills/<category>/<name>/SKILL.md — the same layout `harbor skill install --all` copies.
  const root = join(REPO, "skills");
  if (existsSync(root)) {
    for (const category of readdirSync(root)) {
      const catDir = join(root, category);
      if (!existsSync(catDir)) continue;
      for (const name of readdirSync(catDir)) {
        const file = join(catDir, name, "SKILL.md");
        if (!existsSync(file)) continue;
        const text = readFileSync(file, "utf8");
        const desc = /^description:\s*'?([^\n]+?)'?\s*$/m.exec(text)?.[1] ?? "";
        out.local.push({ category, name, description: desc.replace(/'$/, "").slice(0, 240) });
      }
    }
  }

  // Vendored libraries: what the project declared, and what the lockfile pinned.
  const reg = readJson<{ libraries?: { name: string; url: string; ref?: string }[] }>(join(project, ".harbor/skills.json"));
  const lock = readJson<{ libraries?: { name: string; commit: string; skills: { name: string; digest: string }[] }[] }>(
    join(project, ".harbor/skills.lock.json"),
  );
  for (const lib of reg?.libraries ?? []) {
    const pinned = lock?.libraries?.find((l) => l.name === lib.name);
    out.libraries.push({
      name: lib.name,
      url: lib.url,
      ref: lib.ref ?? "main",
      ...(pinned ? { commit: pinned.commit, skills: pinned.skills.map((s) => ({ name: s.name, digest: s.digest })) } : { skills: [] }),
    });
  }

  // Installed: how many Hermes profiles carry each shipped skill. A skill nobody installed is documentation.
  const profilesDir = join(process.env.HOME ?? "", ".hermes/profiles");
  try {
    const profiles = readdirSync(profilesDir).filter((p) => existsSync(join(profilesDir, p, "skills")));
    out.installed.profiles = profiles.length;
    for (const p of profiles) {
      if (existsSync(join(profilesDir, p, "skills/devops/harbor"))) out.installed.harbor++;
      if (existsSync(join(profilesDir, p, "skills/security/code-audit"))) out.installed.codeAudit++;
    }
  } catch {
    /* no profiles dir: the gate works anyway */
  }
  return out;
}

/** What is at risk in this project right now: dirty worktrees, wip rescue branches, exported patches. */
function salvageFor(project: string): State["salvage"] {
  const out: State["salvage"] = { dirty: [], wip: [], patches: [] };
  if (!existsSync(project)) return out;

  // `git worktree list --porcelain` gives blocks separated by blank lines: `worktree <path>` + metadata.
  const list = sh(["git", "worktree", "list", "--porcelain"], project);
  for (const block of list.split("\n\n")) {
    const path = /^worktree (.+)$/m.exec(block)?.[1]?.trim();
    if (!path || !existsSync(path)) continue;
    const files = sh(["git", "status", "--porcelain"], path).split("\n").filter(Boolean).length;
    if (files) out.dirty.push({ path, files });
  }

  const wipLines = sh(
    ["git", "branch", "--list", "wip/*", "--format=%(refname:short)|%(committerdate:iso8601)"],
    project,
  );
  for (const line of wipLines.split("\n").filter(Boolean)) {
    // `iso8601` contains spaces, so split on the first pipe, not the last space.
    const [branch, when] = line.split("|");
    if (branch) out.wip.push({ branch, when: (when ?? "").trim() });
  }

  const dir = join(REPO, ".harbor/salvage");
  for (const f of listFiles(dir, ".patch")) {
    const p = join(dir, f);
    try {
      out.patches.push({ file: f, bytes: Bun.file(p).size });
    } catch {
      /* a patch that vanished mid-read is not worth a page error */
    }
  }
  return out;
}

/** Metric keys across the evidence history, oldest first — a speed bar is a series, not a claim. */
function metricsFor(history: Verdict[]): State["metrics"] {
  const keys = new Set<string>();
  for (const v of history) for (const k of Object.keys(v.metrics ?? {})) keys.add(k);
  const out: State["metrics"] = [];
  for (const key of [...keys].sort()) {
    const points = history
      .slice()
      .reverse()
      .filter((v) => typeof v.metrics?.[key] === "number")
      .map((v) => ({ digest: v.digest, at: v.startedAt, value: v.metrics![key]! }));
    if (points.length) out.push({ key, points });
  }
  return out;
}

/* ------------------------------------------------------------------ http */

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/api/health") return Response.json({ ok: true, repo: REPO });
    if (url.pathname === "/api/projects") {
      return new Response(JSON.stringify({ harbor: REPO, projects: discoverProjects() }), {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/api/state") {
      const p = projectByPath(url.searchParams.get("p"));
      if (!p) return new Response(`unknown project: ${url.searchParams.get("p")}`, { status: 404 });
      try {
        return new Response(JSON.stringify(stateFor(p), null, 2), {
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      } catch (err) {
        // A dashboard that 500s on one bad repo hides every other panel with it.
        return new Response(
          JSON.stringify({ error: err instanceof Error ? err.message : String(err), project: p }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
    }
    if (url.pathname.startsWith("/api/evidence/")) {
      const digest = url.pathname.split("/").pop() ?? "";
      const dir = join(REPO, ".harbor/evidence");
      for (const f of listFiles(dir, ".json")) {
        const v = readJson<Verdict>(join(dir, f));
        if (v && (v.digest === digest || v.digest.startsWith(digest))) return Response.json(v);
      }
      return new Response("not found", { status: 404 });
    }

    // Static: dist/ if built, otherwise explain how to build.
    const rel = url.pathname === "/" ? "/index.html" : url.pathname;
    const file = join(DIST, rel);
    if (existsSync(file) && !file.includes("..")) {
      const ext = file.slice(file.lastIndexOf("."));
      return new Response(Bun.file(file), { headers: { "content-type": MIME[ext] ?? "application/octet-stream" } });
    }
    if (!existsSync(DIST)) {
      return new Response(
        `harbor dashboard: not built yet\n\n  cd dashboard && bun install && bun run build\n  bun server.ts\n\nAPI is live: /api/projects, /api/state\n`,
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }
    return new Response(Bun.file(join(DIST, "index.html")), {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  },
});

console.log(
  `harbor dashboard → http://localhost:${server.port}  (${discoverProjects().length} project(s), repo ${REPO})`,
);
