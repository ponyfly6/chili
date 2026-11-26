import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { CHILI_CONTROL_PORT_POOL, CHILI_DEFAULT_RUNTIME_PORT, hostOwnedPorts, outOfPoolPortWarning } from "@chili/core";
import { startRuntimeHttpServer } from "./runtime-http.js";

test("the runtime HTTP server registers its loopback port as Host-owned until it closes", async () => {
  const server = startRuntimeHttpServer({
    service: {} as never, store: {} as never, hostname: "127.0.0.1", port: 0,
  });
  const port = Number(new URL(server.url).port);
  expect(hostOwnedPorts()).toContain(port);
  await server.close();
  expect(hostOwnedPorts()).not.toContain(port);
});

test("a server without an explicit port binds in the control pool; a full pool is a clear error (4th review §1)", async () => {
  const server = startRuntimeHttpServer({ service: {} as never, store: {} as never, hostname: "127.0.0.1" });
  try {
    const port = Number(new URL(server.url).port);
    expect(port).toBeGreaterThanOrEqual(CHILI_CONTROL_PORT_POOL.start);
    expect(port).toBeLessThan(CHILI_CONTROL_PORT_POOL.start + CHILI_CONTROL_PORT_POOL.size);
    expect(server.warning).toBeUndefined();
  } finally { await server.close(); }
  // A two-port pool whose ports are both taken.
  const holders = [createServer(), createServer()];
  const ports = await Promise.all(holders.map((holder) => new Promise<number>((resolve) => holder.listen(0, "127.0.0.1", () => resolve((holder.address() as { port: number }).port)))));
  const [low, high] = ports.sort((a, b) => a - b) as [number, number];
  try {
    if (high === low + 1) {
      expect(() => startRuntimeHttpServer({ service: {} as never, store: {} as never, controlPortPool: { start: low, size: 2 } }))
        .toThrow(`No free port in Chili's control port pool ${low}–${high}`);
    }
    expect(() => startRuntimeHttpServer({ service: {} as never, store: {} as never, controlPortPool: { start: low, size: 1 } }))
      .toThrow(`No free port in Chili's control port pool ${low}–${low}`);
  } finally { for (const holder of holders) holder.close(); }
});

test("an explicit port outside the reserved ranges is honoured, registered, and carries a warning (4th review §1)", async () => {
  const probe = createServer();
  const free = await new Promise<number>((resolve) => probe.listen(0, "127.0.0.1", () => resolve((probe.address() as { port: number }).port)));
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const server = startRuntimeHttpServer({ service: {} as never, store: {} as never, hostname: "127.0.0.1", port: free });
  try {
    expect(Number(new URL(server.url).port)).toBe(free);
    expect(hostOwnedPorts()).toContain(free);
    expect(server.warning).toContain(`Port ${free} is outside Chili's reserved ports`);
  } finally { await server.close(); }
  expect(outOfPoolPortWarning(CHILI_DEFAULT_RUNTIME_PORT)).toBeUndefined();
  expect(outOfPoolPortWarning(CHILI_CONTROL_PORT_POOL.start)).toBeUndefined();
});
