import { expect, test } from "bun:test";
import type { RuntimeAgentRecord } from "@chili/protocol";
import { agentChipSummary, agentChips } from "./progress-model.js";

test("delegated agents are listed by name with a readable state", () => {
  const agents: RuntimeAgentRecord[] = [
    { agentId: "agent_a", name: "history-arc", path: "/root/history-arc", state: "running", createdAt: 1_000 },
    { agentId: "agent_b", name: " ", path: "/root/code-craft", state: "idle", progress: { state: "completed" } },
  ];
  expect(agentChips(agents)).toEqual([
    { id: "agent_a", name: "history-arc", label: "进行中", tone: "running", createdAt: 1_000 },
    { id: "agent_b", name: "code-craft", label: "已完成", tone: "done" },
  ]);
  expect(agentChipSummary(agentChips(agents))).toBe("子任务 · 1 进行中 · 1 已完成");
  expect(agentChipSummary([])).toBeUndefined();
});

test("paused agents read as paused, matching the progress panel", () => {
  const paused: RuntimeAgentRecord = { agentId: "agent_p", name: "cc-kernel", path: "/root/cc-kernel", state: "paused", progress: { state: "paused" } };
  expect(agentChips([paused])[0]).toMatchObject({ label: "已暂停", tone: "idle" });
});
