import { expect, test } from "bun:test";
import type { RuntimeAgentRecord } from "@chili/protocol";
import { agentChips, agentProgressSummary } from "./progress-model.js";

test("delegated agents are listed by name with a readable state", () => {
  const agents: RuntimeAgentRecord[] = [
    { agentId: "agent_a", name: "history-arc", path: "/root/history-arc", state: "running" },
    { agentId: "agent_b", name: " ", path: "/root/code-craft", state: "idle", progress: { state: "completed" } },
  ];
  expect(agentChips(agents)).toEqual([
    { id: "agent_a", name: "history-arc", label: "进行中", tone: "running" },
    { id: "agent_b", name: "code-craft", label: "已完成", tone: "done" },
  ]);
  expect(agentProgressSummary(agents)).toBe("子任务 · 1 进行中 · 1 已完成");
  expect(agentProgressSummary([])).toBeUndefined();
});
