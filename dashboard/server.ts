#!/usr/bin/env bun
/**
 * server.ts — harbor's dashboard API + static host.
 *
 * Read-only on purpose: the dashboard shows what the gate said, what the loop did and what is queued. Anything that
 * changes state stays in the CLI, where it is gated and recorded — a dashboard button that merges is how a verification
 * workflow stops being one.
 *
 *   bun server.ts            # http://localhost:8788  (serves dist/ if built, else a build hint)
 *   PORT=9000 bun server.ts
 *
 *   GET /api/state           everything the UI needs, one round trip
 *   GET /api/evidence/:digest  one verdict record
 *   GET /api/health          liveness
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
  tokens?: number;
  costUsd?: number;
}

interface ReviewRecord {
  verdict: "merge" | "reject" | "unparseable";
  head: string;
  base: string;
  diffBytes: number;
  truncated: boolean;
  ms: number;
  reasons: string[];
  savedTo?: string;
}

interface State {
  meta: {
    version: string;
    head: string;
    branch: string;
    dirty: boolean;
    repo: string;
    now: string;
    dist: boolean;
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
}

function sh(cmd: string[], cwd = REPO): string {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return p.stdout.toString().trim();
}

/**
 * The test suite writes evidence, ledger lines and review records for throwaway repos (mkdtemp). Those are real files
 * but not real work: a dashboard that counts them reports fixtures as activity. Anything under the OS temp dir is a
 * fixture by construction — `run` always writes absolute repo paths.
 */
function isFixture(repoPath: string | undefined): boolean {
  if (!repoPath) return false;
  const p = resolve(repoPath);
  // mkdtemp fixtures live under /tmp or the Hermes scratch/profile caches. A *missing* repo is not a fixture: the
  // wild_west worktree is gone and its 33 ledger entries are still real history.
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

function evidence(): Verdict[] {
  const dir = join(REPO, ".harbor/evidence");
  const out: Verdict[] = [];
  for (const f of listFiles(dir, ".json").slice(0, HISTORY * 4)) {
    const v = readJson<Verdict>(join(dir, f));
    if (!v || !v.verdict) continue;
    // Test runs write evidence for throwaway repos; the dashboard is about *this* repo's gate.
    if (v.repo && resolve(v.repo) !== REPO) continue;
    out.push(v);
    if (out.length >= HISTORY) break;
  }
  return out;
}

function runs(): Run[] {
  const path = join(REPO, "runs.jsonl");
  if (!existsSync(path)) return [];
  // Filter fixtures *before* slicing: the test suite appends its own runs to this ledger, so the last 80 lines can be
  // 80 fixtures while 34 real runs sit further up.
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  const out: Run[] = [];
  for (const line of lines) {
    try {
      const r = JSON.parse(line) as Run;
      if (isFixture(r.repo)) continue;
      out.push(r);
    } catch {
      /* one bad ledger line must not blank the dashboard */
    }
  }
  return out.slice(-RUNS).reverse();
}

function queue(): State["queue"] {
  const dir = join(REPO, "tasks");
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

function goal(): State["goal"] {
  const text = existsSync(join(REPO, "GOAL.md")) ? readFileSync(join(REPO, "GOAL.md"), "utf8") : null;
  if (!text) return null;
  const state = readJson<{
    status?: string;
    runs?: number;
    evidence?: string;
    hermesTask?: string;
    hermesBoard?: string;
  }>(join(REPO, ".harbor/goal.state.json"));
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

function reviews(): State["reviews"] {
  const dir = join(REPO, ".harbor/reviews");
  const files = listFiles(dir, ".json");
  const out: State["reviews"] = { total: files.length, merge: 0, reject: 0, unparseable: 0, latest: [] };
  // Unit tests write review records into the repo (`.harbor/reviews`), so a raw count is mostly fixtures. A record
  // counts only if its head is a branch that exists in *this* checkout — that is the set an operator can act on.
  const branches = new Set(
    sh(["git", "branch", "--format=%(refname:short)"])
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

function memory(): State["memory"] {
  const path = join(REPO, "MEMORY.md");
  const out: State["memory"] = { openQuestions: [], decisions: 0, deadEnds: 0, gotchas: 0 };
  if (!existsSync(path)) return out;
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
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

function state(): State {
  const pkg = readJson<{ version?: string }>(join(REPO, "package.json")) ?? {};
  const history = evidence();
  return {
    meta: {
      version: pkg.version ?? "0.0.0",
      head: sh(["git", "rev-parse", "--short", "HEAD"]) || "no git",
      branch: sh(["git", "rev-parse", "--abbrev-ref", "HEAD"]) || "?",
      dirty: sh(["git", "status", "--porcelain"]).length > 0,
      repo: REPO,
      now: new Date().toISOString(),
      dist: existsSync(DIST),
    },
    gate: history[0] ?? null,
    history,
    runs: runs(),
    queue: queue(),
    goal: goal(),
    reviews: reviews(),
    memory: memory(),
  };
}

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
    if (url.pathname === "/api/state") {
      const body = JSON.stringify(state(), null, 2);
      return new Response(body, {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    if (url.pathname.startsWith("/api/evidence/")) {
      const digest = url.pathname.split("/").pop() ?? "";
      const v = evidence().find((x) => x.digest === digest || x.digest.startsWith(digest));
      return v ? Response.json(v) : new Response("not found", { status: 404 });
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
        `harbor dashboard: not built yet\n\n  cd dashboard && bun install && bun run build\n  bun server.ts\n\nAPI is live: /api/state\n`,
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }
    const index = join(DIST, "index.html");
    return new Response(Bun.file(index), { headers: { "content-type": "text/html; charset=utf-8" } });
  },
});

console.log(`harbor dashboard → http://localhost:${server.port}  (repo ${REPO}${existsSync(DIST) ? "" : ", dist not built"})`);
