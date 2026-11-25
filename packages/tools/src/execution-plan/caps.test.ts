import { expect, test } from "bun:test";
import { createAgentSpawnTool } from "../builtins/agent.js";
import type { AgentToolController } from "../agent.js";
import { capsBeyond, intersectSemanticCaps } from "./caps.js";
import { delegatedTargetsRefusal } from "./assess.js";
import { intersectToolAccessPolicies } from "./plan.js";

test("plan delegation intersects read, network and extra-write caps by meaning", () => {
  const delegation = intersectToolAccessPolicies([
    { read: ["/repo"], network: ["loopback"], extraWrite: ["/data"] },
    { read: ["/repo/src"], network: ["loopback:tcp:3000:connect"], extraWrite: ["/data/out"] },
  ]);
  expect(delegation).toMatchObject({ read: ["/repo/src"], network: ["loopback:tcp:3000:connect"], extraWrite: ["/data/out"] });
  // The narrowed caps still admit exactly the delegated targets.
  const connect = { kind: "loopback", protocol: "tcp", port: 3000, operation: "connect" } as const;
  expect(delegatedTargetsRefusal({ network: [connect], write: [] }, delegation, "/repo")).toBeUndefined();
  expect(delegatedTargetsRefusal({ network: [{ ...connect, port: 3001 }], write: [] }, delegation, "/repo")).toContain("exceeds");
  expect(delegatedTargetsRefusal({ network: [], write: [{ path: "/data/out/x", kind: "file" }] }, delegation, "/repo")).toBeUndefined();
  expect(delegatedTargetsRefusal({ network: [], write: [{ path: "/data/other", kind: "file" }] }, delegation, "/repo")).toContain("exceeds");
});

test("semantic caps keep explicit empty sets and never treat a prefix string as containment", () => {
  expect(intersectSemanticCaps("read", [["/repo"], []])).toEqual([]);
  expect(intersectSemanticCaps("read", [["/repo"], ["/repository"]])).toEqual([]);
  expect(intersectSemanticCaps("network", [["lan"], ["loopback:tcp:1:connect"]])).toEqual([]);
  expect(intersectSemanticCaps("extraWrite", [["*"], ["*"]])).toEqual(["*"]);
  expect(capsBeyond("network", ["internet", "loopback:tcp:5:listen"], ["loopback"])).toEqual(["internet"]);
  expect(capsBeyond("read", ["/repo/src"], undefined)).toEqual([]);
});

test("agent_spawn accepts only well-formed caps", () => {
  const tool = createAgentSpawnTool({} as AgentToolController);
  expect(tool.validate!({ name: "w", prompt: "p", read: ["/repo"], network: ["loopback", "lan:192.168.1.5:tcp:8080:connect"], extraWrite: [] }))
    .toEqual({ ok: true, value: { name: "w", prompt: "p", read: ["/repo"], network: ["loopback", "lan:192.168.1.5:tcp:8080:connect"], extraWrite: [] } });
  for (const bad of [{ read: ["src"] }, { network: ["everything"] }, { extraWrite: "/data" }, { network: [""] }, { other: [] }]) {
    expect(tool.validate!({ name: "w", prompt: "p", ...bad })).toMatchObject({ ok: false });
  }
});
