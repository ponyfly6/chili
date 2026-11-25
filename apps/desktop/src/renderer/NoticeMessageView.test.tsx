import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { NoticeMessageView } from "./ConversationTimeline.js";
import { noticeDisplay } from "./conversation-timeline-model.js";

const processText = "Background process process_dev (bun test) exited with code 1 after 4200 ms.\nUnread output:\n1 fail";

test("background work notices read as one compact row, not the person's own message", () => {
  const html = renderToStaticMarkup(<NoticeMessageView notice={{ kind: "process", processId: "process_dev", status: "exited" }}
    text={processText} pending inputId="input_notice" />);
  expect(html).toContain("后台命令已结束");
  expect(html).toContain("bun test");
  expect(html).toContain("退出码 1 · 用时 4 秒");
  expect(html).toContain("is-failed");
  expect(html).toContain("等待读取");
  expect(html).toContain("<details class=\"runtime-notice-detail\"><summary>查看输出</summary><pre>1 fail</pre>");
  expect(html).not.toContain("Background process");
  expect(html).not.toContain("message-user");
  expect(html).not.toContain("撤回");
  expect(html).not.toContain("复制");
});

test("notice display names each process and agent outcome", () => {
  expect(noticeDisplay({ kind: "process", processId: "p", status: "exited" }, "Background process p (bun run build) exited with code 0 after 61000 ms."))
    .toEqual({ title: "后台命令已完成", subject: "bun run build", status: "用时 1 分 1 秒", failed: false });
  expect(noticeDisplay({ kind: "process", processId: "p", status: "exited" }, "Background process p (bun run dev) exited on signal SIGTERM after 500 ms."))
    .toMatchObject({ title: "后台命令被 SIGTERM 终止", failed: false });
  expect(noticeDisplay({ kind: "process", processId: "p", status: "failed" }, "Background process p (missing) failed after 3 ms.\nspawn ENOENT"))
    .toMatchObject({ title: "后台命令运行失败", failed: true, detail: { label: "查看输出", text: "spawn ENOENT", kind: "output" } });
  expect(noticeDisplay({ kind: "agent", agentId: "agent_1", inputId: "input_1", outcome: "completed" },
    "Agent /root/worker finished input input_1 (completed).\nFinal response:\nAll green."))
    .toEqual({ title: "子任务 worker 已完成", failed: false, detail: { label: "查看回复", text: "All green.", kind: "markdown" } });
  expect(noticeDisplay({ kind: "agent", agentId: "agent_1", inputId: "input_1", outcome: "failed" },
    "Agent /root/worker finished input input_1 (failed).\nIt left no final response."))
    .toEqual({ title: "子任务 worker 未成功", failed: true });
});
