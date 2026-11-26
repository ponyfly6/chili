import { expect, test } from "bun:test";
import { approvalValidityText } from "./approval.js";

test("the card's validity line reads once, without repeating the session option", () => {
  expect(approvalValidityText({ background: false, options: ["allow_once", "allow_session", "deny", "deny_with_feedback"] }))
    .toBe("仅本次：这次调用及其子进程；选「本会话…」：本会话内完全相同的命令和权限不再询问");
  expect(approvalValidityText({ background: true, options: ["allow_once", "deny"] })).toBe("仅本次：这个后台进程树，进程结束即失效");
  expect(approvalValidityText({ background: false, options: ["allow_once", "allow_session", "allow_always", "deny"] }))
    .toBe("仅本次：这次调用及其子进程；选「本会话…」：本会话内此工具不再询问");
});
