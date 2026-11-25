import { expect, test } from "bun:test";
import { classifyLanAddress, networkTargetKey, parseBashPermissionRequest, parsePermissionTargets, permissionGrantSummaries } from "./targets.js";

const loopback = { kind: "loopback" as const, protocol: "tcp" as const, port: 3000, operation: "connect" as const };

test("sandbox_permissions defaults to use_default and rejects reasons or increments with it", () => {
  expect(parseBashPermissionRequest({})).toEqual({ ok: true, value: { sandbox: "use_default", targets: { network: [], write: [] } } });
  expect(parseBashPermissionRequest({ sandbox_permissions: "use_default", justification: "  " })).toMatchObject({ ok: true });
  expect(parseBashPermissionRequest({ justification: "because" })).toMatchObject({ ok: false, message: expect.stringContaining("only valid with") });
  expect(parseBashPermissionRequest({ permission_targets: { network: [loopback] } })).toMatchObject({ ok: false, message: expect.stringContaining("require") });
  expect(parseBashPermissionRequest({ sandbox_permissions: "escalate" })).toMatchObject({ ok: false });
});

test("require_escalated needs a justification and at least one parseable target", () => {
  expect(parseBashPermissionRequest({ sandbox_permissions: "require_escalated", permission_targets: { network: [loopback] } }))
    .toMatchObject({ ok: false, message: expect.stringContaining("justification") });
  expect(parseBashPermissionRequest({ sandbox_permissions: "require_escalated", justification: "tests" }))
    .toMatchObject({ ok: false, message: expect.stringContaining("at least one") });
  expect(parseBashPermissionRequest({ sandbox_permissions: "require_escalated", justification: "tests", permission_targets: { network: [loopback] } }))
    .toEqual({ ok: true, value: { sandbox: "require_escalated", justification: "tests", targets: { network: [loopback], write: [] } } });
});

test("network targets reject illegal ports, ambiguous paths, unknown fields and misclassified addresses", () => {
  for (const bad of [
    { ...loopback, port: 0 }, { ...loopback, port: 70_000 }, { ...loopback, port: 3.5 }, { ...loopback, operation: "bind" },
    { ...loopback, protocol: "sctp" }, { ...loopback, host: "0.0.0.0" }, { kind: "loopback", port: 3000 },
    { kind: "unix_socket", path: "relative.sock" }, { kind: "unix_socket", path: "/tmp/*.sock" },
    { kind: "lan", address: "127.0.0.1", protocol: "tcp", port: 22, operation: "connect" },
    { kind: "lan", address: "8.8.8.8", protocol: "tcp", port: 53, operation: "connect" },
    { kind: "lan", address: "printer.local", protocol: "tcp", port: 631, operation: "connect" },
    { kind: "internet", domains: ["bad domain"] }, { kind: "everything" },
  ]) {
    expect({ bad, result: parsePermissionTargets({ network: [bad] }) }).toMatchObject({ bad, result: { ok: false } });
  }
});

test("targets are normalized: defaults, sorting, de-duplication and merged internet intent", () => {
  const parsed = parsePermissionTargets({
    network: [
      { kind: "internet", purpose: "registry", domains: ["Registry.NPMJS.org"] },
      { kind: "loopback", port: 3001, operation: "listen" },
      loopback, loopback,
      { kind: "unix_socket", path: "/tmp/a/../agent.sock" },
      { kind: "lan", address: "::ffff:192.168.1.7", protocol: "tcp", port: 22, operation: "connect" },
      { kind: "internet", purpose: "git", domains: ["github.com"] },
    ],
    write: [{ path: "/tmp/out/", kind: "tree" }, { path: "/tmp/out", kind: "tree" }],
  });
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value.network.map(networkTargetKey)).toEqual([
    "internet", "lan:192.168.1.7:tcp:22:connect", "loopback:tcp:3000:connect", "loopback:tcp:3001:listen", "unix_socket:/tmp/agent.sock",
  ]);
  expect(parsed.value.network[0]).toEqual({ kind: "internet", purpose: "registry; git", domains: ["github.com", "registry.npmjs.org"] });
  expect(parsed.value.write).toEqual([{ path: "/tmp/out", kind: "tree" }]);
  expect(Object.isFrozen(parsed.value) && Object.isFrozen(parsed.value.network)).toBe(true);
  expect(parsePermissionTargets({ write: [{ path: "/tmp/x", kind: "file" }, { path: "/tmp/x", kind: "tree" }] }))
    .toMatchObject({ ok: false, message: expect.stringContaining("both a file and a tree") });
  expect(parsePermissionTargets({ write: [{ path: "/", kind: "tree" }] })).toMatchObject({ ok: false });
});

test("LAN classification accepts private and link-local unicast only", () => {
  for (const address of ["10.0.0.5", "172.16.3.4", "192.168.0.1", "169.254.1.1", "fd12::1", "fe80::1"]) {
    expect(classifyLanAddress(address)).toMatchObject({ ok: true });
  }
  for (const address of ["127.0.0.1", "::1", "0.0.0.0", "224.0.0.1", "100.64.0.1", "1.1.1.1", "2001:db8::1"]) {
    expect(classifyLanAddress(address)).toMatchObject({ ok: false });
  }
});

test("grant summaries state exactly what approval opens, including the public-internet disclosure", () => {
  const labels = permissionGrantSummaries({
    network: [loopback as never, { kind: "internet", domains: ["registry.npmjs.org"] }],
    write: [{ path: "/tmp/out.txt", kind: "file" }],
  }).map((grant) => grant.label).join("\n");
  expect(labels).toContain("localhost:3000/TCP");
  expect(labels).toContain("任意公网地址");
  expect(labels).toContain("仅说明用途");
  expect(labels).toContain("包括凭据");
  expect(labels).toContain("/tmp/out.txt");
});
