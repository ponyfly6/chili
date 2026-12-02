import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { HistoryTool } from "@chili/protocol";
import { loadAllCodeModeChildren, ToolHistory } from "./ConversationTimeline.js";
import type { ControlTransport } from "./transport.js";

const transport = {} as ControlTransport;

const failedCodeMode: HistoryTool = {
  id: "call_cm_1",
  name: "code_mode",
  status: "failed",
  startedAt: 1,
  updatedAt: 2,
  errorSummary: "Code mode script: TypeError: not a function\nTool calls (earlier effects are not undone): agent_wait (ok), agent_wait (ok)",
};

test("recovered procedural failures render quietly without a red badge or inline error paragraph", () => {
  const children: HistoryTool[] = [
    { id: "c1", name: "agent_wait", status: "completed", startedAt: 1, updatedAt: 2 },
  ];
  const html = renderToStaticMarkup(
    <ToolHistory
      transport={transport}
      sessionId="s"
      tool={failedCodeMode}
      failure={{ impact: "recovered" }}
      codeModeChildren={children}
    />,
  );
  expect(html).toContain("step-recovered");
  expect(html).toContain("等待子任务");
  expect(html).toContain(">已重试<");
  expect(html).toContain("step-status-recovered");
  expect(html).not.toContain("step-pill-failed");
  expect(html).not.toContain("未成功");
  expect(html).not.toContain("history-tool-error");
});

test("impactful failures stay prominent and explain unrolled-back consequences", () => {
  const html = renderToStaticMarkup(
    <ToolHistory
      transport={transport}
      sessionId="s"
      tool={failedCodeMode}
      failure={{ impact: "impactful", consequence: "这一步改了 2 个文件后失败，改动未撤销" }}
    />,
  );
  expect(html).toContain("step-failed");
  expect(html).toContain("step-pill-failed");
  expect(html).toContain("未成功");
  expect(html).toContain("history-tool-error");
  expect(html).toContain("这一步改了 2 个文件后失败，改动未撤销");
  expect(html).not.toContain("出错，已重试");
});

test("loadAllCodeModeChildren follows nextAfterToolId cursors beyond 50 child tools", async () => {
  const cursors: Array<string | undefined> = [];
  const fetchPage: NonNullable<ControlTransport["historyTools"]> = async ({ afterToolId }) => {
    cursors.push(afterToolId);
    if (!afterToolId) {
      return {
        sessionId: "s",
        parentCallId: "cm",
        tools: [{ id: "t50", name: "read", status: "completed", readOnly: true, startedAt: 1, updatedAt: 2 }],
        nextAfterToolId: "t50",
      };
    }
    return {
      sessionId: "s",
      parentCallId: "cm",
      tools: [{ id: "t51", name: "edit", status: "completed", readOnly: false, subject: "src/app.ts", startedAt: 3, updatedAt: 4 }],
    };
  };
  const all = await loadAllCodeModeChildren(fetchPage, { sessionId: "s", parentCallId: "cm" });
  expect(cursors).toEqual([undefined, "t50"]);
  expect(all.map((item) => item.id)).toEqual(["t50", "t51"]);
});
