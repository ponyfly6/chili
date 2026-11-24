import { describe, expect, test } from "bun:test";
import type { RuntimeModelDescriptor } from "@chili/protocol";
import { composerSubmitMode, modelChipLabel, needsFullAccessConfirmation, permissionProfileLabel, reasoningShortLabel } from "./composer-controls-model.js";
import { modelKey } from "./task-console-model.js";

const astra = { provider: "openai", model: "gpt-6.2-astra", displayName: "GPT-6.2 Astra" } as RuntimeModelDescriptor;

describe("composer controls", () => {
  test("the primary button stops only while running with an empty draft", () => {
    expect(composerSubmitMode({ canStop: true, hasDraft: false })).toBe("stop");
    expect(composerSubmitMode({ canStop: true, hasDraft: true })).toBe("send");
    expect(composerSubmitMode({ canStop: false, hasDraft: false })).toBe("send");
  });

  test("the model chip names the model and its thinking depth", () => {
    expect(modelChipLabel([astra], modelKey(astra), "high")).toBe("GPT-6.2 Astra · 高");
    expect(modelChipLabel([astra], modelKey(astra), "")).toBe("GPT-6.2 Astra");
    expect(modelChipLabel([], modelKey({ provider: "local", model: "qwen-coder" }), "xhigh")).toBe("qwen-coder · 极高");
    expect(modelChipLabel([], "", "")).toBe("默认模型");
    expect(reasoningShortLabel("")).toBeUndefined();
  });

  test("permission profiles use the composer's plain-language names", () => {
    expect(permissionProfileLabel("auto-review")).toBe("自动审查");
    expect(permissionProfileLabel("full-access")).toBe("完全访问");
  });

  test("only switching into full access asks for confirmation", () => {
    expect(needsFullAccessConfirmation("auto-review", "full-access")).toBe(true);
    expect(needsFullAccessConfirmation(undefined, "full-access")).toBe(true);
    expect(needsFullAccessConfirmation("full-access", "full-access")).toBe(false);
    expect(needsFullAccessConfirmation("full-access", "auto-review")).toBe(false);
  });
});
