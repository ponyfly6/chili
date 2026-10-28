import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ContextCompactionService,
  compactedMessageView,
  compactionGroups,
  formatCompactionSourceMessages,
  type CompactionRequestSource,
  type ContextCompactionResult,
  type ModelRouter,
  type ModelStreamInput,
} from "../packages/core/src/index.js";
import type { Message, MessageId, ModelUsage, PartId, SessionId, TimestampMs, ToolCallId, TurnId } from "../packages/protocol/src/index.js";
import { createCliModel } from "../apps/cli/src/model.js";
import { probeFailureCategory } from "./probe-minimax.js";

// Opt-in, synthetic data only. No files, tools, or repository contents enter a request.
// Run: bun scripts/probe-context-minimax.ts --case all --out .chili/context-probe
// Inspect locally without creating a provider: add --dry-run.
const DEFAULT_MODEL = "minimax/MiniMax-M3.1-Flash-Preview";
const sessionId = "session_context_probe" as SessionId;
const focus = "Preserve the exact key=value evidence ledger, including random markers, read call_id/tool_name, the latest revision, current build_status and pending_action. Later updates supersede earlier values. Retain unchanged facts across handoffs. Discard repetitive synthetic padding.";
type CaseName = "fragmented" | "large";
type Facts = Record<string, string>;
type SafeUsage = Omit<ModelUsage, "raw">;
interface RequestRecord {
  purpose: string;
  elapsedMs: number;
  promptChars: number;
  outputText: string;
  model?: string;
  usage?: SafeUsage;
  finish?: string;
  error?: string;
}
interface RoundRecord {
  round: number;
  sourceChars: number;
  expected: Facts;
  requests: RequestRecord[];
  prepared: Array<Pick<CompactionRequestSource, "stage" | "batch" | "messageIds" | "fragment">>;
  elapsedMs?: number;
  summary?: string;
  compactionUsage?: SafeUsage;
  summaryHits?: Record<string, boolean>;
  qa?: { text: string; answers: unknown; hits: Record<string, boolean> };
  sourceCoverageComplete?: boolean;
  originalHistoryUnchanged?: boolean;
  historyHashBefore?: string;
  historyHashAfter?: string;
  passed?: boolean;
  error?: string;
}

function textMessage(id: string, text: string): Message {
  const messageId = `msg_${id}` as MessageId;
  return { id: messageId, sessionId, role: "user", createdAt: 1 as TimestampMs,
    parts: [{ id: `part_${id}` as PartId, messageId, sessionId, type: "text", text }] };
}

function readMessages(id: string, output: string): Message[] {
  const callId = `call_${id}` as ToolCallId;
  const call = textMessage(`${id}_call`, "");
  const result = textMessage(`${id}_result`, "");
  call.role = result.role = "assistant";
  call.parts = [{ id: `part_${id}_call` as PartId, messageId: call.id, sessionId,
    type: "tool_call", callId, toolName: "read", input: { path: "/synthetic/ledger.txt" }, status: "completed" }];
  result.parts = [{ id: `part_${id}_result` as PartId, messageId: result.id, sessionId,
    type: "tool_result", callId, output }];
  return [call, result];
}

function summaryMessage(id: string, result: ContextCompactionResult): Message {
  const message = textMessage(id, result.summary);
  message.parts.push({ id: `part_${id}_compaction` as PartId, messageId: message.id, sessionId,
    type: "compaction", boundaryMessageId: result.boundary.boundaryMessageId,
    reason: result.boundary.reason, summary: result.summary, sourceMessageIds: result.sourceMessageIds });
  return message;
}

function padding(chars: number): string {
  const line = "Synthetic padding: the local build log repeated an unremarkable observation.\n";
  return line.repeat(Math.ceil(chars / line.length)).slice(0, chars);
}

function ledger(facts: Facts): string {
  return Object.entries(facts).map(([key, value]) => `${key}=${value}`).join("\n");
}

