import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseChiliEvent, type SessionId, type TurnId } from "@chili/protocol";
import { SqliteEventStore } from "@chili/store";
import { createCodeModeTool, createToolSearchTool, InMemoryToolRegistry, ToolExecutor, type ToolAccessPolicy } from "@chili/tools";
import type { ModelRouter, ModelStreamEvent, ModelStreamInput } from "./runtime.js";
import { SingleAgentRuntime } from "./single-agent-runtime.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), "chili-tool-discovery-"));
  const path = join(cwd, "events.sqlite");
  let store = new SqliteEventStore(path);
  cleanup.push(async () => { store.close(); await rm(cwd, { recursive: true, force: true }); });
  const registry = new InMemoryToolRegistry();
  let calls: Array<{ name: string; input: unknown }> = [];
  const captured: ModelStreamInput[] = [];
  const executed: string[] = [];
  let policy: ToolAccessPolicy | undefined;
  let required: string[] = [];
  let duringExposure: (() => void) | undefined;
  const eagerTools = ["read", "code_mode", "tool_search"];
  const resolver = { resolve: () => policy };
  for (const name of ["read", "lookup", "followup", "native_only"]) registry.register({
    name, aliases: name === "lookup" ? ["legacy_lookup"] : [], description: `Inspect ${name} records.`,
    risk: "read", codeMode: name !== "native_only", resourcePolicy: "internal",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Exact record identifier" } } },
    outputSchema: { type: "object", properties: { found: { type: "boolean" } } },
    resources: () => false,
    async execute() { executed.push(name); return { title: name, output: "ok", structuredData: { found: true } }; },
  });
  registry.register(createCodeModeTool());
  registry.register(createToolSearchTool(registry, { groups: [["lookup", "followup"]] }));
  const model: ModelRouter = {
    async *stream(input): AsyncIterable<ModelStreamEvent> {
      captured.push(input);
      const next = calls;
      calls = [];
      for (const call of next) yield { type: "tool_call", ...call };
      if (!next.length) yield { type: "text_delta", text: "Summary of the completed inspection." };
      yield { type: "finish", reason: next.length ? "tool_use" : "stop" };
    },
  };
  const makeRuntime = () => new SingleAgentRuntime({
    store, model, toolRegistry: registry, toolPolicyResolver: resolver,
    toolExposure: { eagerTools, requiredTools: async () => { duringExposure?.(); return required; } },
    toolExecutor: new ToolExecutor({ registry, events: { publish: (event) => store.append(event) },
      gate: { review: async () => ({ decision: "allow" }) }, policyResolver: resolver }),
  });
  let runtime = makeRuntime();
  const sessionId = await runtime.createSession({ cwd });
  const run = async (next: typeof calls = [], session: SessionId = sessionId) => {
    calls = next;
    return runtime.runTurn({ sessionId: session, cwd });
  };
  return {
    registry, captured, executed, sessionId, run,
    get store() { return store; },
    get runtime() { return runtime; },
    names: () => captured.at(-1)!.tools.map((tool) => tool.name),
    policy: (value: ToolAccessPolicy) => { policy = value; },
    required: (value: string[]) => { required = value; },
    eager: (value: string[]) => { eagerTools.splice(0, eagerTools.length, ...value); },
    duringExposure: (callback: () => void) => { duringExposure = callback; },
    restart() { store.close(); store = new SqliteEventStore(path); runtime = makeRuntime(); },
    newSession: () => runtime.createSession({ cwd }),
  };
}

test("search loads exact aliases and related controls durably across compaction and restart, scoped to the session", async () => {
  const f = await fixture();
  await f.run();
  expect(f.names()).toEqual(["read", "code_mode", "tool_search"]);
  await f.run([{ name: "tool_search", input: { query: "select:legacy_lookup" } }]);
  expect(f.names()).not.toContain("lookup");
  const events = await f.store.events({ sessionId: f.sessionId, type: "session.tools_loaded" });
  expect(events).toHaveLength(1);
  expect(parseChiliEvent(events[0]).payload).toMatchObject({ names: ["followup", "lookup"] });
  expect(() => parseChiliEvent({ ...events[0], sessionId: "another-session" })).toThrow("must match");
  await f.run([{ name: "lookup", input: {} }]);
  expect(f.names()).toContain("followup");
  expect(f.executed).toEqual(["lookup"]);
  expect((await f.runtime.compactContext({ sessionId: f.sessionId })).status).toBe("completed");
  f.restart();
  await f.run();
  expect(f.names()).toContain("lookup");
  await f.run([], await f.newSession());
  expect(f.names()).not.toContain("lookup");
});

