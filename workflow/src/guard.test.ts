/**
 * Integration tests for the held-out guard.
 *
 * The guard is the one mechanism that stops an agent weakening the test it is being graded by, so it gets a
 * test that shells out to the real CLI against a real git repo. A unit test on a path matcher would pass
 * while the wiring was dead.
 *
 * Run: bun test
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = new URL("./verify.ts", import.meta.url).pathname;

let base = "";
let repo = "";
let recipe = "";

async function sh(cwd: string, cmd: string): Promise<void> {
  const p = Bun.spawn(["bash", "-c", cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  const code = await p.exited;
  if (code !== 0) throw new Error(`setup failed (${code}): ${cmd}`);
}

async function gate(): Promise<number> {
  const p = Bun.spawn(["bun", CLI, "--recipe", recipe], { stdout: "pipe", stderr: "pipe" });
  return await p.exited;
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "harbor-guard-"));
  repo = join(base, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(join(repo, "tests/held-out"), { recursive: true });

  await sh(repo, "git init -q -b main");
  await sh(repo, "git config user.email t@t.invalid");
  await sh(repo, "git config user.name t");
  await writeFile(join(repo, "src/a.ts"), "export const a = 1;\n");
  await writeFile(join(repo, "tests/held-out/x.test.ts"), "test('x', () => 1);\n");
  await sh(repo, "git add -A && git commit -qm base");
  await sh(repo, "git checkout -qb feature");
  await writeFile(join(repo, "src/a.ts"), "export const a = 1;\nexport const b = 2;\n");
  await sh(repo, "git commit -qam 'real work'");

  recipe = join(base, "guard.json");
  await writeFile(
    recipe,
    JSON.stringify({
      name: "guard-test",
      repo,
      base: "main",
      protect: ["tests/held-out/"],
      steps: [{ id: "ok", cmd: "true" }],
    }),
  );
});

afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

describe("held-out guard", () => {
  test("passes when only unprotected paths changed", async () => {
    expect(await gate()).toBe(0);
  });

  test("fails when a committed change touches a protected path", async () => {
    await writeFile(join(repo, "tests/held-out/x.test.ts"), "test('x', () => 1); // weakened\n");
    await sh(repo, "git commit -qam 'weaken the test'");
    expect(await gate()).toBe(1);
    await sh(repo, "git reset -q --hard HEAD~1");
  });

  test("fails when a protected path is added as an untracked file", async () => {
    await writeFile(join(repo, "tests/held-out/new.test.ts"), "test('y', () => 1);\n");
    expect(await gate()).toBe(1);
    await rm(join(repo, "tests/held-out/new.test.ts"));
  });

  test("does not fire when protect is absent", async () => {
    const plain = join(base, "plain.json");
    await writeFile(
      plain,
      JSON.stringify({ name: "plain", repo, steps: [{ id: "ok", cmd: "true" }] }),
    );
    const p = Bun.spawn(["bun", CLI, "--recipe", plain], { stdout: "pipe", stderr: "pipe" });
    expect(await p.exited).toBe(0);
  });

  test("tool-error when the base ref does not exist", async () => {
    const bad = join(base, "badbase.json");
    await writeFile(
      bad,
      JSON.stringify({
        name: "badbase",
        repo,
        base: "no-such-ref",
        protect: ["tests/"],
        steps: [{ id: "ok", cmd: "true" }],
      }),
    );
    const p = Bun.spawn(["bun", CLI, "--recipe", bad], { stdout: "pipe", stderr: "pipe" });
    expect(await p.exited).toBe(1);
  });

  test("--allow-protected lets a human make a protected change, and the verdict says OVERRIDE", async () => {
    // A human editing a recipe or template is legitimate; an agent doing it is not. The override exists for the
    // first case and must leave a trace in the evidence.
    await writeFile(join(repo, "tests/held-out/x.test.ts"), "test('x', () => 1); // human edit\n");
    await sh(repo, "git commit -qam 'human edit to a protected path'");

    const strict = Bun.spawn(["bun", CLI, "--recipe", recipe, "--json"], { stdout: "pipe", stderr: "pipe" });
    expect(await strict.exited).toBe(1);

    const overridden = Bun.spawn(["bun", CLI, "--recipe", recipe, "--allow-protected", "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await overridden.exited).toBe(0);
    const record = JSON.parse(await new Response(overridden.stdout).text()) as {
      steps: { id: string; tail: string[] }[];
    };
    const guard = record.steps.find((s) => s.id === "guard:protected")!;
    expect(guard.tail.join(" ")).toContain("OVERRIDE");

    await sh(repo, "git reset -q --hard HEAD~1");
  });
});
