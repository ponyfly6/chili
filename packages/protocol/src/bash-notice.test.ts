import { expect, test } from "bun:test";
import { bashDisabledNoticeText, FULL_ACCESS_CONFIRMATION_TEXT } from "./runtime.js";

test("restricted modes without a sandbox backend say Bash is off; Full Access never does", () => {
  const off = { backend: "macos-seatbelt", available: false, disabledReason: "probe failed" };
  expect(bashDisabledNoticeText(off, "request-approval")).toBe("Bash 已停用：probe failed，可切换到完全访问");
  expect(bashDisabledNoticeText(off, "auto-review")).toContain("Bash 已停用");
  expect(bashDisabledNoticeText(off, "full-access")).toBeUndefined();
  expect(bashDisabledNoticeText({ backend: "macos-seatbelt", available: true }, "auto-review")).toBeUndefined();
});

test("the Full Access confirmation states what the three-mode model turns off", () => {
  expect(FULL_ACCESS_CONFIRMATION_TEXT).toContain("关闭沙箱、硬禁令和所有审批");
  expect(FULL_ACCESS_CONFIRMATION_TEXT).toContain("按当前用户的系统权限直接执行");
  expect(FULL_ACCESS_CONFIRMATION_TEXT).not.toContain("独立模型");
});
