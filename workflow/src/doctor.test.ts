/**
 * doctor's verdict must separate two different questions: is there a gate, and is an unattended agent leashed.
 * Collapsing them made a healthy repo read as broken.
 */

import { describe, expect, test } from "bun:test";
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
