/**
 * init templates: a Cardano repo has to be recognisable, or `harbor init` tells the operator "nothing to run" about a
 * directory full of validators.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detect, detectTemplate, seedBlueprintGolden } from "./init.ts";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbor-init-"));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function repo(name: string, files: Record<string, string>): Promise<string> {
  const path = join(dir, name);
  await mkdir(path, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(path, rel);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, body);
  }
  return path;
}

describe("template detection", () => {
  test("aiken: aiken.toml or a stray .ak validator", async () => {
    expect(detectTemplate(await repo("aiken1", { "aiken.toml": "" }))).toBe("cardano-aiken");
    expect(detectTemplate(await repo("aiken2", { "validators/x.ak": "" }))).toBe("cardano-aiken");
  });

  test("plutus: cabal project", async () => {
    expect(detectTemplate(await repo("plutus", { "cabal.project": "" }))).toBe("cardano-plutus");
    expect(detectTemplate(await repo("plutus2", { "x.cabal": "" }))).toBe("cardano-plutus");
  });

  test("cargo with crates/ or node/src is labelled cardano-node, plain cargo otherwise", async () => {
    expect(detectTemplate(await repo("node", { "Cargo.toml": "", "crates/a.rs": "" }))).toBe("cardano-node");
    expect(detectTemplate(await repo("rust", { "Cargo.toml": "" }))).toBe("cargo");
  });

  test("bun and go and unknown", async () => {
    expect(detectTemplate(await repo("web", { "package.json": "{}" }))).toBe("bun");
    expect(detectTemplate(await repo("gomod", { "go.mod": "" }))).toBe("go");
    expect(detectTemplate(await repo("empty", { "README.md": "" }))).toBe("unknown");
  });
});

describe("detected steps for Cardano", () => {
  test("aiken gets fmt + check + build, and no bootstrap", () => {
    const d = detect(join(dir, "aiken1"));
    expect(d.steps.map((s) => s.id)).toEqual(["fmt", "check", "build"]);
    expect(d.steps[0]!.cmd).toBe("aiken fmt --check");
    expect(d.steps[1]!.cmd).toBe("aiken check");
    expect(d.bootstrap).toEqual([]);
    expect(d.evidence.join(" ")).toContain("cardano-aiken");
  });

  test("plutus gets cabal build + test with a long timeout", () => {
    const d = detect(join(dir, "plutus"));
    expect(d.steps.map((s) => s.id)).toEqual(["build", "test"]);
    expect(d.steps[0]!.cmd).toBe("cabal build all");
    expect(d.steps[0]!.timeoutSec).toBeGreaterThanOrEqual(1800);
  });

  test("aiken pins the blueprint as a golden when plutus.json exists", async () => {
    const plain = detect(join(dir, "aiken1"));
    expect(plain.steps.map((s) => s.id)).toEqual(["fmt", "check", "build"]);
    expect(plain.steps[2]!.probe).toBeUndefined();

    const withBlueprint = await repo("aiken-blueprint", { "aiken.toml": "", "plutus.json": '{"x":1}' });
    const d = detect(withBlueprint);
    expect(d.steps.map((s) => s.id)).toEqual(["fmt", "check", "build"]);
    expect(d.steps[2]!.probe).toBe("plutus.json");
    expect(d.steps[2]!.golden).toBe("gate/goldens/plutus.json");
    expect(d.evidence.join(" ")).toContain("blueprint pinned");

    // The golden is seeded from the current build, so the first gate is not red for the wrong reason.
    const seeded = await seedBlueprintGolden(withBlueprint);
    expect(seeded).toBe(join(withBlueprint, "gate/goldens/plutus.json"));
    expect(await Bun.file(seeded!).text()).toBe('{"x":1}');
    expect(await seedBlueprintGolden(withBlueprint)).toBeNull(); // already there
  });
});

describe("a smoke/boot script becomes a log-bearing smoke recipe", () => {
  test("package.json smoke script is detected as the smoke command", async () => {
    const path = await repo("bun-smoke", {
      "bun.lock": "",
      "package.json": JSON.stringify({ scripts: { test: "bun test", smoke: "bun run src/main.ts" } }),
    });
    const d = detect(path);
    expect(d.smoke).toBe("bun run smoke");
    expect(d.evidence.join(" ")).toContain("smoke script exists (bun run smoke)");
  });

  test("boot is the fallback name, and start is not (a server never exits)", async () => {
    const boot = await repo("bun-boot", {
      "bun.lock": "",
      "package.json": JSON.stringify({ scripts: { test: "bun test", boot: "bun boot.ts" } }),
    });
    expect(detect(boot).smoke).toBe("bun run boot");

    const start = await repo("bun-start", {
      "bun.lock": "",
      "package.json": JSON.stringify({ scripts: { test: "bun test", start: "bun serve.ts" } }),
    });
    expect(detect(start).smoke).toBeUndefined();
  });
});
