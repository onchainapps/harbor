/**
 * ports.ts — is the gate's exclusive resource free?
 *
 * Some gates bind fixed ports (a dev server, a websocket zone). Two cycles of the same stack on one machine then
 * collide, and the failure surfaces deep inside a browser timeout — looking exactly like a code bug. A declared
 * port turns that into an immediate, honest refusal.
 */

/** True when something is already listening on 127.0.0.1:port. */
export async function portInUse(port: number, timeoutMs = 400): Promise<boolean> {
  const { connect } = await import("node:net");
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    const done = (used: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(used);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/** Which of `ports` are already taken. */
export async function busyPorts(ports: number[]): Promise<number[]> {
  const busy: number[] = [];
  for (const p of ports) if (await portInUse(p)) busy.push(p);
  return busy;
}
