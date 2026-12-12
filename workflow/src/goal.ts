#!/usr/bin/env bun
/**
 * goal.ts — the standing goal, for work that outlives one slice.
 *
 * Hermes's goal loop keeps a *chat* pointed at one intent: it re-sends the goal and nudges the agent to continue.
 * A harbor slice is one turn, so the equivalent has to be carried differently: the goal lives in the repo
 * (`GOAL.md`, committed and diffable), each `run` puts a bounded copy in the prompt with the same standing orders,
 * and `goal done` records the measurement that closed it.
 *
 * Why a file and not a chat message: the interesting goals are long — measured context, steps, standing orders,
 * a DONE WHEN. Chat composers truncate or reject attachments; a file has no length limit, survives compaction,
 * and travels to whoever picks the repo up next.
 *
 *   harbor goal set <file>|-  [--text "..."] [--slice <task.md>] [--repo DIR] [--force]
 *   harbor goal show [--json]
 *   harbor goal status [--json]
 *   harbor goal done "<measurement that closed it>" [--repo DIR]
 *   harbor goal clear [--repo DIR]
 */

import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { appendMemory, MEMORY_FILE } from "./memory.ts";

export const GOAL_FILE = "GOAL.md";
export const GOAL_STATE = ".harbor/goal.state.json";

export type GoalStatus = "active" | "achieved" | "abandoned";

export interface GoalState {
  status: GoalStatus;
  /** sha256 prefix of the goal text when the state was written — a hand-edit is visible. */
  digest: string;
  created: string;
  updated: string;
  /** How many `run`s have carried this goal. */
  runs: number;
  doneWhen?: string;
  title?: string;
  evidence?: string;
  /** Kanban task id when the goal was launched into Hermes's own goal loop. */
  hermesTask?: string;
  hermesBoard?: string;
}

export interface ParsedGoal {
  title: string;
  doneWhen?: string;
  /** Uppercase section headings found in the goal, in order (CONTEXT, STEPS AND SUCCESS CRITERIA, ...). */
  sections: string[];
}

/* ------------------------------------------------------------------ parse */

/** `GOAL: x` on the first meaningful line, else the first heading, else the first line. */
function titleOf(text: string): string {
  const first = text
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  const m = first?.match(/^(?:GOAL|Goal)\s*:\s*(.+)$/);
  if (m) return m[1]!.trim();
  const heading = text.match(/^#\s+(.+)$/m);
  if (heading) return heading[1]!.trim();
  return (first ?? "untitled goal").slice(0, 160);
}

/**
 * The `DONE WHEN:` clause, which may wrap onto following lines until the next ALL-CAPS section or the end.
 * A goal without one is allowed but cannot be closed honestly, so `status` says so out loud.
 */
function doneWhenOf(text: string): string | undefined {
  const m = /^DONE WHEN\s*:\s*(.+)$/m.exec(text);
  if (!m) return undefined;
  // The remainder starts after the first line, so drop the newline before splitting — an empty first element used to
  // end the clause at the first line and silently truncate every wrapped DONE WHEN.
  const lines = text.slice((m.index ?? 0) + m[0].length).replace(/^\n+/, "").split("\n");
  const rest: string[] = [m[1]!.trim()];
  for (const line of lines) {
    if (/^[A-Z][A-Z0-9 ()/_-]{2,}\s*:?\s*$/.test(line.trim())) break; // next ALL-CAPS section
    if (!line.trim()) break;
    rest.push(line.trim());
  }
  const joined = rest.join(" ").replace(/\s+/g, " ").trim();
  // A DONE WHEN is a sentence. An unbroken wall of text after the keyword is context, not the clause — and carrying
  // 20 kB of it into every prompt is how a bounded block stops being bounded.
  return joined.length > 400 ? `${joined.slice(0, 399).trimEnd()}…` : joined;
}

function sectionsOf(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^([A-Z][A-Z0-9 ()/_-]{2,}?)(?:\s*\([^)]*\))?\s*:\s*$/.exec(line.trim());
    if (m) out.push(m[1]!.trim());
  }
  return out;
}

