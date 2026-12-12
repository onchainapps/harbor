/**
 * The rules that stop a run from lying about itself (issues #26, #27, #28).
 *
 * Each is a pure decision, so each is testable without a model, a build, or a clock.
 */

import { describe, expect, test } from "bun:test";
import {
  acceptanceArtifacts,
  advancesMatch,
  classifyInfra,
  missingArtifacts,
  recipeLooksDocsOnly,
  sliceFiles,
  touchesSlice,
} from "./policy.ts";

describe("infra vs verdict", () => {
  test("provider, gateway, rate limit, timeout and 50x are infra", () => {
    for (const s of [
      "provider-unavailable after 3 retries",
      "Gateway draining: update_paused",
      "HTTP 429 too many requests",
      "request timed out",
      "ECONNRESET",
      "502 Bad Gateway",
    ]) {
      expect(classifyInfra(s)).toBe(true);
    }
  });

  test("a real review reason is not infra", () => {
    expect(classifyInfra("scope creep: the diff also refactors parser.ts")).toBe(false);
    expect(classifyInfra("no test for the new constant")).toBe(false);
  });
});

describe("slice files and what changed", () => {
  const slice = `# 07 — x

**Status:** ready

## Files

- \`src/parser.ts\`
- \`tests/parser.test.ts\`

## Acceptance

- \`docs/reports/02-expert.md\` exists
- the parser handles empty input
`;

  test("files are read from the Files section only, backticks stripped", () => {
    expect(sliceFiles(slice)).toEqual(["src/parser.ts", "tests/parser.test.ts"]);
  });

  test("a change inside a listed file counts", () => {
    expect(touchesSlice(["src/parser.ts"], ["src/parser.ts"])).toBe(true);
    expect(touchesSlice(["src/"], ["src/parser.ts"])).toBe(true);
  });

  test("a MEMORY.md-only branch is not work", () => {
    expect(touchesSlice(["src/parser.ts"], ["MEMORY.md"])).toBe(false);
    expect(touchesSlice(["src/parser.ts"], [])).toBe(false);
  });

  test("acceptance artifacts are backticked paths, not prose", () => {
    expect(acceptanceArtifacts(slice)).toEqual(["docs/reports/02-expert.md"]);
    expect(missingArtifacts(["docs/a.md", "b.json"], (p) => p === "b.json")).toEqual(["docs/a.md"]);
  });
});

describe("goal direction", () => {
  test("advances matches a check by substring in either direction", () => {
    expect(advancesMatch("docs/reports/02-sidecar.md", ["test -f docs/reports/02-sidecar.md"])).toBe(true);
    expect(advancesMatch("test -f docs/x.md", ["test -f docs/x.md"])).toBe(true);
    expect(advancesMatch("build/bin/rad-validate", ["test -x build/bin/rad-validate"])).toBe(true);
    expect(advancesMatch("docs/other.md", ["test -f docs/reports/02-sidecar.md"])).toBe(false);
    expect(advancesMatch(undefined, ["test -f anything"])).toBe(false);
  });
});

describe("gate selection", () => {
  test("a docs-only recipe is recognised as such", () => {
    expect(recipeLooksDocsOnly([{ cmd: "markdownlint docs/**/*.md" }, { cmd: "lychee docs/" }])).toBe(true);
  });

  test("any compiler or test command makes it a code gate", () => {
    expect(recipeLooksDocsOnly([{ cmd: "markdownlint docs" }, { cmd: "bun test" }])).toBe(false);
    expect(recipeLooksDocsOnly([{ cmd: "cabal build all" }])).toBe(false);
    expect(recipeLooksDocsOnly([{ cmd: "aiken check" }])).toBe(false);
  });
});