function fixture(name: CaseName, seed: string): { messages: Message[]; expected: Facts } {
  const expected: Facts = {
    start_marker: `first_${seed}`, middle_marker: `middle_${randomUUID()}`,
    end_marker: `last_${randomUUID()}`, revision: `revision_a_${randomUUID()}`,
    build_status: `failed_E_BUILD_${randomUUID()}`, pending_action: `run_integration_${randomUUID()}`,
  };
  if (name === "fragmented") {
    const id = `read_${seed}`;
    expected.call_id = `call_${id}`;
    expected.tool_name = "read";
    const output = [
      "Synthetic coding task evidence. Retain this ledger across handoffs.",
      ledger({ start_marker: expected.start_marker!, call_id: expected.call_id, tool_name: "read" }),
      padding(80_000), "🙂", ledger({ middle_marker: expected.middle_marker!, revision: expected.revision! }),
      padding(80_000), ledger({ end_marker: expected.end_marker!, build_status: expected.build_status!, pending_action: expected.pending_action! }),
    ].join("\n");
    assert(output.length > 150_000 && output.length < 256 * 1024);
    return { messages: readMessages(id, output), expected };
  }
  const messages = Array.from({ length: 60 }, (_unused, index) => {
    const facts = index === 0 ? { start_marker: expected.start_marker!, revision: expected.revision! }
      : index === 30 ? { middle_marker: expected.middle_marker!, build_status: expected.build_status! }
      : index === 59 ? { end_marker: expected.end_marker!, pending_action: expected.pending_action! } : {};
    return textMessage(`${seed}_${index}`, `Synthetic observation ${index}.\n${ledger(facts)}\n${padding(50_000)}`);
  });
  return { messages, expected };
}

function safeUsage(usage: ModelUsage): SafeUsage {
  return Object.fromEntries(Object.entries(usage).filter(([key, value]) => key !== "raw" && typeof value === "number"));
}

function recordModel(base: ModelRouter, records: RequestRecord[]): ModelRouter {
  return {
    resolveRequestLimits: (input) => base.resolveRequestLimits?.(input),
    async *stream(input) {
      const started = Date.now();
      const record: RequestRecord = { purpose: input.purpose ?? "task", elapsedMs: 0, outputText: "",
        promptChars: JSON.stringify({ system: input.system, messages: input.messages }).length };
      records.push(record);
      try {
        for await (const event of base.stream({ ...input, requestTimeoutMs: 600_000 })) {
          if (event.type === "text_delta") record.outputText += event.text;
          if (event.type === "metadata" || event.type === "finish" || event.type === "error") {
            if (event.usage) record.usage = safeUsage(event.usage);
            if (event.type === "metadata" && event.model) record.model = event.model;
            if (event.type === "finish") record.finish = event.reason;
          }
          yield event;
        }
      } catch (error) {
        record.error = probeFailureCategory(error);
        throw error;
      } finally {
        record.elapsedMs = Date.now() - started;
      }
    },
  };
}

function requestSource(request: ModelStreamInput): string {
  const text = request.messages.flatMap((message) => message.parts.flatMap((part) => part.type === "text" ? [part.text] : [])).join("\n");
  const start = text.indexOf("<conversation>\n") + "<conversation>\n".length;
  const end = text.lastIndexOf("\n</conversation>");
  assert(start >= "<conversation>\n".length && end >= start, "source framing missing");
  return text.slice(start, end);
}

// Inspect the actual requests; keep source bytes in memory only, and persist hashes/ranges.
function coverageRecorder(messages: Message[], round: RoundRecord) {
  const groups = compactionGroups(compactedMessageView(messages));
  if (groups.length > 1 && groups[0]!.every((message) => message.parts.some((part) => part.type === "compaction"))) {
    groups.splice(0, 2, [...groups[0]!, ...groups[1]!]);
  }
  const expected = groups.map(formatCompactionSourceMessages);
  const covered = { draft: new Map<number, string>(), verification: new Map<number, string>() };
  return {
    async prepared(request: ModelStreamInput, source: CompactionRequestSource) {
      round.prepared.push({ stage: source.stage, batch: source.batch, messageIds: [...source.messageIds],
        ...(source.fragment ? { fragment: { ...source.fragment } } : {}) });
      const body = requestSource(request);
      if (source.fragment) {
        const prefix = "[source_fragment ";
        const start = body.indexOf(prefix);
        const end = body.indexOf("]\n", start);
        assert(start >= 0 && end > start, "fragment metadata missing");
        const provenance = JSON.parse(body.slice(start + prefix.length, end));
        const chunk = body.slice(end + 2);
        const range = source.fragment;
        const old = covered[source.stage].get(range.group) ?? "";
        assert.equal(range.startChar, old.length, "fragment coverage must be contiguous");
        assert.equal(range.totalChars, expected[range.group]!.length);
        assert.equal(chunk, expected[range.group]!.slice(range.startChar, range.endChar));
        assert.equal(new TextDecoder().decode(new TextEncoder().encode(chunk)), chunk, "surrogate pair split");
        assert.deepEqual(provenance.messageIds, source.messageIds);
        const calls = groups[range.group]!.flatMap((message) => message.parts.flatMap((part) => part.type === "tool_call"
          ? [{ callId: part.callId, toolName: part.toolName }] : []));
        assert.deepEqual(provenance.toolCalls, calls, "tool association lost");
        covered[source.stage].set(range.group, old + chunk);
      } else {
        for (let index = 0; index < groups.length; index++) {
          if (!groups[index]!.every((message) => source.messageIds.includes(message.id))) continue;
          assert(body.includes(expected[index]!), "complete source group missing");
          assert(!covered[source.stage].has(index), "duplicate source coverage");
          covered[source.stage].set(index, expected[index]!);
        }
      }
    },
    verify() {
      for (const stage of ["draft", "verification"] as const) {
        assert.equal(covered[stage].size, expected.length, `${stage} incomplete group coverage`);
        for (let index = 0; index < expected.length; index++) assert.equal(covered[stage].get(index), expected[index]);
      }
      round.sourceCoverageComplete = true;
    },
  };
}