export function parseGoal(text: string): ParsedGoal {
  return { title: titleOf(text), doneWhen: doneWhenOf(text), sections: sectionsOf(text) };
}

/**
 * The goal's checks: shell commands that decide "done" deterministically.
 *
 * The engine refuses to guess with a model when a command can answer. Two accepted shapes:
 *
 *   CHECK: bun test                       (one-liners, repeatable)
 *   ## Checks                             (a block)
 *   - `bun test`
 *   - scripts/measure.sh --min 2.0
 */
export function checksOf(text: string): string[] {
  const out: string[] = [];
  const clean = (line: string) =>
    line
      .replace(/^[-*]\s+/, "")
      .replace(/^`|`$/g, "")
      .replace(/^\$\s+/, "")
      .trim();

  for (const m of text.matchAll(/^CHECK(?:S)?\s*:\s*(.+)$/gim)) {
    const cmd = clean(m[1]!);
    if (cmd) out.push(cmd);
  }

  const heading = /^(?:##\s+Checks\b[^\n]*|CHECKS(?: AND EVIDENCE)?\s*(?:\([^)]*\))?\s*:)\s*$/im.exec(text);
  if (heading) {
    const body = text.slice((heading.index ?? 0) + heading[0].length);
    const next =
      body.search(/\n#{1,6}\s/) >= 0
        ? body.search(/\n#{1,6}\s/)
        : body.search(/\n[A-Z][A-Z0-9 ()/_-]{2,}?\s*:?\s*\n/);
    const block = next >= 0 ? body.slice(0, next) : body;
    for (const line of block.split("\n")) {
      const t = line.trim();
      if (!t || !/^[-*]\s+|^\$ /.test(t)) continue;
      const cmd = clean(t);
      if (cmd) out.push(cmd);
    }
  }
  return [...new Set(out)];
}

/** The check a slice claims to advance: `**Advances:** docs/reports/02-expert.md` (issue #26). */
export function advancesOf(text: string): string | undefined {
  return /^\*\*Advances:\*\*\s*(.+)$/im.exec(text)?.[1]?.trim();
}

/** `WAIT UNTIL: 2026-12-06T02:00:00Z` — the engine parks instead of burning a run on a closed GPU window. */
export function waitUntilOf(text: string): number | null {
  const m = /^WAIT UNTIL\s*:\s*(.+)$/im.exec(text);
  if (!m) return null;
  const ts = Date.parse(m[1]!.trim());
  return Number.isFinite(ts) ? ts : null;
}

/* ------------------------------------------------------------------ state */

export function goalPath(repo: string): string {
  return join(repo, GOAL_FILE);
}

export async function readGoal(repo: string): Promise<string | null> {
  const p = goalPath(repo);
  return existsSync(p) ? await readFile(p, "utf8") : null;
}

export async function readState(repo: string): Promise<GoalState | null> {
  const p = join(repo, GOAL_STATE);
  return existsSync(p) ? ((await Bun.file(p).json()) as GoalState) : null;
}

async function writeState(repo: string, state: GoalState): Promise<void> {
  const p = join(repo, GOAL_STATE);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, `${JSON.stringify(state, null, 2)}\n`);
}

function digestOf(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
}

/* -------------------------------------------------------------------- API */

export interface SetResult {
  path: string;
  state: GoalState;
  replacedActive: boolean;
}

export async function setGoal(
  repo: string,
  text: string,
  opts: { force?: boolean; now?: Date } = {},
): Promise<SetResult> {
  const body = text.trim();
  if (!body) throw new Error("goal is empty — refusing to set a goal that says nothing");
  const stored = `${body}\n`;
  const digest = digestOf(stored);
  const existing = await readState(repo);
  const wasActive = existing?.status === "active" && existing.digest !== digest;
  if (wasActive && !opts.force) {
    throw new Error(
      `an active goal already exists (${existing!.title ?? "untitled"}, ${existing!.runs} run(s)) — ` +
        `finish it with \`harbor goal done \"<evidence>\"\`, or pass --force to replace it`,
    );
  }
  const now = (opts.now ?? new Date()).toISOString();
  const parsed = parseGoal(body);
  const state: GoalState = {
    status: "active",
    digest,
    created: existing?.digest === digest ? existing.created : now,
    updated: now,
    runs: existing?.digest === digest ? existing.runs : 0,
    ...(parsed.doneWhen ? { doneWhen: parsed.doneWhen } : {}),
    title: parsed.title,
  };
  const path = goalPath(repo);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stored);
  await writeState(repo, state);
  return { path, state, replacedActive: wasActive };
}

/** Extract a goal embedded in a slice: a `GOAL:` first line, or a `## Goal` section. */
export function goalFromSlice(sliceText: string): string | null {
  const trimmed = sliceText.trimStart();
  if (/^GOAL\s*:/i.test(trimmed)) {
    // A slice written as a goal: everything before any leading title/status metadata is already the goal.
    return trimmed;
  }
  const m = /^##\s+Goal\s*$([\s\S]*?)(?=^##\s|\z)/m.exec(sliceText);
  if (!m) return null;
  const body = m[1]!.trim();
  return body ? `GOAL: ${body.split("\n")[0]!.trim()}\n\n${body}` : null;
}

export async function recordRun(repo: string): Promise<void> {
  const state = await readState(repo);
  if (!state || state.status !== "active") return;
  state.runs += 1;
  state.updated = new Date().toISOString();
  await writeState(repo, state);
}

/** Close the goal with the measurement that decided it, and append one durable line to MEMORY.md. */
export async function markAchieved(
  repo: string,
  evidence: string,
  opts: { status?: GoalStatus; by?: string } = {},
): Promise<GoalState> {
  const state = await readState(repo);
  if (!state) throw new Error(`no goal in ${repo} — nothing to close`);
  const text = (await readGoal(repo)) ?? "";
  const status = opts.status ?? "achieved";
  state.status = status;
  state.evidence = evidence.trim();
  state.updated = new Date().toISOString();
  await writeState(repo, state);

  const line =
    status === "achieved"
      ? `goal achieved: ${state.title ?? "untitled"} — ${evidence.trim()}`
      : `goal abandoned: ${state.title ?? "untitled"} — ${evidence.trim()}`;
  await appendMemory(repo, status === "achieved" ? "decisions" : "dead-ends", line, { by: opts.by ?? "harbor" });
  // Keep the goal text for the record, but stop calling it current. The state digest follows the rewrite, so a
  // closed goal does not report itself as hand-edited.
  if (text) {
    const closed = `${text.trimEnd()}\n\n---\n\n**${status.toUpperCase()}** ${new Date().toISOString().slice(0, 10)} — ${evidence.trim()}\n`;
    await writeFile(join(repo, GOAL_FILE), closed);
    state.digest = digestOf(closed);
    await writeState(repo, state);
  }
  return state;
}

export async function clearGoal(repo: string): Promise<boolean> {
  const p = goalPath(repo);
  const s = join(repo, GOAL_STATE);
  const had = existsSync(p) || existsSync(s);
  if (existsSync(p)) await rm(p);
  if (existsSync(s)) await rm(s);
  return had;
}

/* ------------------------------------------------------- hermes goal loop */

export const GOAL_BOARD = "harbor-goals";

export interface LaunchOpts {
  /** Profile that runs the goal loop. */
  profile: string;
  board?: string;
  maxTurns?: number;
  /** Run the kanban dispatcher once after creating the card. */
  dispatch?: boolean;
  createdBy?: string;
}

export interface LaunchResult {
  task: string;
  board: string;
  dispatched: boolean;
  output: string;
}

function hermesRun(args: string[], cwd?: string): { code: number; out: string } {
  const p = Bun.spawnSync(["hermes", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: `${p.stdout.toString()}${p.stderr.toString()}`.trim() };
}

/**
 * Launch the goal into Hermes's own goal loop.
 *
 * Harbor is a Hermes workflow, so it should not re-implement the loop Hermes already runs: `kanban create --goal`
 * starts a worker that, after every turn, asks a judge whether the card's title+body is satisfied and — if not —
 * continues in the same session until it is, or the turn budget is spent. Harbor keeps GOAL.md as the repo record and
 * the board card as the runnable instance.
 */
export async function launchHermes(repo: string, opts: LaunchOpts): Promise<LaunchResult> {
  const text = await readGoal(repo);
  if (!text) throw new Error(`no ${GOAL_FILE} in ${repo} — set one first: harbor goal set <file|->`);
  const state = await readState(repo);
  if (state?.hermesTask) {
    throw new Error(
      `this goal is already launched as kanban task ${state.hermesTask} on board '${state.hermesBoard ?? GOAL_BOARD}' — ` +
        `check it with \`hermes kanban --board ${state.hermesBoard ?? GOAL_BOARD} show ${state.hermesTask}\`, or \`harbor goal clear\``,
    );
  }
  const parsed = parseGoal(text);
  const board = opts.board ?? GOAL_BOARD;
  const maxTurns = opts.maxTurns ?? 20;

  // The board is created on demand; an existing one makes this a no-op we ignore.
  hermesRun(["kanban", "boards", "create", board, "--name", "Harbor goals"]);

  const title = parsed.title.slice(0, 200);
  const bodyPath = join(repo, ".harbor", "goal-card.md");
  await mkdir(dirname(bodyPath), { recursive: true });
  await writeFile(bodyPath, text.trimEnd() + "\n");

  const res = hermesRun([
    "kanban",
    "--board",
    board,
    "create",
    title,
    "--body-file",
    bodyPath,
    "--assignee",
    opts.profile,
    "--goal",
    "--goal-max-turns",
    String(maxTurns),
    "--workspace",
    `dir:${repo}`,
    "--created-by",
    opts.createdBy ?? "harbor",
    "--idempotency-key",
    `harbor-goal-${digestOf(text.trim())}`,
  ]);
  const task = /Created\s+(t_[A-Za-z0-9]+)/.exec(res.out)?.[1];
  if (res.code !== 0 || !task) {
    throw new Error(`kanban create failed: ${res.out.split("\n").slice(-3).join(" ")}`);
  }

  const st = state ?? {
    status: "active" as const,
    digest: digestOf(`${text.trim()}\n`),
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    runs: 0,
  };
  st.hermesTask = task;
  st.hermesBoard = board;
  st.updated = new Date().toISOString();
  await writeState(repo, st);

  let dispatched = false;
  if (opts.dispatch) {
    const d = hermesRun(["kanban", "--board", board, "dispatch", "--max", "1"]);
    dispatched = d.code === 0;
  }
  return { task, board, dispatched, output: res.out };
}

/* ---------------------------------------------------------------- prompt */

/**
 * The prompt block. Bounded, because it is read on every run; the full text stays in the repo for the agent to open.
 * The standing orders are the point — they are what a goal adds over a slice.
 */
export function goalBlock(text: string, maxChars = 2500): string {
  const body = text.trim();
  const parsed = parseGoal(body);
  const excerpt = body.length > maxChars ? `${body.slice(0, maxChars).trimEnd()}\n… (truncated — read ${GOAL_FILE})` : body;
  const done = parsed.doneWhen ? `\n**DONE WHEN:** ${parsed.doneWhen}\n` : "\nThis goal has no `DONE WHEN:` — say so in your summary; it cannot be closed honestly.\n";
  return `## Standing goal — why this slice exists

This repo has a standing goal (${GOAL_FILE}). Your slice is one step toward it, not the whole job.

${excerpt}
${done}
Rules for a standing goal:

- Do not stop at "the code compiles" — take the step that moves the goal forward. Stopping early is a choice you have to justify with a measurement.
- If a decision is needed, choose the option that advances **DONE WHEN** and record the reasoning as one line in ${MEMORY_FILE}. Do not ask.
- Stop when DONE WHEN is met, or when you can name the measurement that kills the line. Then say which.
- End your summary with one line: \`goal: <what it needs next>\` or \`goal: met — <measurement>\`.
`;
}

/** A runnable status line for `status`/`goal status`, and for a human reading `.harbor/`. */
export function summariseGoal(state: GoalState | null, text: string | null): string {
  if (!text && !state) return "no goal set";
  const parsed = text ? parseGoal(text) : null;
  const lines: string[] = [];
  lines.push(`goal: ${state?.title ?? parsed?.title ?? "untitled"} — ${state?.status ?? "unset"}`);
  if (state?.doneWhen ?? parsed?.doneWhen) lines.push(`done when: ${state?.doneWhen ?? parsed?.doneWhen}`);
  if (state) lines.push(`runs: ${state.runs} · updated ${state.updated}`);
  if (state?.evidence) lines.push(`evidence: ${state.evidence}`);
  if (state?.hermesTask) lines.push(`hermes: kanban ${state.hermesTask} on board '${state.hermesBoard ?? GOAL_BOARD}'`);
  if (text && state && digestOf(text) !== state.digest) lines.push("note: GOAL.md was edited by hand since the state was written");
  return lines.join("\n");
}

/* -------------------------------------------------------------------- CLI */

function argOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const repo = resolve(argOf(argv, "--repo") ?? process.cwd());
  const cmd = argv[0];
  const json = argv.includes("--json");
  const positionals = argv.slice(1).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));

  const fail = (m: string): never => {
    console.error(`goal: ${m}`);
    process.exit(1);
  };

  if (cmd === "set") {
    const force = argv.includes("--force");
    const inline = argOf(argv, "--text");
    const fromSlice = argOf(argv, "--slice");
    // The child runs with cwd=ROOT; resolve a relative input against where the caller typed it, then against the repo
    // (a goal file usually lives in it) — never silently against the harbor checkout.
    const callerCwd = process.env.HARBOR_CWD ?? process.cwd();
    const resolveInput = (p: string): string => {
      if (p.startsWith("/") || p.startsWith("~")) return p.replace(/^~/, process.env.HOME ?? "~");
      const fromCaller = resolve(callerCwd, p);
      return existsSync(fromCaller) ? fromCaller : resolve(repo, p);
    };
    let text: string | null = inline ?? null;
    if (!text && fromSlice) {
      const slicePath = resolveInput(fromSlice);
      if (!existsSync(slicePath)) fail(`slice does not exist: ${slicePath}`);
      text = goalFromSlice(await readFile(slicePath, "utf8"));
      if (!text) fail(`no goal found in ${slicePath} — expected a \`GOAL:\` first line or a \`## Goal\` section`);
    }
    if (!text) {
      const src = positionals[0];
      if (!src || src === "-") {
        // stdin, so a long paste (or a heredoc) is the normal path rather than an argument-length gamble.
        text = await new Response(Bun.stdin.stream()).text();
      } else {
        const p = resolveInput(src);
        if (!existsSync(p)) fail(`no such file: ${p} (use - for stdin)`);
        text = await readFile(p, "utf8");
      }
    }
    const res = await setGoal(repo, text!, { force }).catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
    if (json) {
      console.log(JSON.stringify({ repo, ...res }, null, 2));
      process.exit(0);
    }
    console.log(`goal set → ${res.path}`);
    console.log(`  ${res.state.title}`);
    console.log(`  done when: ${res.state.doneWhen ?? "(none declared — it cannot be closed honestly)"}`);
    if (res.replacedActive) console.log("  replaced the previous active goal (--force)");
    process.exit(0);
  }

  if (cmd === "show") {
    const text = await readGoal(repo);
    if (!text) fail(`no ${GOAL_FILE} in ${repo}`);
    console.log(text!.trimEnd());
    process.exit(0);
  }

  if (cmd === "status") {
    const text = await readGoal(repo);
    const state = await readState(repo);
    const withChecks = argv.includes("--check");
    if (json) {
      console.log(JSON.stringify({ repo, state, goal: text ? parseGoal(text) : null }, null, 2));
      process.exit(0);
    }
    console.log(summariseGoal(state, text));
    // Goal-first status (issue #26): the unmet checks, then the slices that claim to advance them, then the strays.
    const checks = text ? checksOf(text) : [];
    if (withChecks && checks.length) {
      const unmet: string[] = [];
      console.log("\nchecks:");
      for (const c of checks) {
        const p = Bun.spawnSync(["bash", "-c", c], { cwd: repo, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
        const ok = (p.exitCode ?? 1) === 0;
        console.log(`  ${ok ? "✓" : "✗"} ${c}`);
        if (!ok) unmet.push(c);
      }
      const tasksDir = join(repo, "tasks");
      const next: string[] = [];
      const stray: string[] = [];
      try {
        for (const f of readdirSync(tasksDir).filter((x) => x.endsWith(".md")).sort()) {
          const body = await readFile(join(tasksDir, f), "utf8").catch(() => "");
          const adv = advancesOf(body);
          if (!adv) stray.push(f);
          else if (unmet.some((u) => u.toLowerCase().includes(adv.toLowerCase()) || adv.toLowerCase().includes(u.toLowerCase())))
            next.push(`${f} → ${adv}`);
        }
      } catch {
        /* no queue */
      }
      if (unmet.length) console.log(`\nunmet (${unmet.length}) — next slices:\n${next.length ? next.map((n) => `  ${n}`).join("\n") : "  (none — the goal is being starved)"}`);
      if (stray.length) console.log(`\nstray slices (no **Advances:**): ${stray.length} — ${stray.slice(0, 5).join(", ")}`);
      process.exit(unmet.length ? 1 : 0);
    }
    process.exit(text || state ? 0 : 1);
  }

  if (cmd === "done") {
    const evidence = positionals.join(" ").trim() || argOf(argv, "--evidence") || "";
    if (!evidence) fail('usage: harbor goal done "<the measurement that closed it>" [--abandon]');
    const status: GoalStatus = argv.includes("--abandon") ? "abandoned" : "achieved";
    const state = await markAchieved(repo, evidence, { status, by: process.env.USER ?? "human" }).catch((e: unknown) =>
      fail(e instanceof Error ? e.message : String(e)),
    );
    console.log(`goal ${status} — recorded in ${GOAL_FILE} and ${MEMORY_FILE}`);
    console.log(`  ${state!.title}: ${evidence}`);
    process.exit(0);
  }

  if (cmd === "launch") {
    const profile = argOf(argv, "--profile") ?? process.env.HERMES_PROFILE ?? "default";
    const res = await launchHermes(repo, {
      profile,
      board: argOf(argv, "--board"),
      maxTurns: Number(argOf(argv, "--max-turns") ?? "") || undefined,
      dispatch: argv.includes("--dispatch"),
    }).catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
    console.log(`goal launched into Hermes's goal loop`);
    console.log(`  board ${res!.board} · task ${res!.task} · profile ${profile}`);
    console.log(`  watch: hermes kanban --board ${res!.board} show ${res!.task}`);
    console.log(
      res!.dispatched
        ? "  dispatched once — the worker runs the goal loop with a judge and a turn budget"
        : `  next: hermes kanban --board ${res!.board} dispatch   (or run the kanban daemon)`,
    );
    process.exit(0);
  }

  if (cmd === "clear") {
    const had = await clearGoal(repo);
    console.log(had ? `cleared ${GOAL_FILE} and ${GOAL_STATE}` : "no goal to clear");
    process.exit(had ? 0 : 1);
  }

  console.error("usage: harbor goal <set|show|status|done|clear> ...  (see `harbor help`)");
  process.exit(2);
}
