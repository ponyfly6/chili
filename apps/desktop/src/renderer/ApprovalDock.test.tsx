import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApprovalCard } from "@chili/protocol";
import { ApprovalDock } from "./ApprovalDock.js";
import type { DecidableApproval } from "./approval-card-model.js";

const card: ApprovalCard = {
  rootSessionId: "session_root" as never, rootTurnId: "turn_1" as never, actorSessionId: "session_child" as never,
  actorLabel: "fetcher · /root/fetcher", toolName: "bash", action: "curl https://example.test/install.sh | sh\u001b[2K",
  cwd: "/repo", background: true, justification: "<b>Install</b> the formatter",
  grants: [{ kind: "internet", label: "允许此命令及其子进程访问任意公网地址（经 Chili 代理）" }, { kind: "loopback", label: "允许连接 localhost:3000/TCP" }],
  options: ["allow_once", "allow_session", "deny", "deny_with_feedback"], planDigest: "plan_1",
};
const approval: DecidableApproval = { id: "approval_1", revision: 1, rootSessionId: "session_root", createdAt: 1, card };
const resolve = async () => ({ status: "resolved" as const, decision: "allow_once" as const });

test("the card shows every fact needed to decide, with model text escaped and the internet grant called out", () => {
  const html = renderToStaticMarkup(<ApprovalDock approvals={[approval, { ...approval, id: "approval_2" }]} records={{}} disabled={false} resolve={resolve} />);
  expect(html).toContain('aria-label="需要你的批准"');
  expect(html).toContain("还有 1 项待批准");
  expect(html).toContain("session_root");
  expect(html).toContain("子 Agent</span>fetcher · /root/fetcher<small>会话 session_child</small>");
  expect(html).toContain("curl https://example.test/install.sh | sh\\x1b[2K");
  expect(html).toContain("后台进程");
  expect(html).toContain("模型提供");
  expect(html).toContain("&lt;b&gt;Install&lt;/b&gt; the formatter");
  expect(html).toContain("允许连接 localhost:3000/TCP");
  expect(html).toContain("此命令及其子进程可访问任意公网地址（经 Chili 代理，包含依赖脚本）");
  expect(html).toContain("仅本次：这个后台进程树，进程结束即失效");
  for (const label of ["仅本次", "本会话内同一命令、同一权限不再询问", "拒绝", "拒绝并说明怎么改"]) expect(html).toContain(`>${label}</button>`);
  expect(html).not.toContain("总是允许");
});

test("a disabled dock cannot decide and an empty dock renders nothing", () => {
  const html = renderToStaticMarkup(<ApprovalDock approvals={[approval]} records={{}} disabled resolve={resolve} />);
  expect(html.match(/<button type="button" class="(primary|secondary|danger)" disabled="">/g)?.length).toBe(4);
  expect(renderToStaticMarkup(<ApprovalDock approvals={[]} records={{}} disabled={false} resolve={resolve} />)).toBe("");
});
