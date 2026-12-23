/**
 * Step logs — the one view an agent has of a program that is running.
 *
 * `expect` asserts what the program said; `log` records what it wrote. The gate turns both into a verdict with a
 * digest, so "the program logged the boot event" stops being a sentence in a PR body.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOG_TAIL_LINES, checkStepLog, readLog } from "./log.ts";
import type { Step } from "./recipe.ts";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbor-log-"));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const step = (over: Partial<Step> = {}): Step => ({ id: "s", cmd: "true", ...over });

async function repoWith(name: string, files: Record<string, string>): Promise<string> {
  const repo = join(dir, name);
  await mkdir(repo, { recursive: true });
  for (const [rel, body] of Object.entries(files)) await Bun.write(join(repo, rel), body);
  return repo;
}

describe("a step with no log contract", () => {
  test("neither log nor expect → no finding, no file touched", async () => {
    expect(await checkStepLog(join(dir, "nope"), step(), "whatever")).toBeUndefined();
  });
});

describe("log file", () => {
  test("present → record carries bytes, non-empty lines, digest and tail; ok", async () => {
    const body = "event=boot\nverbose noise\n\nevent=ready slot=42\n";
    const repo = await repoWith("present", { "logs/smoke.log": body });
    const got = await checkStepLog(repo, step({ log: "logs/smoke.log" }), "");
    expect(got?.ok).toBe(true);
    expect(got?.reasons).toEqual([]);
    expect(got?.record?.path).toBe("logs/smoke.log");
    expect(got?.record?.bytes).toBe(Buffer.byteLength(body));
    expect(got?.record?.lines).toBe(3);
    expect(got?.record?.tail).toEqual(["event=boot", "verbose noise", "event=ready slot=42"]);
    const want = new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 16);
    expect(got?.record?.digest).toBe(want);
  });

  test("missing → fails, and nothing blows up", async () => {
    const repo = await repoWith("missing", { "README.md": "x" });
    const got = await checkStepLog(repo, step({ log: "logs/smoke.log" }), "event=ready");
    expect(got?.ok).toBe(false);
    expect(got?.reasons).toContain("log missing: logs/smoke.log");
    expect(got?.record).toBeUndefined();
  });

  test("empty → fails: a declared log asserts the run left something", async () => {
    const repo = await repoWith("empty", { "smoke.log": "" });
    const got = await checkStepLog(repo, step({ log: "smoke.log" }), "event=ready");
    expect(got?.ok).toBe(false);
    expect(got?.reasons).toContain("log empty: smoke.log");
    expect(got?.record?.bytes).toBe(0);
  });

  test("tail is bounded and holds the end of the file", async () => {
    const lines = Array.from({ length: LOG_TAIL_LINES + 15 }, (_, i) => `line ${i + 1}`);
    const repo = await repoWith("long", { "big.log": `${lines.join("\n")}\n` });
    const got = await checkStepLog(repo, step({ log: "big.log" }), "");
    expect(got?.record?.tail).toHaveLength(LOG_TAIL_LINES);
    expect(got?.record?.tail[0]).toBe(`line ${15 + 1}`);
    expect(got?.record?.tail.at(-1)).toBe(`line ${lines.length}`);
  });

  test("readLog reports the file's text for searching", async () => {
    const repo = await repoWith("text", { "a.log": "event=boot\n" });
    const got = await readLog(repo, "a.log");
    expect(got.text).toBe("event=boot\n");
    expect(got.reason).toBeUndefined();
  });
});

describe("expect", () => {
  test("matches the step's own stdout/stderr with no log file at all", async () => {
    const got = await checkStepLog(join(dir), step({ expect: ["event=boot", "listening"] }), "event=boot\nlistening on 8080");
    expect(got?.ok).toBe(true);
    expect(got?.record).toBeUndefined();
  });

  test("searches the log file as well as stdout — a program that logs to a file still proves itself", async () => {
    const repo = await repoWith("searches", { "logs/app.log": "event=boot\nlistening port=5173\n" });
    const got = await checkStepLog(repo, step({ log: "logs/app.log", expect: ["listening port=\\d+"] }), "");
    expect(got?.ok).toBe(true);
    expect(got?.missing).toBeUndefined();
  });

  test("a pattern that never appeared fails and is named", async () => {
    const repo = await repoWith("absent", { "logs/app.log": "event=boot\n" });
    const got = await checkStepLog(repo, step({ log: "logs/app.log", expect: ["event=boot", "event=ready"] }), "");
    expect(got?.ok).toBe(false);
    expect(got?.missing).toEqual(["event=ready"]);
    expect(got?.reasons.join(" ")).toContain("expected event not in output or logs/app.log: event=ready");
    expect(got?.record?.path).toBe("logs/app.log");
  });

  test("an invalid regex is a named reason, not a throw", async () => {
    const got = await checkStepLog(join(dir), step({ expect: ["(["] }), "anything");
    expect(got?.ok).toBe(false);
    expect(got?.reasons).toContain("expect is not a valid regex: ([");
  });

  test("a missing log still reports the unmet expectations against stdout", async () => {
    const repo = await repoWith("missing-expect", {});
    const got = await checkStepLog(repo, step({ log: "gone.log", expect: ["event=ready"] }), "event=ready");
    expect(got?.ok).toBe(false);
    expect(got?.reasons).toEqual(["log missing: gone.log"]);
  });
});

/* --------------------------------------------------- through the real gate */
// The wiring is the part a unit test cannot prove: a recipe that declares `log`/`expect` must turn a running
// program's log into the gate's verdict, and the evidence must carry what the program said.

