import { describe, expect, test } from "bun:test";
import { describeRoute, hasRoute, hermesOneshot, parseAgentRoute, pushAgentRoute } from "./agent.ts";

describe("agent route (issue #32)", () => {
  test("parse: missing flags are absent, not empty strings", () => {
    expect(parseAgentRoute(["--repo", "."])).toEqual({});
    expect(hasRoute(parseAgentRoute(["--repo", "."]))).toBe(false);
  });

  test("parse: --agent-model and --agent-provider compose with --profile", () => {
    const r = parseAgentRoute([
      "--profile",
      "ai",
      "--agent-model",
      "deepseek/deepseek-v4.1-flash-1214",
      "--agent-provider",
      "nous",
    ]);
    expect(r).toEqual({ model: "deepseek/deepseek-v4.1-flash-1214", provider: "nous" });
    expect(hasRoute(r)).toBe(true);
  });

  test("parse: whitespace-only is ignored", () => {
    expect(parseAgentRoute(["--agent-model", "  ", "--agent-provider", ""])).toEqual({});
  });

  test("hermesOneshot: profile is identity; route is -m / --provider, no extra profile dir", () => {
    const cmd = hermesOneshot("do the slice", {
      profile: "ai",
      inDir: "/tmp/wt",
      route: { model: "deepseek/deepseek-v4.1-flash-1214", provider: "nous" },
      skills: ["security/code-audit"],
    });
    expect(cmd[0]).toBe("hermes");
    expect(cmd[1]).toBe("-z");
    expect(cmd[2]).toBe("do the slice");
    expect(cmd).toContain("--in");
    expect(cmd).toContain("/tmp/wt");
    expect(cmd).toContain("-p");
    expect(cmd).toContain("ai");
    expect(cmd).toContain("-m");
    expect(cmd).toContain("deepseek/deepseek-v4.1-flash-1214");
    expect(cmd).toContain("--provider");
    expect(cmd).toContain("nous");
    expect(cmd).toContain("--skills");
    expect(cmd).toContain("security/code-audit");
    // Never invent a profile name from the route.
    expect(cmd.filter((x) => x === "ai-nous" || x === "ai_nous")).toEqual([]);
  });

  test("hermesOneshot: no route means no -m / --provider (profile default stands)", () => {
    const cmd = hermesOneshot("review this", { profile: "don-harbor" });
    expect(cmd).toEqual(["hermes", "-z", "review this", "-p", "don-harbor"]);
    expect(cmd.includes("-m")).toBe(false);
    expect(cmd.includes("--provider")).toBe(false);
  });

  test("pushAgentRoute forwards harbor flags, not Hermes flags", () => {
    const args = ["run.ts", "--repo", "/x", "--slice", "tasks/01.md", "--profile", "ai"];
    pushAgentRoute(args, { model: "m", provider: "nous" });
    expect(args).toEqual([
      "run.ts",
      "--repo",
      "/x",
      "--slice",
      "tasks/01.md",
      "--profile",
      "ai",
      "--agent-model",
      "m",
      "--agent-provider",
      "nous",
    ]);
  });

  test("describeRoute is for logs, not for spawning a profile", () => {
    expect(describeRoute("ai", { provider: "nous" })).toBe(" (profile ai, provider nous)");
    expect(describeRoute(undefined, undefined)).toBe("");
  });
});
