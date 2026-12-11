/**
 * doctor's verdict must separate two different questions: is there a gate, and is an unattended agent leashed.
 * Collapsing them made a healthy repo read as broken.
 */

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DOCTOR = new URL("./doctor.ts", import.meta.url).pathname;
const REPO = new URL("../..", import.meta.url).pathname;

async function report(repo: string, profile = "default") {
  const p = Bun.spawn(["bun", DOCTOR, "--repo", repo, "--profile", profile, "--json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(p.stdout).text();
  const code = await p.exited;
  return { code, json: JSON.parse(out) as { armed: boolean; gateOk: boolean; guardrailOk: boolean } };
}

describe("doctor verdict", () => {
  test("reports gate and guardrail separately, and armed is their conjunction", async () => {
    const { json } = await report(REPO);
    expect(typeof json.gateOk).toBe("boolean");
    expect(typeof json.guardrailOk).toBe("boolean");
    expect(json.armed).toBe(json.gateOk && json.guardrailOk);
  });

  test("harbor's own repo has a gate, even when the profile has no guardrail", async () => {
    const { json } = await report(REPO);
    // The gate exists (workflow/recipes/harbor.json); whether the denylist is wired is a profile question.
    expect(json.gateOk).toBe(true);
  });

  test("a repo with no recipe has no gate", async () => {
    const { json, code } = await report(join(REPO, "research"));
    expect(json.gateOk).toBe(false);
    expect(code).toBe(1);
  });
});

describe("doctor clean line", () => {
  const git = (cwd: string, args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
    if ((p.exitCode ?? 1) !== 0) throw new Error(p.stderr.toString());
  };

  async function tempRepos() {
    const dir = await mkdtemp(join(tmpdir(), "harbor-doctor-"));
    const clean = join(dir, "clean");
    const dirty = join(dir, "dirty");
    for (const repo of [clean, dirty]) {
      git(dir, ["init", "-q", "-b", "main", repo]);
      await writeFile(join(repo, "a.txt"), "1\n");
      git(repo, ["add", "-A"]);
      git(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    }
    await writeFile(join(dirty, "unsaved.txt"), "precious\n");
    return { dir, clean, dirty };
  }

  async function check(repo: string, extra: string[] = []) {
    const p = Bun.spawn(["bun", DOCTOR, "--repo", repo, "--json", ...extra], { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(p.stdout).text();
    const code = await p.exited;
    return { code, json: JSON.parse(out) as { armed: boolean; strict: boolean; checks: { id: string; level: string; detail: string }[] } };
  }

  test("clean tree is ok; dirty tree warns and names the salvage command", async () => {
    const { dir, clean, dirty } = await tempRepos();
    try {
      const c = (await check(clean)).json.checks.find((x) => x.id === "clean");
      expect(c?.level).toBe("ok");
      expect(c?.detail).toBe("clean tree");

      const d = (await check(dirty)).json.checks.find((x) => x.id === "clean");
      expect(d?.level).toBe("warn");
      expect(d?.detail).toContain("1 file(s) dirty");
      expect(d?.detail).toContain("harbor salvage --repo");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("--strict makes a warning block", async () => {
    const { dir, dirty } = await tempRepos();
    try {
      const lenient = await check(dirty);
      const strict = await check(dirty, ["--strict"]);
      expect(lenient.json.strict).toBe(false);
      expect(strict.json.strict).toBe(true);
      expect(strict.code).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an unreferenced salvage patch is a warning; a referenced one is ok", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harbor-salvage-check-"));
    const patches = join(dir, "patches");
    const ledger = join(dir, "runs.jsonl");
    await mkdir(patches, { recursive: true });
    await writeFile(join(patches, "20261201T000000Z-old.patch"), "diff --git a/x b/x\n");
    await writeFile(ledger, "");

    const run = async (extra: string[]) => {
      const p = Bun.spawn(["bun", DOCTOR, "--repo", REPO, "--json", ...extra], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HARBOR_SALVAGE_DIR: patches, HARBOR_LEDGER: ledger },
      });
      const out = await new Response(p.stdout).text();
      return { code: await p.exited, json: JSON.parse(out) as { checks: { id: string; level: string; detail: string }[] } };
    };

    try {
      const loose = await run([]);
      const check = loose.json.checks.find((c) => c.id === "salvage");
      expect(check?.level).toBe("warn");
      expect(check?.detail).toContain("no run references");
      const strict = await run(["--strict"]);
      expect(strict.code).toBe(1);

      // Reference it from the ledger: the run that produced it points at the patch.
      await writeFile(ledger, `${JSON.stringify({ slice: "x", verdict: "pass", salvaged: { patch: join(patches, "20261201T000000Z-old.patch") } })}\n`);
      const referenced = await run([]);
      const ok = referenced.json.checks.find((c) => c.id === "salvage");
      expect(ok?.level).toBe("ok");
      expect(ok?.detail).toContain("all referenced");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