async function askSummary(model: ModelRouter, summary: string, expected: Facts, signal: AbortSignal): Promise<NonNullable<RoundRecord["qa"]>> {
  let text = "";
  let finished = false;
  // Only key names are included in the questions. Expected answers never enter this request.
  for await (const event of model.stream({ sessionId, turnId: "turn_probe_qa" as TurnId, purpose: "review", signal,
    tools: [], maxTokens: 8_192,
    system: ["Read only the supplied handoff summary. Return one JSON object, without markdown. For each requested field, copy its exact current value. Later corrections override earlier values. Use null when the summary lacks an answer. Do not invent facts."],
    messages: [textMessage("qa", `Requested fields: ${JSON.stringify(Object.keys(expected))}\n\nHandoff summary:\n${summary}`)],
  })) {
    if (event.type === "text_delta") text += event.text;
    if (event.type === "error") throw event.error;
    if (event.type === "finish") {
      assert(event.reason.trim() && !/^(length|max_tokens|max_output_tokens|content_filter)$/i.test(event.reason), "QA did not finish");
      finished = true;
    }
  }
  assert(finished, "QA stream missing explicit finish");
  let answers: unknown;
  try { answers = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")); }
  catch { answers = null; }
  const object = answers && typeof answers === "object" && !Array.isArray(answers) ? answers as Record<string, unknown> : {};
  return { text, answers, hits: Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, object[key] === value])) };
}