test("newly required and searched definitions append to the exact model prefix across restarts", async () => {
  const f = await fixture();
  f.required(["native_only"]);
  await f.run([{ name: "tool_search", input: { query: "select:lookup" } }]);
  const first = f.captured.at(-1)!.tools;
  expect(first.map((tool) => tool.name)).toEqual(["read", "code_mode", "tool_search", "native_only"]);

  f.restart();
  await f.run();
  const second = f.captured.at(-1)!.tools;
  expect(second.slice(0, first.length)).toEqual(first);
  expect(second.slice(first.length).map((tool) => tool.name)).toEqual(["followup", "lookup"]);

  f.registry.register({ ...f.registry.get("read")!, name: "aaa_new_control" });
  f.required(["aaa_new_control", "native_only"]);
  await f.run();
  expect(f.captured.at(-1)!.tools.slice(0, -1)).toEqual(second);
  expect(f.names().at(-1)).toBe("aaa_new_control");
  f.required([]);
  await f.run();
  expect(f.names()).toEqual(["read", "code_mode", "tool_search", "followup", "lookup"]);
});

test("unloaded direct calls and same-turn guessed calls cannot execute, including aliases", async () => {
  const f = await fixture();
  await f.run([
    { name: "tool_search", input: { query: "select:lookup" } },
    { name: "legacy_lookup", input: {} },
  ]);
  expect(f.executed).toEqual([]);
  const parts = (await f.store.messages(f.sessionId)).flatMap((message) => message.parts);
  expect(parts.some((part) => part.type === "tool_result" && part.error?.includes("not loaded for direct calls"))).toBe(true);
  await f.run([{ name: "legacy_lookup", input: {} }]);
  expect(f.executed).toEqual(["lookup"]);
});

test("code mode calls deferred tools without search and inspects full schemas without loading direct definitions", async () => {
  const f = await fixture();
  await f.run([{ name: "code_mode", input: { code: `
    text((await tools.lookup({query: "known"})).structuredData);
    const contract = (await tools.tool_search({query: "select:legacy_lookup"})).structuredData;
    text(contract.tools[0].inputSchema.properties.query.description);
    text(contract.loaded);
    text(typeof tools.native_only);
  ` } }]);
  expect(f.executed).toEqual(["lookup"]);
  expect(await f.store.events({ sessionId: f.sessionId, type: "session.tools_loaded" })).toEqual([]);
  const parts = (await f.store.messages(f.sessionId)).flatMap((message) => message.parts);
  expect(parts.some((part) => part.type === "tool_result" && part.output.includes("Exact record identifier\n[]\nundefined"))).toBe(true);
  await f.run();
  expect(f.names()).not.toContain("lookup");
});

test("loaded and workflow-required tools remain filtered by current policy and catalog removal", async () => {
  const f = await fixture();
  await f.run([{ name: "tool_search", input: { query: "select:lookup" } }]);
  f.required(["native_only"]);
  f.policy({ deniedTools: ["lookup", "native_only"] });
  await f.run([{ name: "code_mode", input: { code: 'text(typeof tools.lookup); text((await tools.tool_search({query:"select:lookup"})).structuredData.tools);' } }]);
  expect(f.names()).not.toContain("lookup");
  expect(f.names()).not.toContain("native_only");
  expect(f.executed).toEqual([]);
  f.registry.unregister("followup");
  await f.run();
  expect(f.names()).not.toContain("followup");
});

test("workflow controls are visible without search history and require no synthetic activation event", async () => {
  const f = await fixture();
  f.required(["followup"]);
  await f.run([{ name: "followup", input: {} }]);
  expect(f.executed).toEqual(["followup"]);
  expect(await f.store.events({ type: "session.tools_loaded" })).toEqual([]);
});

test("a catalog change during asynchronous exposure resolution invalidates the captured model definitions", async () => {
  const f = await fixture();
  f.duringExposure(() => {
    f.registry.register({ ...f.registry.get("read")!, description: "Replacement read contract" }, { replace: true });
  });
  await f.run([{ name: "read", input: {} }]);
  expect(f.executed).toEqual([]);
  const parts = (await f.store.messages(f.sessionId)).flatMap((message) => message.parts);
  expect(parts.some((part) => part.type === "tool_result" && part.error?.includes("Tool catalog changed"))).toBe(true);
});

test("a loaded definition appends to the request the model already saw", async () => {
  const f = await fixture();
  await f.run();
  const before = f.captured.at(-1)!.tools.map((tool) => tool.name);
  expect(before).toEqual(["read", "code_mode", "tool_search"]);

  await f.run([{ name: "tool_search", input: { query: "select:lookup" } }]);
  await f.run();
  const after = f.captured.at(-1)!.tools.map((tool) => tool.name);
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.slice(before.length)).toEqual(["followup", "lookup"]);

  f.restart();
  await f.run();
  const restarted = f.captured.at(-1)!.tools.map((tool) => tool.name);
  expect(restarted.slice(0, before.length)).toEqual(before);
  expect(restarted.slice(before.length)).toEqual(["followup", "lookup"]);
});

test("a definition that becomes eager later appends instead of jumping ahead of the tools the model already saw", async () => {
  const f = await fixture();
  await f.run();
  const before = f.captured.at(-1)!.tools.map((tool) => tool.name);
  expect(before).toEqual(["read", "code_mode", "tool_search"]);

  f.registry.register({ ...f.registry.get("read")!, name: "aaa_early_control" });
  f.eager(["aaa_early_control", "read", "code_mode", "tool_search"]);
  await f.run();
  const after = f.captured.at(-1)!.tools.map((tool) => tool.name);
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.at(-1)).toBe("aaa_early_control");
});

