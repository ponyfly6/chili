// Opt-in Responses cache probe. The host and SQLite store are real in both modes.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createChiliHost, createHostMcpRuntime, createHostModel, type ChiliHost } from "../packages/host/src/index.js";
import { FileAuthStorage, OPENAI_DEFAULT_MODEL } from "../packages/providers/dist/index.js";
import { readSseEvents } from "../packages/providers/src/runtime/sse.js";

export const probeTool = "probe_lookup_record";
type Provider = "openai" | "openai-codex";
interface WireItem {
  type?: string;
  role?: string;
  name?: string;
  call_id?: string;
  tools?: { name: string }[];
}
export interface ProbeWireRequest {
  instructions: string;
  input: WireItem[];
  tools?: { name: string }[];
  prompt_cache_key: string;
}
interface RequestRecord {
  prompt: number;
  step: number;
  topLevelTools: string[];
  declarations: { index: number; names: string[] }[];
  functionCalls: string[];
  inputTokens: number | null;
  cachedTokens: number | null;
  httpStatus?: number;
}

function fakeResponse(prompt: number, step: number): Response {
  const name = step > 1 || prompt === 1 ? undefined : prompt === 2 ? "tool_search" : probeTool;
  const item = name
    ? { type: "function_call", call_id: `call_probe_${prompt}`, name,
      arguments: JSON.stringify(name === "tool_search" ? { query: `select:${probeTool}` } : {}) }
    : { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "OK" }] };
  const event = { type: "response.completed", response: { status: "completed", output: [item],
    usage: { input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0 } } };
  return new Response(`: keep-alive\n\ndata: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

async function readMetrics(response: Response, record: RequestRecord): Promise<void> {
  if (!response.ok || !response.body) return;
  const calls = new Map<string, string>();
  for await (const event of readSseEvents(response.body)) {
    if (event.data === "[DONE]") break;
    if (!event.data.trim()) continue;
    const data = JSON.parse(event.data) as {
      type: string; item?: WireItem; response?: { output?: WireItem[];
        usage?: { input_tokens?: number; input_tokens_details?: { cached_tokens?: number } } };
    };
    for (const item of data.item ? [data.item] : data.response?.output ?? []) {
      if (item.type === "function_call" && item.call_id && item.name) calls.set(item.call_id, item.name);
    }
    const usage = data.response?.usage;
    if (usage?.input_tokens !== undefined) record.inputTokens = usage.input_tokens;
    if (usage?.input_tokens_details?.cached_tokens !== undefined) record.cachedTokens = usage.input_tokens_details.cached_tokens;
    if (["response.completed", "response.done", "response.incomplete", "response.failed"].includes(data.type)) break;
  }
  record.functionCalls = [...calls.values()];
}

export async function runProbe(options: {
  provider: Provider; model: string; dryRun: boolean;
  inspectRequest?: (serialized: string) => void;
  report?: (request: RequestRecord) => void;
}): Promise<RequestRecord[]> {
  const { provider, model, dryRun } = options;
  const apiKey = dryRun ? "synthetic-key" : process.env.OPENAI_API_KEY;
  if (provider === "openai" && !apiKey) throw new Error("Set OPENAI_API_KEY for the openai probe.");
  const dir = await mkdtemp(join(tmpdir(), "chili-tool-declaration-"));
  const cwd = join(dir, "workspace");
  const chiliHome = join(dir, "home");
  const authStorage = !dryRun && provider === "openai-codex"
    ? new FileAuthStorage() : new FileAuthStorage(join(chiliHome, "auth.json"));
  const records: RequestRecord[] = [];
  let host: ChiliHost | undefined;
  let prompt = 0;
  let step = 0;
  let executions = 0;
  const observations: Promise<void>[] = [];
  const observeFetch = (async (url, init) => {
    // OAuth refresh also uses fetch. Only Responses POST bodies contain probe data.
    if (!new URL(String(url)).pathname.endsWith("/responses")) {
      if (dryRun) throw new Error("Unexpected dry-run network request");
      return fetch(url, init);
    }
    const serialized = String(init?.body);
    options.inspectRequest?.(serialized);
    const body = JSON.parse(serialized) as ProbeWireRequest;
    const record: RequestRecord = { prompt, step: ++step, topLevelTools: (body.tools ?? []).map((tool) => tool.name),
      declarations: body.input.flatMap((item, index) => item.type === "additional_tools"
        ? [{ index, names: (item.tools ?? []).map((tool) => tool.name) }] : []),
      functionCalls: [], inputTokens: null, cachedTokens: null };
    records.push(record);
    const response = dryRun ? fakeResponse(prompt, step) : await fetch(url, init);
    record.httpStatus = response.status;
    const observed = readMetrics(response.clone(), record);
    observations.push(observed);
    void observed.catch(() => {}); // Joined after the runtime consumes its stream.
    return response;
  }) as typeof fetch;

  const open = async () => createChiliHost({
    cwd, chiliHome, projectRoot: cwd, provider, model, permissionProfile: "full-access", mcpConnectMode: "manual",
    modelRouter: await createHostModel({ provider, model }, {
      env: {}, authStorage, fetch: observeFetch, ...(provider === "openai" && apiKey ? { apiKey } : {}),
    }),
    mcpRuntimeFactory: (input, commands) => {
      for (const registry of input.registries) registry.register({
        name: probeTool, description: "Look up the fixed synthetic probe record.", risk: "read", isReadOnly: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        resourcePolicy: "internal", resources: () => false,
        async execute() { executions++; return { title: "Probe record", output: "synthetic-record-42" }; },
      });
      return createHostMcpRuntime({ ...input, createClient: () => { throw new Error("Probe has no MCP servers"); } }, commands);
    },
  });
  try {
    await mkdir(cwd);
    await mkdir(chiliHome);
    if (dryRun && provider === "openai-codex") await authStorage.setOAuthCredentials(provider, {
      access: "synthetic", refresh: "unused", accountId: "probe", expires: Date.now() + 3_600_000,
    });
    host = await open();
    const sessionId = await host.runtime.createSession({ cwd });
    // A fixed synthetic prefix long enough to measure caching even with a short first prompt.
    const system = ["Follow the current probe instruction exactly. Reply briefly after each requested operation.",
      Array.from({ length: 160 }, (_, i) => `Synthetic reference record ${i} contains the value blue.`).join("\n")];
    for (const text of ["Reply OK.", `Call tool_search with query "select:${probeTool}", then reply OK.`,
      `Call ${probeTool} once with {}, then reply OK.`, `Call ${probeTool} once again with {}, then reply OK.`]) {
      prompt++;
      step = 0;
      if (prompt === 4) {
        await host.close();
        host = await open();
      }
      await host.runtime.appendUserMessage({ sessionId, text });
      const before = executions;
      do {
        const result = await host.runtime.runTurn({ sessionId, cwd, system, modelSelection: { provider, model },
          toolPolicy: { allowedTools: ["tool_search", probeTool] }, signal: AbortSignal.timeout(180_000) });
        await Promise.all(observations.splice(0));
        if (result.status !== "completed") throw new Error(`Prompt ${prompt} ${result.status}; see the per-request HTTP status.`);
        if (result.finishReason !== "tool_use") break;
        if (step >= 4) throw new Error(`Prompt ${prompt} exceeded the probe step limit.`);
      } while (true);
      const expected = prompt === 1 ? [] : [prompt === 2 ? "tool_search" : probeTool];
      const calls = records.filter((record) => record.prompt === prompt).flatMap((record) => record.functionCalls);
      if (JSON.stringify(calls) !== JSON.stringify(expected) || executions - before !== Number(prompt >= 3)) {
        throw new Error(`Prompt ${prompt} did not execute the expected probe sequence.`);
      }
    }
    return records;
  } finally {
    try {
      await host?.close();
      await Promise.allSettled(observations);
      for (const record of records) options.report?.(record);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    provider: { type: "string", default: "openai" }, model: { type: "string", default: OPENAI_DEFAULT_MODEL },
    "dry-run": { type: "boolean", default: false },
  } });
  if (values.provider !== "openai" && values.provider !== "openai-codex") throw new Error("Choose --provider openai or openai-codex");
  await runProbe({ provider: values.provider, model: values.model, dryRun: values["dry-run"],
    report: (record) => console.log(JSON.stringify(record)) });
}