async function runCase(name: CaseName, modelName: string, out: string): Promise<boolean> {
  const seed = randomUUID();
  const initial = fixture(name, seed);
  const history = initial.messages;
  let expected = initial.expected;
  const rounds: RoundRecord[] = [];
  const report = { case: name, model: modelName, seed, syntheticOnly: true, startedAt: new Date().toISOString(),
    limits: undefined as Awaited<ReturnType<NonNullable<ModelRouter["resolveRequestLimits"]>>>,
    passed: false, rounds, error: undefined as string | undefined };
  const persist = () => writeFile(resolve(out, `${name}.json`), `${JSON.stringify(report, null, 2)}\n`);
  try {
    const base = await createCliModel(modelName, { maxTokens: 16_000, reasoningLevel: "low" });
    report.limits = await base.resolveRequestLimits?.({});
    if (name === "large") assert((report.limits?.contextWindowTokens ?? 0) >= 1_000_000, "large case requires a real 1M model catalog window");
    for (let index = 0; index < (name === "fragmented" ? 3 : 1); index++) {
      if (index > 0) {
        const update = { revision: `revision_${index}_${randomUUID()}`,
          build_status: index === 1 ? `passed_${randomUUID()}` : `failed_E_PACKAGE_${randomUUID()}`,
          pending_action: index === 1 ? `run_packaging_${randomUUID()}` : `repair_package_${randomUUID()}` };
        expected = { ...expected, ...update };
        history.push(textMessage(`update_${index}`, `Task update. These values replace prior values; all other ledger facts remain valid.\n${ledger(update)}\n${padding(12_000)}`));
      }
      const started = Date.now();
      const before = JSON.stringify(history);
      const round: RoundRecord = { round: index + 1, sourceChars: formatCompactionSourceMessages(compactedMessageView(history)).length,
        expected: { ...expected }, requests: [], prepared: [], historyHashBefore: hash(before) };
      rounds.push(round);
      await persist();
      const model = recordModel(base, round.requests);
      const coverage = coverageRecorder(history, round);
      const signal = AbortSignal.timeout(20 * 60_000);
      try {
        const result = await new ContextCompactionService({ model, ...(name === "fragmented" ? { maxSourceChars: 120_000 } : {}) }).compact({
          sessionId, turnId: `turn_${name}_${index}` as TurnId, messages: history, signal, instructions: focus,
          boundary: { boundaryMessageId: history.at(-1)!.id, reason: "manual", estimatedChars: round.sourceChars, budgetChars: name === "fragmented" ? 120_000 : 4_000_000 },
          onPreparedRequest: coverage.prepared,
        });
        round.summary = result.summary;
        if (result.usage) round.compactionUsage = safeUsage(result.usage);
        round.summaryHits = Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, result.summary.includes(value)]));
        coverage.verify();
        assert.deepEqual(result.sourceMessageIds, compactedMessageView(history).map((message) => message.id));
        if (name === "fragmented" && index === 0) assert(round.prepared.filter((entry) => entry.stage === "draft" && entry.fragment).length >= 2, "large complete tool group was not fragmented");
        if (name === "large") assert(round.requests.some((request) => request.promptChars > 1_000_000), "large history never reached a real request");
        await persist(); // Save the actual summary even if QA later fails.
        round.qa = await askSummary(model, result.summary, expected, signal);
        assert(Object.values(round.summaryHits).every(Boolean), "summary dropped a required current fact");
        assert(Object.values(round.qa.hits).every(Boolean), "summary-only QA lost or confused a required fact");
        assert(round.requests.every((request) => request.usage && Object.keys(request.usage).length > 0), "provider usage missing");
        round.passed = true;
        // Compare before adding the new summary: the service must not mutate raw history.
        round.historyHashAfter = hash(JSON.stringify(history));
        round.originalHistoryUnchanged = round.historyHashAfter === round.historyHashBefore;
        assert(round.originalHistoryUnchanged, "raw history mutated");
        history.push(summaryMessage(`summary_${name}_${index}`, result));
      } catch (error) {
        round.passed = false;
        round.error = probeFailureCategory(error);
        round.historyHashAfter = hash(JSON.stringify(history));
        round.originalHistoryUnchanged = round.historyHashAfter === round.historyHashBefore;
        throw error;
      } finally {
        round.elapsedMs = Date.now() - started;
        await persist();
        console.log(`${name} round ${index + 1}: ${round.passed ? "PASS" : "FAIL"}, ${round.requests.length} requests, ${round.elapsedMs} ms`);
      }
    }
    report.passed = true;
  } catch (error) {
    report.error = probeFailureCategory(error);
  }
  await persist();
  console.log(`${name}: ${report.passed ? "PASS" : `FAIL (${report.error})`} -> ${resolve(out, `${name}.json`)}`);
  return report.passed;
}

function hash(text: string): string { return createHash("sha256").update(text).digest("hex"); }

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { model: { type: "string", default: DEFAULT_MODEL },
    case: { type: "string", default: "all" }, out: { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) {
    console.log("Usage: bun scripts/probe-context-minimax.ts [--model provider/model] [--case all|fragmented|large] [--out directory] [--dry-run]\nUses normal MiniMax environment/auth configuration. Default: minimax/MiniMax-M3.1-Flash-Preview.\nfragmented: 160k+ tool result, explicit 120k source cap, 3 handoffs and summary-only QA.\nlarge: 3M+ synthetic characters, real model window, draft+verification and summary-only QA.\nReal runs can consume more than one million input tokens; --dry-run sends no requests.");
    return;
  }
  assert(["all", "fragmented", "large"].includes(values.case), "invalid case");
  const names: CaseName[] = values.case === "all" ? ["fragmented", "large"] : [values.case as CaseName];
  if (values["dry-run"]) {
    for (const name of names) {
      const sample = fixture(name, randomUUID());
      console.log(JSON.stringify({ case: name, model: values.model, sourceChars: formatCompactionSourceMessages(sample.messages).length,
        messageCount: sample.messages.length, rounds: name === "fragmented" ? 3 : 1, factKeys: Object.keys(sample.expected), networkRequests: 0 }));
    }
    return;
  }
  const out = resolve(values.out ?? `.chili/context-minimax-probe-${Date.now()}`);
  await mkdir(out, { recursive: true });
  let passed = true;
  for (const name of names) passed = (await runCase(name, values.model, out)) && passed;
  if (!passed) process.exitCode = 1;
}

if (import.meta.main) {
  try { await main(); }
  catch (error) { console.error(`Context probe failed: ${probeFailureCategory(error)}`); process.exitCode = 1; }
}
