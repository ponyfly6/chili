import { expect, test } from "bun:test";
import { parsePersistedToolPolicy } from "@chili/protocol";
import { intersectAgentPolicies } from "./agent-control.js";

test("delegation caps keep explicit empty sets through intersection and persistence", () => {
  const parent = { writeScope: ["/repo/src"], read: [], network: [], extraWrite: [] };
  const intersected = intersectAgentPolicies([parent, { network: ["loopback"], read: ["*"] }, undefined]);
  expect(intersected).toMatchObject({ writeScope: ["/repo/src"], read: [], network: [], extraWrite: [] });
  expect(intersectAgentPolicies([{ network: ["loopback", "internet"] }, { network: ["loopback"] }])).toMatchObject({ network: ["loopback"] });
  // Absent caps inherit (stay absent).
  expect(intersectAgentPolicies([{ writeScope: ["*"] }])).not.toHaveProperty("network");
  expect(parsePersistedToolPolicy(JSON.parse(JSON.stringify(intersected)))).toMatchObject({ read: [], network: [], extraWrite: [] });
});
