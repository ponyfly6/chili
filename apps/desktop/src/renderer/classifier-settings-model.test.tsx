import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_CLASSIFIER_SETTINGS } from "@chili/protocol";
import { ClassifierSettings } from "./DesktopSettings.js";
import { CLASSIFIER_FAST_PATH_HINT, classifierReportCommand, formatClassifierThreshold } from "./classifier-settings-model.js";
import { bashDisabledNotice } from "./composer-controls-model.js";

test("classifier defaults are off, the fast path explains itself and the threshold is read-only", () => {
  const html = renderToStaticMarkup(<ClassifierSettings value={{ ...DEFAULT_CLASSIFIER_SETTINGS }} disabled={false} project="/work/my app" onChange={() => undefined} />);
  expect(html).toContain("仅在帮我批准档生效");
  expect(html).toContain("影子模式");
  expect(html).toContain(CLASSIFIER_FAST_PATH_HINT);
  expect(CLASSIFIER_FAST_PATH_HINT).toBe("开启后符合条件的低风险调用可免去完整审批；请先查看影子报告");
  expect(html).toMatch(/aria-label="启用风险分类器"(?![^>]*checked)/u);
  // The fast path cannot be switched on before the classifier itself.
  expect(html).toMatch(/aria-label="低风险快速通道"[^>]*disabled=""/u);
  expect(html).toContain('<output aria-label="低风险阈值">0.99</output>');
  expect(html).toContain(">查看影子报告</button>");
  expect(formatClassifierThreshold(0.995)).toBe("0.99");
});

test("the shadow report entry points at the project's own store", () => {
  expect(classifierReportCommand("/work/repo/")).toBe("bun run scripts/classifier-report.ts /work/repo/.chili/chili.sqlite");
  expect(classifierReportCommand("/work/my app's")).toBe("bun run scripts/classifier-report.ts '/work/my app'\\''s/.chili/chili.sqlite'");
});

test("restricted modes without a sandbox backend say Bash is off and point at full access", () => {
  const off = { backendCapabilities: { backend: "macos-seatbelt", available: false, disabledReason: "Seatbelt probe failed: launch" } };
  expect(bashDisabledNotice(off, "request-approval")).toBe("Bash 已停用：Seatbelt probe failed: launch，可切换到完全访问");
  expect(bashDisabledNotice(off, "auto-review")).toContain("可切换到完全访问");
  expect(bashDisabledNotice(off, "full-access")).toBeUndefined();
  expect(bashDisabledNotice({ backendCapabilities: { backend: "none", available: false } }, "auto-review"))
    .toBe("Bash 已停用：这台机器没有可用的沙箱后端，可切换到完全访问");
  expect(bashDisabledNotice({ backendCapabilities: { backend: "macos-seatbelt", available: true } }, "auto-review")).toBeUndefined();
  expect(bashDisabledNotice({}, "auto-review")).toBeUndefined();
});
