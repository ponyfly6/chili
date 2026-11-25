import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createCliModel } from "../apps/cli/src/model.js";
import type { ModelRouter, ModelStreamEvent, ModelStreamInput } from "../packages/core/src/index.js";
import type { Message, MessageId, ModelUsage, PartId, SessionId, TimestampMs, TurnId } from "../packages/protocol/src/index.js";

// Opt-in, synthetic data only. No repository content, file, or tool output enters a request.
// Measures how many prompt tokens the provider serves from cache when a tool definition
// joins the request: inserted in the middle (registry order) versus appended (first visible order).
// Run: bun scripts/probe-tool-order-cache.ts --out .chili/tool-order-cache-probe
// Inspect locally without creating a provider: add --dry-run.
const DEFAULT_MODEL = "minimax/MiniMax-M3.1-Flash-Preview";
const sessionId = "session_tool_order_cache_probe" as SessionId;
const BASE_TOOL_COUNT = 12;
const TOOL_DESCRIPTION_SENTENCES = 12;

interface ProbeRequest {
  label: string;
  tools: ProbeTool[];
  usage?: ModelUsage;
  outputText?: string;
  error?: string;
}
function textMessage(id: string, text: string): Message {
  const messageId = `msg_${id}` as MessageId;
  return {
    id: messageId,
    sessionId,
    role: "user",
    createdAt: 1 as TimestampMs,
    parts: [{ id: `part_${id}` as PartId, messageId, sessionId, type: "text", text }],
  };
}

function toolDescription(name: string): string {
  const sentences = [
    `Inspect ${name} records and return the matching identifiers.`,
    `The ${name} contract accepts an exact query string and never performs writes.`,
    `Results are ordered by identifier and truncated to the requested limit.`,
    `Call ${name} only when the task mentions the records it owns.`,
    `A missing ${name} record is reported as found=false instead of an error.`,
    `The ${name} schema rejects unknown properties.`,
    `Large ${name} payloads are summarized before they reach the model.`,
    `Each ${name} call is independent and safe to repeat.`,
    `The ${name} source is refreshed once per turn.`,
    `Never invent ${name} identifiers that the tool did not return.`,
    `The ${name} output is JSON with a found flag and a records array.`,
    `Prefer one ${name} call with a precise query over several broad calls.`,
  ];
  return sentences.slice(0, TOOL_DESCRIPTION_SENTENCES).join(" ");
}

// The provider only reads name, description, and inputSchema from a tool.
type ProbeTool = Omit<ModelStreamInput["tools"][number], "execute">;

function baseTools(): ProbeTool[] {
  return Array.from({ length: BASE_TOOL_COUNT }, (_unused, index) => ({
    name: `tool_${String(index).padStart(2, "0")}_control`,
    description: toolDescription(`tool_${String(index).padStart(2, "0")}_control`),
    risk: "read" as const,
    inputSchema: {
      type: "object" as const,
      properties: { query: { type: "string" as const, description: "Exact record identifier" } },
      required: ["query"],
    },
  }));
}

function addedTool(): ProbeTool {
  return {
    name: "tool_05b_added_control",
    description: toolDescription("tool_05b_added_control"),
    risk: "read" as const,
    inputSchema: {
      type: "object" as const,
      properties: { query: { type: "string" as const, description: "Exact record identifier" } },
      required: ["query"],
    },
  };
}

/** Old behavior: the registry list is alphabetical, so the new definition lands in the middle. */
function insertedInTheMiddle(tools: ProbeTool[]): ProbeTool[] {
  const index = tools.findIndex((tool) => tool.name > "tool_05b_added_control");
  const at = index === -1 ? tools.length : index;
  return [...tools.slice(0, at), addedTool(), ...tools.slice(at)];
}

/** New behavior: the definition appends in the order it first became visible. */
function appendedAtTheEnd(tools: ProbeTool[]): ProbeTool[] {
  return [...tools, addedTool()];
}

