import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentMessageView } from "./ConversationTimeline.js";
import { agentSenderName } from "./conversation-timeline-model.js";

test("agent messages read as collaboration from a named agent, not the person's own bubble", () => {
  const html = renderToStaticMarkup(<AgentMessageView sender="/root/engineering-health" text="[Agent /root/engineering-health] __probe__" pending inputId="input_1" />);
  expect(html).toContain("engineering-health");
  expect(html).toContain("发来消息");
  expect(html).toContain("等待读取");
  expect(html).toContain("__probe__");
  expect(html).not.toContain("[Agent ");
  expect(html).not.toContain("message-user");
  expect(html).not.toContain("撤回");
  expect(agentSenderName("/root")).toBe("主智能体");
  expect(agentSenderName("/root/research/reader")).toBe("reader");
});
