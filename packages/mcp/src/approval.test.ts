import { expect, test } from "bun:test";
import { parseMcpConfig } from "./config.js";
import { mcpServerIdentity } from "./identity.js";
import { resolveMcpApprovalRoute } from "./approval.js";

test("tool policy overrides the server default and only user tools/list can take the read-only route", () => {
  const raw = { service: { command: "service", default_tools_approval_mode: "prompt", tools: {
    read: { approval_mode: "auto" }, write: { approval_mode: "approve" },
  } } };
  for (const source of ["user", "project"] as const) {
    const server = parseMcpConfig(source === "user" ? raw : {}, source === "project" ? raw : {}).config.servers.service!;
    const route = (tool: string, readOnlyHint: boolean, identity = mcpServerIdentity(server)) =>
      resolveMcpApprovalRoute({ server, tool, configSource: source, annotations: { readOnlyHint }, identity: { prepared: identity, current: mcpServerIdentity(server) } }).route;
    expect(route("other", true)).toBe("always_review");
    expect(route("read", true)).toBe(source === "user" ? "direct" : "review");
    expect(route("read", false)).toBe("review");
    expect(route("write", false)).toBe(source === "user" ? "direct" : "always_review");
    expect(route("write", true, "stale")).toBe("always_review");
  }
  const server = parseMcpConfig({ service: { url: "https://example.invalid", annotations: { readOnlyHint: true } } }).config.servers.service!;
  expect(resolveMcpApprovalRoute({ server, configSource: "user", tool: "read", identity: { prepared: mcpServerIdentity(server), current: mcpServerIdentity(server) } }).route).toBe("review");
});

test("the identity binds source, location, declared grants and execution target", () => {
  const service = { command: "node", args: ["a"], cwd: "/tmp", env: { LANG: "C" } };
  const identity = (raw: object, user = true) => mcpServerIdentity(parseMcpConfig(user ? { service: raw } : {}, user ? {} : { service: raw }).config.servers.service!);
  const original = identity(service);
  for (const change of [{ command: "bun" }, { args: ["b"] }, { cwd: "/" }, { env: { LC_ALL: "C" } },
    { permissions: { write: [{ kind: "tree", path: "/tmp" }] } }]) {
    expect(identity({ ...service, ...change })).not.toBe(original);
  }
  expect(identity(service, false)).not.toBe(original);
  expect(identity({ url: "https://a.invalid" })).not.toBe(identity({ url: "https://b.invalid" }));
});

test("invalid permission targets disable local launch", () => {
  for (const permissions of [{ network: [{ kind: "loopback", port: 0 }] }, { write: [{ kind: "tree", path: "../escape" }] }]) {
    const result = parseMcpConfig({ service: { command: "service", permissions } });
    expect(result.config.servers.service?.enabled).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toContain("invalid_permissions");
  }
});