async function ask(model: ModelRouter, label: string, tools: ProbeTool[], nonce: string): Promise<ProbeRequest> {
  const record: ProbeRequest = { label, tools };
  const input: ModelStreamInput = {
    sessionId,
    turnId: `turn_${nonce}` as TurnId,
    purpose: "task",
    system: ["Answer with the single word ok. Never call a tool."],
    messages: [textMessage(nonce, `Reply with ok. Session marker: ${nonce}`)],
    tools: tools as ModelStreamInput["tools"],
    maxTokens: 64,
    requestTimeoutMs: 600_000,
  };
  let text = "";
  try {
    for await (const event of model.stream(input)) {
      if (event.type === "text_delta") text += event.text;
      if ((event.type === "metadata" || event.type === "finish") && event.usage) record.usage = event.usage;
      if (event.type === "error") throw event.error;
    }
  } catch (error) {
    record.error = error instanceof Error ? error.message : String(error);
  }
  record.outputText = text;
  return record;
}

function safeUsage(usage: ModelUsage | undefined): Record<string, number> {
  if (!usage) return {};
  return Object.fromEntries(Object.entries(usage).filter(([, value]) => typeof value === "number"));
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      model: { type: "string", default: DEFAULT_MODEL },
      out: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log("Usage: bun scripts/probe-tool-order-cache.ts [--model provider/model] [--out directory] [--dry-run]\nCompares prompt-cache hits for a tool definition inserted in the middle of the tool block versus appended to the end.");
    return;
  }
  const base = baseTools();
  const variants = [
    { label: "inserted_in_the_middle", build: insertedInTheMiddle },
    { label: "appended_at_the_end", build: appendedAtTheEnd },
  ];
  if (values["dry-run"]) {
    for (const variant of variants) {
      console.log(JSON.stringify({ label: `${variant.label}_warm`, tools: base.map((tool) => tool.name) }));
      console.log(JSON.stringify({ label: variant.label, tools: variant.build(base).map((tool) => tool.name) }));
    }
    return;
  }

  const model = await createCliModel(values.model, { maxTokens: 64 });
  const requests: ProbeRequest[] = [];
  // Each variant warms its own cache lineage with a unique nonce so the two
  // measurements never share a cached prefix.
  for (const variant of variants) {
    const nonce = randomUUID();
    requests.push(await ask(model, `${variant.label}_warm`, base, nonce));
    requests.push(await ask(model, variant.label, variant.build(base), nonce));
  }

  const out = resolve(values.out ?? `.chili/tool-order-cache-probe-${Date.now()}`);
  await mkdir(out, { recursive: true });
  const summary: {
    model: string;
    syntheticOnly: boolean;
    startedAt: string;
    requests: Array<{ label: string; toolCount: number; toolNames: string[]; usage: Record<string, number>; error?: string }>;
    comparison?: Record<string, number>;
  } = {
    model: values.model,
    syntheticOnly: true,
    startedAt: new Date().toISOString(),
    requests: requests.map((request) => ({
      label: request.label,
      toolCount: request.tools.length,
      toolNames: request.tools.map((tool) => tool.name),
      usage: safeUsage(request.usage),
      error: request.error,
    })),
  };
  await writeFile(resolve(out, "report.json"), `${JSON.stringify(summary, null, 2)}\n`);
  for (const request of requests) {
    const usage = safeUsage(request.usage);
    console.log(
      `${request.label}: tools=${request.tools.length} input=${usage.inputTokens ?? 0} cacheRead=${usage.cacheReadInputTokens ?? 0} cacheWrite=${usage.cacheCreationInputTokens ?? 0} output=${usage.outputTokens ?? 0}${request.error ? ` error=${request.error}` : ""}`,
    );
  }
  const inserted = requests.find((request) => request.label === "inserted_in_the_middle")!;
  const appended = requests.find((request) => request.label === "appended_at_the_end")!;
  const insertedHit = inserted.usage?.cacheReadInputTokens ?? 0;
  const appendedHit = appended.usage?.cacheReadInputTokens ?? 0;
  const insertedUncached = inserted.usage?.inputTokens ?? 0;
  const appendedUncached = appended.usage?.inputTokens ?? 0;
  summary.comparison = {
    cacheReadInserted: insertedHit,
    cacheReadAppended: appendedHit,
    cacheReadDelta: appendedHit - insertedHit,
    uncachedInserted: insertedUncached,
    uncachedAppended: appendedUncached,
    uncachedDelta: insertedUncached - appendedUncached,
  };
  await writeFile(resolve(out, "report.json"), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`cache hit delta (appended - inserted): ${appendedHit - insertedHit} tokens`);
  console.log(`uncached delta (inserted - appended): ${insertedUncached - appendedUncached} tokens`);
  console.log(`report -> ${resolve(out, "report.json")}`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(`Tool order cache probe failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
