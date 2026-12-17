/**
 * Tests for recipe loading and `extends`. Run: bun test
 *
 * The interesting cases are the ones that would silently make a gate lie: steps merged by index, `primary`
 * inherited so every child ties with its parent, and an extends cycle resolving to something half-built.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRecipe, pickGate, recipeMatchesRepo, recipeRepoPath, ROOT } from "./recipe.ts";

let dir = "";

const write = async (name: string, body: unknown) => {
  const p = join(dir, `${name}.json`);
  await writeFile(p, JSON.stringify(body, null, 2));
  return p;
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbor-recipe-"));
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("recipe extends", () => {
  test("inherits repo, base, protect and bootstrap; replaces steps", async () => {
    await write("base", {
      name: "base",
      repo: "/tmp/repo",
      base: "main",
      protect: ["a/"],
      bootstrap: ["echo install"],
      steps: [{ id: "check", cmd: "true" }],
    });
    const childPath = await write("child", {
      name: "child",
      extends: "base",
      steps: [{ id: "other", cmd: "true" }, { id: "third", cmd: "true" }],
    });

    const r = await loadRecipe(childPath);
    expect(r.name).toBe("child");
    expect(r.repo).toBe("/tmp/repo");
    expect(r.base).toBe("main");
    expect(r.protect).toEqual(["a/"]);
    expect(r.bootstrap).toEqual(["echo install"]);
    // Replace, never merge: two steps, not three.
    expect(r.steps.map((s) => s.id)).toEqual(["other", "third"]);
  });

  test("a child may override an inherited field", async () => {
    await write("b2", { name: "b2", repo: "/tmp/a", protect: ["x/"], steps: [{ id: "s", cmd: "true" }] });
    const childPath = await write("c2", { name: "c2", extends: "b2", repo: "/tmp/b", protect: ["y/"] });
    const r = await loadRecipe(childPath);
    expect(r.repo).toBe("/tmp/b");
    expect(r.protect).toEqual(["y/"]);
  });

  test("primary is NOT inherited", async () => {
    await write("b3", { name: "b3", primary: true, repo: "/tmp/a", steps: [{ id: "s", cmd: "true" }] });
    const childPath = await write("c3", { name: "c3", extends: "b3" });
    expect((await loadRecipe(childPath)).primary).toBe(false);
  });

  test("rejects a cycle instead of resolving forever", async () => {
    await write("loop-a", { name: "loop-a", extends: "loop-b", steps: [{ id: "s", cmd: "true" }] });
    const bPath = await write("loop-b", { name: "loop-b", extends: "loop-a", steps: [{ id: "s", cmd: "true" }] });
    await expect(loadRecipe(bPath)).rejects.toThrow(/cycle/);
  });

  test("rejects a recipe with no steps anywhere in the chain", async () => {
    const p = await write("empty", { name: "empty" });
    await expect(loadRecipe(p)).rejects.toThrow(/no steps/);
  });

  test("rejects a step without id or cmd", async () => {
    const p = await write("badstep", { name: "badstep", steps: [{ id: "x" }] });
    await expect(loadRecipe(p)).rejects.toThrow(/id\/cmd/);
  });

  test("missing recipe names the directory it looked in", async () => {
    await expect(loadRecipe("no-such-recipe-anywhere")).rejects.toThrow(/recipe not found/);
  });

  test("a relative repo means harbor's own checkout, so the self-gate travels with a clone", async () => {
    // Issue #35: harbor.json used to hard-code one developer's absolute path; any other clone got gateOk false.
    const r = await loadRecipe("harbor");
    expect(r.repo).toBe(".");
    expect(recipeRepoPath(".")).toBe(ROOT);
    expect(recipeMatchesRepo(r, ROOT)).toBe(true);
    expect(recipeMatchesRepo(r, join(ROOT, "research"))).toBe(false);
    // Absolute repo fields stay absolute and exact; a missing repo still matches nothing.
    expect(recipeMatchesRepo({ repo: "/tmp/elsewhere" }, "/tmp/elsewhere")).toBe(true);
    expect(recipeMatchesRepo({ repo: "/tmp/elsewhere" }, "/tmp/other")).toBe(false);
    expect(recipeMatchesRepo({}, ROOT)).toBe(false);
    expect(await pickGate(ROOT)).toBe("harbor");
  });
});
