import { describe, expect, test } from "bun:test";
import type { RuntimeModelDescriptor } from "@chili/protocol";
import {
  composerSubmitMode, connectionLabel, modelChipLabel, modelConnectionChoices, needsFullAccessConfirmation, permissionProfileLabel, reasoningShortLabel, unregisteredModelNotice,
} from "./composer-controls-model.js";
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

  test("the chip adds speed only for the faster tier", () => {
    expect(modelChipLabel([astra], modelKey(astra), "high", undefined, "fast")).toBe("GPT-6.2 Astra · 高 · 快速");
    expect(modelChipLabel([astra], modelKey(astra), "", undefined, "standard")).toBe("GPT-6.2 Astra");
  });

  test("connection choices list every connected source of the selected model", () => {
    const viaApi = { provider: "codex-api", model: "gpt-6.2-astra", connectionLabel: "Third-party API" } as RuntimeModelDescriptor;
    const offline = { provider: "zai", model: "gpt-6.2-astra", available: false } as RuntimeModelDescriptor;
    const other = { provider: "openai", model: "gpt-6.2-sol" } as RuntimeModelDescriptor;
    const catalog = [astra, viaApi, offline, other];
    expect(modelConnectionChoices(catalog, modelKey(astra)).map((route) => route.provider)).toEqual(["openai", "codex-api"]);
    expect(modelConnectionChoices(catalog, modelKey(offline)).map((route) => route.provider)).toEqual(["openai", "codex-api", "zai"]);
    expect(modelConnectionChoices(catalog, modelKey(other))).toHaveLength(1);
    expect(connectionLabel(viaApi)).toBe("Third-party API");
    expect(connectionLabel({ provider: "local", model: "m" })).toBe("local");
  });

  test("permission profiles use the composer's plain-language names", () => {
    expect(permissionProfileLabel("request-approval")).toBe("请求批准");
    expect(permissionProfileLabel("auto-review")).toBe("帮我批准");
    expect(permissionProfileLabel("full-access")).toBe("完全访问");
  });

  test("only switching into full access asks for confirmation", () => {
    expect(needsFullAccessConfirmation("auto-review", "full-access")).toBe(true);
    expect(needsFullAccessConfirmation(undefined, "full-access")).toBe(true);
    expect(needsFullAccessConfirmation("full-access", "full-access")).toBe(false);
    expect(needsFullAccessConfirmation("full-access", "auto-review")).toBe(false);
  });

  test("unregistered models surface their conservative fallback cap and suggested replacement", () => {
    expect(unregisteredModelNotice({
      modelOrigin: "unregistered",
      modelSelection: { provider: "minimax", model: "MiniMax-M3.1-Flsh" },
      effectiveLimits: { requestMaxOutputTokens: 4096 },
      suggestedModel: { provider: "minimax", model: "MiniMax-M3.1-Flash" },
    })).toEqual({
      message: "当前模型 MiniMax-M3.1-Flsh 未收录在内置目录中，已按保守模式运行（单次输出上限 4096 tokens，仅支持文字）。",
      suggestedModel: { provider: "minimax", model: "MiniMax-M3.1-Flash" },
    });
    expect(unregisteredModelNotice({
      modelOrigin: "catalog",
      modelSelection: { provider: "minimax", model: "MiniMax-M3.1-Flash" },
    })).toBeUndefined();
    expect(unregisteredModelNotice(undefined)).toBeUndefined();
  });
});
