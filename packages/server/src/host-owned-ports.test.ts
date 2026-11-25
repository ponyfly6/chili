import { expect, test } from "bun:test";
import { hostOwnedPorts } from "@chili/core";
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
