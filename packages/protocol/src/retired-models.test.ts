import { expect, test } from "bun:test";
import { isRetiredModel } from "./retired-models.js";

test.each(["gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol"])("%s is retired only for OpenAI connections and bare references", (model) => {
  for (const provider of [undefined, "openai", "openai-codex", "codex-api"]) {
    expect(isRetiredModel(provider, model)).toBe(true);
    expect(isRetiredModel(provider, "gpt-6-luna")).toBe(false);
    expect(isRetiredModel(provider, "gpt-6.2-sol")).toBe(false);
    expect(isRetiredModel(provider, "gpt-6.2-astra")).toBe(false);
  }
  expect(isRetiredModel("custom", model)).toBe(false);
});
