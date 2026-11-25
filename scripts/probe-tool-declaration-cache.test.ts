import { expect, test } from "bun:test";
import { probeTool, runProbe, type ProbeWireRequest } from "./probe-tool-declaration-cache.js";

for (const provider of ["openai", "openai-codex"] as const) {
  test(`${provider} dry-run preserves the serialized prefix when a fresh host reopens the store`, async () => {
    const wire: string[] = [];
    const records = await runProbe({ provider, model: "gpt-6.2-sol", dryRun: true,
      inspectRequest: (body) => wire.push(body) });
    const bodies = wire.map((body) => JSON.parse(body) as ProbeWireRequest);
    expect(records.map((entry) => entry.functionCalls)).toEqual([
      [], ["tool_search"], [], [probeTool], [], [probeTool], [],
    ]);
    expect(records.slice(0, 2).map((entry) => entry.declarations)).toEqual([[], []]);
    const discovery = bodies[2]!.input;
    expect(discovery.slice(-3)).toMatchObject([
      { type: "function_call", name: "tool_search" }, { type: "function_call_output" },
      { type: "additional_tools", role: "developer", tools: [{ type: "function", name: probeTool, strict: null }] },
    ]);
    const position = discovery.length - 1;
    for (const entry of records.slice(2)) expect(entry.declarations).toEqual([{ index: position, names: [probeTool] }]);
    expect(records.every((entry) => entry.cachedTokens === 0 && entry.inputTokens === 0)).toBe(true);
    expect(bodies[0]!.tools?.map((tool) => tool.name)).toEqual(["tool_search"]);
    expect(bodies[0]!.prompt_cache_key).toBeTruthy();
    for (const [index, body] of bodies.entries()) {
      expect(body.prompt_cache_key).toBe(bodies[0]!.prompt_cache_key);
      expect(body.instructions).toBe(bodies[0]!.instructions);
      expect(JSON.stringify(body.tools)).toBe(JSON.stringify(bodies[0]!.tools));
      if (index === 0) continue;
      // Compare the actual POST bytes through the preceding request's last input item.
      // This includes the first POST from the reopened host in prompt 4.
      const previous = wire[index - 1]!;
      const serializedInput = `"input":${JSON.stringify(bodies[index - 1]!.input)}`;
      const start = previous.indexOf(serializedInput);
      expect(start).toBeGreaterThanOrEqual(0);
      const prefix = previous.slice(0, start + serializedInput.length - 1);
      expect(wire[index]!.startsWith(prefix)).toBe(true);
    }
  });
}