const CLI = new URL("./verify.ts", import.meta.url).pathname;

interface GateRecord {
  verdict: "pass" | "fail";
  status: string;
  failedOn?: string;
  steps: {
    id: string;
    status: string;
    tail: string[];
    log?: { ok: boolean; reasons: string[]; missing?: string[]; record?: { path: string; lines: number; digest: string } };
  }[];
}

async function runGate(repo: string, name: string, stepDef: Record<string, unknown>): Promise<{ code: number; record: GateRecord }> {
  const recipe = join(repo, `${name}.json`);
  await Bun.write(
    recipe,
    JSON.stringify({ name, repo, base: "main", steps: [{ id: "smoke", ...stepDef }] }),
  );
  const p = Bun.spawn(["bun", CLI, "--recipe", recipe, "--json"], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  if (!out.trim()) throw new Error(`gate printed no json (exit ${code}): ${err}`);
  return { code, record: JSON.parse(out) as GateRecord };
}

describe("the gate reads the log", () => {
  const logsCmd = "mkdir -p logs && printf 'event=boot\\n' > logs/smoke.log && printf 'event=ready slot=7\\n' >> logs/smoke.log";

  test("a log the program wrote passes, and its facts land in the evidence", async () => {
    const repo = await repoWith("gate-ok", { "smoke.ts": "" });
    const { code, record } = await runGate(repo, "log-ok", {
      cmd: logsCmd,
      log: "logs/smoke.log",
      expect: ["event=boot", "event=ready slot=\\d+"],
    });
    expect(code).toBe(0);
    expect(record.verdict).toBe("pass");
    const s = record.steps[0]!;
    expect(s.status).toBe("passed");
    expect(s.log?.ok).toBe(true);
    expect(s.log?.record?.path).toBe("logs/smoke.log");
    expect(s.log?.record?.lines).toBe(2);
    expect(s.log?.record?.digest).toMatch(/^[0-9a-f]{16}$/);
  });

  test("an event the program never logged fails the step and names what was missing", async () => {
    const repo = await repoWith("gate-missing-event", {});
    const { code, record } = await runGate(repo, "log-missing-event", {
      cmd: logsCmd,
      log: "logs/smoke.log",
      expect: ["event=boot", "event=shutdown"],
    });
    expect(code).toBe(1);
    expect(record.verdict).toBe("fail");
    expect(record.failedOn).toBe("smoke");
    const s = record.steps[0]!;
    expect(s.status).toBe("failed");
    expect(s.log?.ok).toBe(false);
    expect(s.log?.missing).toEqual(["event=shutdown"]);
    expect(s.tail.join("\n")).toContain("expected event not in output or logs/smoke.log: event=shutdown");
    // the log's own last lines ride along, so a reader sees how the run ended without re-running it
    expect(s.tail.join("\n")).toContain("log| event=ready slot=7");
  });

  test("a declared log that was never written fails the step", async () => {
    const repo = await repoWith("gate-no-log", {});
    const { code, record } = await runGate(repo, "log-never-written", { cmd: "true", log: "logs/none.log" });
    expect(code).toBe(1);
    expect(record.steps[0]!.status).toBe("failed");
    expect(record.steps[0]!.log?.reasons).toContain("log missing: logs/none.log");
  });

  test("expect on stdout alone needs no log file at all", async () => {
    const repo = await repoWith("gate-stdout", {});
    const { code, record } = await runGate(repo, "log-stdout", {
      cmd: "echo 'event=boot slot=1'",
      expect: ["event=boot"],
    });
    expect(code).toBe(0);
    expect(record.steps[0]!.log?.ok).toBe(true);
    expect(record.steps[0]!.log?.record).toBeUndefined();
  });
});

