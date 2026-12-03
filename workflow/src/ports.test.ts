/**
 * Port checks: a gate that binds a fixed port must refuse loudly when the port is gone, not fail inside a browser
 * timeout that looks like a code bug.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { busyPorts, portInUse } from "./ports.ts";

let server: ReturnType<typeof Bun.serve>;
let held = 0;

beforeAll(() => {
  server = Bun.serve({ port: 0, fetch: () => new Response("held") });
  held = server.port ?? 0;
});

afterAll(() => {
  server.stop(true);
});

const freePort = async (): Promise<number> => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("x") });
  const p = probe.port ?? 0;
  probe.stop(true);
  return p;
};

describe("port checks", () => {
  test("sees a held port", async () => {
    expect(await portInUse(held)).toBe(true);
  });

  test("sees a free port as free", async () => {
    const p = await freePort();
    expect(await portInUse(p)).toBe(false);
  });

  test("reports exactly the busy ones", async () => {
    const p = await freePort();
    expect(await busyPorts([p, held])).toEqual([held]);
    expect(await busyPorts([])).toEqual([]);
  });
});