test("declarations replay schema revisions and visibility changes without rewriting earlier definitions", async () => {
  const f = await fixture();
  f.eager([]);
  await f.run(); // An empty baseline is a real baseline.
  f.required(["lookup"]);
  await f.run([{ name: "legacy_lookup", input: {} }]);
  const original = f.captured.at(-1)!.toolDeclarations!;
  expect(original.baseline).toEqual([]);
  expect(original.additions).toHaveLength(1);
  const definition = f.registry.get("lookup")!;
  f.registry.register({ ...definition, description: "Changed lookup", inputSchema: { type: "object",
    properties: { id: { type: "number" } } } }, { replace: true });
  f.restart();
  await f.run();
  const revised = f.captured.at(-1)!.toolDeclarations!;
  expect(revised.additions[0]).toEqual(original.additions[0]!);
  expect(revised.additions[1]).toMatchObject({ tools: [{ name: "lookup", description: "Changed lookup" }] });
  expect(revised.additions[1]!.messageIndex).toBeGreaterThan(revised.additions[0]!.messageIndex);
  expect(f.names()).toEqual(["lookup"]);
  f.required([]);
  await f.run([{ name: "legacy_lookup", input: {} }]);
  expect(f.names()).toEqual([]);
  expect(f.captured.at(-1)!.toolDeclarations).toEqual(revised);
  expect(f.executed).toEqual(["lookup"]);
  f.restart();
  f.required(["lookup"]);
  await f.run([{ name: "lookup", input: {} }]);
  expect(f.captured.at(-1)!.toolDeclarations!.additions.map((entry) => entry.tools[0]!.description))
    .toEqual([definition.description, "Changed lookup", "Changed lookup"]);
  expect(f.executed).toEqual(["lookup", "lookup"]);
});

test("compaction starts a durable baseline of the still-visible tools in discovery order", async () => {
  const f = await fixture();
  await f.run([{ name: "tool_search", input: { query: "select:lookup" } }]);
  await f.run([{ name: "lookup", input: {} }]);
  const before = f.captured.at(-1)!.toolDeclarations!;
  expect(before.baseline.map((tool) => tool.name)).toEqual(["read", "code_mode", "tool_search"]);
  expect(before.additions[0]?.tools.map((tool) => tool.name)).toEqual(["followup", "lookup"]);
  f.policy({ deniedTools: ["read"] });
  expect((await f.runtime.compactContext({ sessionId: f.sessionId })).status).toBe("completed");
  f.restart(); // Including a process exit between compaction and the first task request.
  await f.run([{ name: "lookup", input: {} }]);
  const after = f.captured.at(-1)!.toolDeclarations!;
  expect(after.additions).toEqual([]);
  expect(after.baseline.map((tool) => tool.name)).toEqual(["code_mode", "tool_search", "followup", "lookup"]);
  expect(f.names()).toEqual(after.baseline.map((tool) => tool.name));
  f.restart();
  await f.run([{ name: "lookup", input: {} }]);
  expect(f.captured.at(-1)!.toolDeclarations).toEqual(after);
  expect(f.executed).toEqual(["lookup", "lookup", "lookup"]);
});

test("names-only sessions keep their reserved positions when establishing the first snapshot", async () => {
  const f = await fixture();
  const legacy = parseChiliEvent({ id: "event_legacy_order", time: 1, sessionId: f.sessionId,
    type: "session.tool_order_changed", payload: { sessionId: f.sessionId, names: ["code_mode", "lookup", "read"] } });
  await f.store.append(legacy);
  await f.run([{ name: "tool_search", input: { query: "select:lookup" } }]);
  expect(f.captured.at(-1)!.toolDeclarations?.baseline.map((tool) => tool.name)).toEqual(["code_mode", "read", "tool_search"]);
  await f.run();
  expect(f.names()).toEqual(["code_mode", "lookup", "read", "tool_search", "followup"]);
  expect(f.captured.at(-1)!.toolDeclarations?.additions[0]?.tools.map((tool) => tool.name)).toEqual(["lookup", "followup"]);
});

test("cancelled prompts leave their declarations between the same surviving history messages", async () => {
  const f = await fixture();
  await f.run();
  const turnId = "turn_cancelled_anchor" as TurnId;
  await f.runtime.appendUserMessage({ sessionId: f.sessionId, turnId, text: "Unanswered prompt" });
  f.required(["lookup"]);
  await f.run();
  expect(f.captured.at(-1)!.toolDeclarations?.additions[0]?.messageIndex).toBe(2);
  await f.store.append(parseChiliEvent({ id: "event_cancelled_anchor", time: 5, sessionId: f.sessionId,
    type: "turn.completed", payload: { turnId, status: "cancelled" } }));
  f.restart();
  await f.run();
  expect(f.captured.at(-1)!.toolDeclarations?.additions[0]?.messageIndex).toBe(1);
});
