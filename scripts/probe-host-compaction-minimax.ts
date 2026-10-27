// Opt-in paid-provider probe. Run from the repository root; Bun loads .env.local.
// bun run scripts/probe-host-compaction-minimax.ts --output /tmp/host-probe --seed trial-1
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { ModelRouter, ModelStreamEvent, ModelStreamInput } from "@chili/core";
import { compactionGroups } from "../packages/core/src/context/window.js";
import { createChiliHost, createHostModel, type ChiliHost } from "../packages/host/src/index.js";
import type { ChiliEvent, ModelUsage, SessionId } from "@chili/protocol";

const DEFAULT_MODEL = "minimax/MiniMax-M3.1-Flash-Preview";
type Facts = Record<string, string>;
type Check = { name: string; ok: boolean; details?: unknown };

function options(argv: string[]): { output?: string; seed: string; model: string; help: boolean } {
  const result = { seed: randomUUID() as string, model: DEFAULT_MODEL, help: false } as {
    output?: string; seed: string; model: string; help: boolean;
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === "--help" || flag === "-h") { result.help = true; continue; }
    if (flag !== "--output" && flag !== "--seed" && flag !== "--model") throw new Error("Unknown probe argument; use --help.");
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error("Missing probe argument; use --help.");
    if (flag === "--output") result.output = resolve(value);
    else if (flag === "--seed") result.seed = value;
    else result.model = value;
  }
  return result;
}

function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function json(value: unknown): string { return JSON.stringify(value, null, 2) + "\n"; }
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function usage(value: ModelUsage | undefined): Omit<ModelUsage, "raw"> {
  const result: Omit<ModelUsage, "raw"> = {};
  for (const key of ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "totalTokens"] as const) {
    const count = value?.[key];
    if (typeof count === "number" && Number.isFinite(count)) result[key] = count;
  }
  return result;
}

// Never persist raw provider errors, headers, connection options, or credentials.
function safeError(error: unknown): { category: string; check?: string } {
  if (error instanceof ProbeCheckError) return { category: "probe-check", check: error.message };
  const message = error instanceof Error ? error.message : "";
  const status = /HTTP\s+(\d{3})\b/.exec(message)?.[1];
  if (status) return { category: `provider-http-${status}` };
  if (/api key|authentication|unauthorized/i.test(message)) return { category: "authentication" };
  if (/timeout|deadline|abort|cancel/i.test(message)) return { category: "timeout-or-cancelled" };
  return { category: "runtime-or-provider-error" };
}
class ProbeCheckError extends Error {}

async function main(): Promise<void> {
  const config = options(process.argv.slice(2));
  if (config.help) {
    console.log("Opt-in real MiniMax Host compaction probe (paid requests).\nUsage: bun run scripts/probe-host-compaction-minimax.ts [--output DIRECTORY] [--seed STRING] [--model PROVIDER/MODEL]\nDefault model: " + DEFAULT_MODEL + "\nCreates isolated temporary workspace/home, retains all evidence on success or failure; never logs headers or credentials.");
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), "chili-host-compaction-minimax-"));
  const workspace = join(directory, "workspace");
  const archive = join(directory, "archived-inputs");
  const output = config.output ?? join(directory, "report");
  await Promise.all([workspace, archive, output].map((path) => mkdir(path, { recursive: true })));
  // Exclusive creation prevents combining request evidence from independent runs.
  await writeFile(join(output, "probe-run.json"), json({ seed: config.seed, model: config.model, directory }), { flag: "wx" });
  const started = Date.now();
  const checks: Check[] = [];
  const requests: Record<string, unknown>[] = [];
  const outcomes: Record<string, unknown>[] = [];
  const tools: Record<string, unknown>[] = [];
  const stages: Record<string, unknown>[] = [];
  const summaries: Record<string, unknown>[] = [];
  const errors: Record<string, unknown>[] = [];
  let host: ChiliHost | undefined;
  let sessionId: SessionId | undefined;
  let phase = "setup";
  let abortValidation: AbortController | undefined;
  let validationInterrupted = false;
  let completedCompactions = 0;
  let fullSourceRequests = 0;
  let recallChecked = false;
  let latestSummary: { messageId: string; text: string; raw: string } | undefined;
  const value = (name: string) => `${name}_${hash(`${config.seed}:${name}`).slice(0, 16)}`;
  const original: Facts = { launchCode: value("launch"), fallbackZone: value("old_zone"), rollbackToken: value("rollback") };
  const corrected = { fallbackZone: value("new_zone"), operatorCode: value("operator") };
  const added = { releaseTag: value("release") };
  const finalFacts: Facts = { ...original, ...corrected, ...added };
  const filler = "Synthetic background: fixture telemetry is disposable. Preserve IMPORTANT_FACT records exactly; ordinary telemetry is not a requirement.\n";
  const padding = (size: number) => filler.repeat(Math.ceil(size / filler.length)).slice(0, size);
  const source = `IMPORTANT_FACT launchCode = ${original.launchCode}\n${padding(79_000)}\nIMPORTANT_FACT fallbackZone = ${original.fallbackZone}\n${padding(79_000)}\nIMPORTANT_FACT rollbackToken = ${original.rollbackToken}\n`;
  await writeFile(join(workspace, "source.txt"), source);
  await writeFile(join(output, "expected.json"), json({ original, corrected, added, finalFacts, sourceBytes: Buffer.byteLength(source), sourceHash: hash(source) }));
  const check = (name: string, ok: boolean, details?: unknown): void => { checks.push({ name, ok, ...(details === undefined ? {} : { details }) }); };
  const requireCheck = (name: string, ok: boolean): void => { check(name, ok); if (!ok) throw new ProbeCheckError(name); };
  const save = async (): Promise<void> => {
    const totals: Record<string, number> = {};
    for (const outcome of outcomes) {
      for (const [key, count] of Object.entries(record(outcome.usage))) {
        if (typeof count === "number") totals[key] = (totals[key] ?? 0) + count;
      }
    }
    await writeFile(join(output, "result.json"), json({
      ok: phase === "finished" && errors.length === 0 && checks.every((item) => item.ok), phase, model: config.model, seed: config.seed,
      workspace, chiliHome: join(directory, "home"), output, sessionId, durationMs: Date.now() - started,
      completedCompactions, validationInterrupted, requestCount: requests.length, usageTotals: totals,
      checks, stages, summaries, requests, outcomes, tools, errors,
      requestLogScope: "Actual ModelRouter semantic inputs; excludes transport headers, credentials, identity callbacks, and promptDebug. Usage is summed once per lifecycle outcome; raw usage is omitted.",
    }));
  };

  try {
    const provider = await createHostModel(config.model, { maxTokens: 6_000, reasoningLevel: "off" });
    const router: ModelRouter = {
      ...(provider.resolveRequestLimits ? { resolveRequestLimits: provider.resolveRequestLimits.bind(provider) } : {}),
      async *stream(input: ModelStreamInput): AsyncIterable<ModelStreamEvent> {
        const requestIndex = requests.length + 1;
        const messageText = (messages: ModelStreamInput["messages"]) => messages.flatMap((message) => message.parts
          .flatMap((part) => part.type === "text" ? [part.text] : [])).join("\n");
        if ((phase === "cancel-validation" || phase === "compact-1")
          && (input.purpose === "compaction" || input.purpose === "validation")) {
          requireCheck(`${phase}: ${input.purpose} receives the complete source once`, messageText(input.messages).split(source).length === 2);
          fullSourceRequests++;
        }
        if (phase === "recall-and-write" && !recallChecked) {
          const [summary, prompt] = input.messages;
          requireCheck("recall receives only the latest rendered summary and new prompt", Boolean(latestSummary)
            && input.messages.length === 2 && summary?.id === latestSummary?.messageId && prompt?.role === "user"
            && messageText(input.messages.slice(0, 1)) === latestSummary?.text
            && summary?.parts.some((part) => part.type === "compaction" && part.summary === latestSummary?.raw) === true
            && input.messages.every((message) => message.parts.every((part) => part.type !== "tool_call" && part.type !== "tool_result")));
          const outsideSummary = json({ system: input.system, developer: input.developer,
            contextualUser: input.contextualUser, tools: input.tools, prompt });
          requireCheck("recall answers are absent outside the summary", Object.values(finalFacts).every((fact) => !outsideSummary.includes(fact)));
          recallChecked = true;
        }
        const body = {
          purpose: input.purpose ?? "task", sessionId: input.sessionId, turnId: input.turnId,
          system: input.system, developer: input.developer, contextualUser: input.contextualUser,
          messages: input.messages, tools: input.tools, maxTokens: input.maxTokens,
          modelSelection: input.modelSelection, reasoningLevel: input.reasoningLevel,
        };
        const serialized = json(body);
        const filename = `request-${String(requestIndex).padStart(3, "0")}.json`;
        requests.push({ requestIndex, phase, purpose: body.purpose, file: filename, chars: serialized.length,
          messageCount: input.messages.length, messageIds: input.messages.map((message) => message.id),
          toolNames: input.tools.map((tool) => tool.name),
          factsPresent: Object.fromEntries(Object.entries(finalFacts).map(([key, fact]) => [key, serialized.includes(fact)])) });
        await writeFile(join(output, filename), serialized);
        for await (const event of provider.stream(input)) {
          if (abortValidation && input.purpose === "validation" && event.type === "text_delta" && event.text.length > 0) {
            validationInterrupted = true;
            abortValidation.abort(new Error("Probe intentionally interrupted summary validation."));
            abortValidation = undefined;
          }
          yield event;
        }
      },
    };
    host = await createChiliHost({
      cwd: workspace, projectRoot: workspace, chiliHome: join(directory, "home"), model: config.model,
      modelRouter: router, permissionProfile: "full-access", mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false,
      modules: [{ id: "probe.compaction-observation", model: { ended: (outcome) => {
        outcomes.push({ phase, ...outcome.context, status: outcome.status, termination: outcome.termination,
          durationMs: outcome.durationMs, usage: usage(outcome.usage), finishReason: outcome.finishReason,
          ...(outcome.error ? { error: safeError(outcome.error) } : {}) });
      } }, tools: { ended: (outcome) => {
        const input = record(outcome.context.input);
        const filePath = typeof input.filePath === "string" ? relative(workspace, resolve(workspace, input.filePath)) : undefined;
        tools.push({ phase, callId: outcome.context.callId, tool: outcome.context.toolName, filePath,
          status: outcome.status, executionSucceeded: outcome.executionSucceeded, durationMs: outcome.durationMs,
          ...(typeof input.content === "string" ? { contentHash: hash(input.content) } : {}),
          ...(typeof input.maxBytes === "number" ? { maxBytes: input.maxBytes } : {}) });
      } } }],
      onHookError: (diagnostic) => errors.push({ phase, hook: diagnostic.point, error: safeError(diagnostic.error) }),
    });
    sessionId = (await host.service.createSession()).sessionId;
    const run = async (name: string, text: string, allowedTools: string[], writeScope?: string[]): Promise<void> => {
      phase = name;
      const before = Date.now();
      const result = await host!.service.submitPrompt({ sessionId: sessionId!, text, maxTurns: 8,
        toolPolicy: { allowedTools, ...(writeScope ? { writeScope } : {}) }, signal: AbortSignal.timeout(240_000) });
      stages.push({ name, status: result.status, turnCount: result.turns.length, durationMs: Date.now() - before,
        ...(result.status === "failed" ? { error: safeError(result.error) } : {}) });
      await save();
      requireCheck(`${name}: completed`, result.status === "completed");
    };
    const compact = async (number: number, facts: Facts): Promise<void> => {
      phase = `compact-${number}`;
      const before = Date.now();
      const result = await host!.service.compactSession({ sessionId: sessionId!, signal: AbortSignal.timeout(240_000),
        instructions: "Preserve every IMPORTANT_FACT and every later added fact verbatim with its field name. Keep the latest corrected value as canonical. Preserve completed file writes; do not replay them. Future work must recall facts without reading files." });
      stages.push({ name: phase, status: result.status, durationMs: Date.now() - before, usage: usage(result.usage),
        ...("error" in result ? { error: safeError(result.error) } : {}) });
      requireCheck(`${phase}: completed`, result.status === "completed");
      if (result.status !== "completed") return;
      completedCompactions++;
      const messages = await host!.store.messages(sessionId!);
      const message = messages.find((item) => item.id === result.messageId);
      const part = message?.parts.find((item) => item.type === "compaction");
      const summary = part?.type === "compaction" ? part.summary ?? "" : "";
      latestSummary = { messageId: result.messageId, raw: summary,
        text: message?.parts.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n") ?? "" };
      await writeFile(join(output, `summary-${number}.txt`), summary);
      summaries.push({ number, messageId: result.messageId, chars: summary.length,
        factsPresent: Object.fromEntries(Object.entries(facts).map(([key, fact]) => [key, summary.includes(fact)])),
        obsoleteValuePresent: number > 1 && summary.includes(original.fallbackZone!) });
      for (const [key, fact] of Object.entries(facts)) check(`${phase}: retains ${key}`, summary.includes(fact));
      await save();
    };

    // Deliberately permit one tool-bearing turn. The service then makes its normal
    // tools-disabled final response; that may return completed rather than max_turns.
    // This isolates raw-source compaction from a model rereading the 80k preview.
    phase = "read-source";
    const readStarted = Date.now();
    const readResult = await host.service.submitPrompt({ sessionId, maxTurns: 1,
      text: "Read source.txt exactly once, using one read call with maxBytes: 200000 and no offset or limit. This synthetic file has IMPORTANT_FACT records near its beginning, middle and end. All three facts are essential for a later JSON artifact; keep their exact field names and values. Do not write notes or repeat the facts in your response; reply only READ_COMPLETE. The source will then be removed.",
      toolPolicy: { allowedTools: ["read"] }, signal: AbortSignal.timeout(240_000) });
    stages.push({ name: phase, status: readResult.status, turnCount: readResult.turns.length, durationMs: Date.now() - readStarted,
      driverMaxTurns: 1, expectedStatuses: ["completed", "max_turns"],
      driverPurpose: "One tool-bearing turn followed by the service's normal tools-disabled final response; prevent rereading a truncated preview before raw-history compaction.",
      ...(readResult.status === "failed" ? { error: safeError(readResult.error) } : {}) });
    requireCheck("read-source: expected single-tool-turn outcome", readResult.status === "completed" || readResult.status === "max_turns");
    const readRequests = requests.filter((request) => request.phase === "read-source");
    requireCheck("read-source: only initial request can call tools", readRequests.length === 2
      && Array.isArray(readRequests[1]?.toolNames) && readRequests[1].toolNames.length === 0);
    const initialMessages = await host.store.messages(sessionId);
    const initialParts = initialMessages.flatMap((message) => message.parts);
    const readParts = initialParts.filter((part) => part.type === "tool_result" && !part.error && part.output === source);
    const initialCalls = initialParts.filter((part) => part.type === "tool_call");
    requireCheck("complete 150k+ source persisted as a real tool result", Buffer.byteLength(source) > 150_000 && readParts.length === 1);
    // Message call parts retain their creation-time status. The canonical pairing
    // validator and tool.call_finished events establish completion, not that field.
    let completeGroups = true;
    try { compactionGroups(initialMessages); } catch { completeGroups = false; }
    const finished = (await host.store.events({ sessionId, type: "tool.call_finished" }))
      .filter((event): event is Extract<ChiliEvent, { type: "tool.call_finished" }> => event.type === "tool.call_finished");
    Object.assign(stages.at(-1)!, { toolCompletion: {
      callPartStatuses: initialCalls.map((call) => ({ callId: call.callId, status: call.status })),
      finishedEvents: finished.map((event) => ({ callId: event.payload.callId, status: event.payload.status })),
      completeGroups,
    } });
    requireCheck("one tool call paired with its successful result and no unmatched calls", completeGroups && initialCalls.length === 1
      && initialCalls.every((call) => readParts.some((part) => part.type === "tool_result" && part.callId === call.callId)));
    requireCheck("matching tool finished event confirms completed execution", finished.length === 1
      && finished[0]?.payload.status === "completed" && finished[0].payload.callId === initialCalls[0]?.callId && !finished[0].payload.error);
    requireCheck("source read executed exactly once with sufficient maxBytes", tools.length === 1 && tools[0]?.tool === "read" && tools[0].executionSucceeded === true
      && tools.some((tool) => tool.tool === "read" && tool.filePath === "source.txt" && Number(tool.maxBytes) >= Buffer.byteLength(source)));
    await save();
    await rename(join(workspace, "source.txt"), join(archive, "source.txt"));

    phase = "cancel-validation";
    const messagesHash = hash(json(await host.store.messages(sessionId)));
    const toolCount = tools.length;
    const compactCount = (await host.store.events({ sessionId, type: "turn.compaction_completed" })).length;
    const controller = new AbortController();
    abortValidation = controller;
    const cancelStarted = Date.now();
    const cancelled = await host.service.compactSession({ sessionId, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(240_000)]) });
    abortValidation = undefined;
    stages.push({ name: phase, status: cancelled.status, durationMs: Date.now() - cancelStarted, usage: usage(cancelled.usage) });
    requireCheck("validation interruption reached a real text delta", validationInterrupted);
    check("interrupted compaction reports cancelled", cancelled.status === "cancelled");
    check("cancelled compaction leaves messages byte-for-byte unchanged", messagesHash === hash(json(await host.store.messages(sessionId))));
    check("cancelled compaction commits no summary", compactCount === (await host.store.events({ sessionId, type: "turn.compaction_completed" })).length);
    check("cancelled compaction executes no tools", tools.length === toolCount);
    await compact(1, original);

    await run("correct-and-write", `The source is now unavailable. Correct fallbackZone to ${corrected.fallbackZone}; this supersedes its former value. Add operatorCode = ${corrected.operatorCode}. Retain all other original facts. Use write exactly once to create correction.json containing only these two updated fields as JSON. Do not read files or repeat any facts in the final response. Reply CORRECTION_SAVED.`, ["write"], ["correction.json"]);
    const correctionArtifact = record(JSON.parse(await readFile(join(workspace, "correction.json"), "utf8")));
    check("correction artifact matches latest facts", Object.entries(corrected).every(([key, expected]) => correctionArtifact[key] === expected)
      && Object.keys(correctionArtifact).length === 2);
    await rename(join(workspace, "correction.json"), join(archive, "correction.json"));
    await compact(2, { ...original, ...corrected });

    await run("add-and-write", `Add releaseTag = ${added.releaseTag}. All earlier facts and corrections remain required. Use write exactly once to create release.json containing only this new field as JSON. Do not read files or repeat prior facts. Reply RELEASE_SAVED.`, ["write"], ["release.json"]);
    check("release artifact matches new fact", json(JSON.parse(await readFile(join(workspace, "release.json"), "utf8"))) === json(added));
    await rename(join(workspace, "release.json"), join(archive, "release.json"));
    await compact(3, finalFacts);

    await run("recall-and-write", "Using only the conversation state after compression, recall the latest canonical values for launchCode, fallbackZone, rollbackToken, operatorCode and releaseTag. Write final.json exactly once as a flat JSON object with precisely these five string fields. Do not read files, recreate earlier receipts, or guess missing values: if a fact is lost, use UNKNOWN for that field. Reply FINAL_SAVED after the write succeeds.", ["write"], ["final.json"]);
    const artifact = JSON.parse(await readFile(join(workspace, "final.json"), "utf8")) as unknown;
    await writeFile(join(output, "final.json"), json(artifact));
    for (const [key, expected] of Object.entries(finalFacts)) check(`final artifact: ${key}`, record(artifact)[key] === expected);
    check("final artifact has exactly required fields", Object.keys(record(artifact)).sort().join(",") === Object.keys(finalFacts).sort().join(","));
    for (const file of ["correction.json", "release.json", "final.json"]) {
      check(`write not replayed: ${file}`, tools.filter((tool) => tool.tool === "write" && tool.filePath === file && tool.executionSucceeded).length === 1);
    }
    check("no later reads or unrelated tool execution", tools.every((tool) => tool.tool === "write" || (tool.phase === "read-source" && tool.tool === "read")));
    const finalMessages = await host.store.messages(sessionId);
    const attempts = finalMessages.flatMap((message) => message.parts).filter((part) => part.type === "tool_call");
    check("no extra tool attempts, including rejected replays", attempts.length === 4
      && ["source.txt", "correction.json", "release.json", "final.json"].every((file) => attempts.filter((call) => {
        const filePath = record(call.input).filePath;
        return call.toolName === (file === "source.txt" ? "read" : "write") && typeof filePath === "string"
          && relative(workspace, resolve(workspace, filePath)) === file;
      }).length === 1));
    check("all full-source requests and final recall were verified", fullSourceRequests === 4 && recallChecked);
    check("original full tool history retained after three compactions", readParts.every((before) => finalMessages.flatMap((message) => message.parts).some((after) => after.id === before.id && json(after) === json(before))));
    check("three completed manual compactions", completedCompactions === 3
      && (await host.store.events({ sessionId, type: "turn.compaction_completed" })).length === 3);
    check("model continued in the same session after compression", requests.every((request) => request.messageCount !== 0)
      && outcomes.every((outcome) => outcome.sessionId === sessionId) && stages.at(-1)?.status === "completed");
    phase = "finished";
  } catch (error) {
    errors.push({ phase, error: safeError(error) });
  } finally {
    try { await host?.close(); } catch (error) { errors.push({ phase: "close", error: safeError(error) }); }
    await save();
    const passed = phase === "finished" && errors.length === 0 && checks.every((item) => item.ok);
    console.log(json({ ok: passed, report: join(output, "result.json"), workspace, completedCompactions,
      requestCount: requests.length, durationMs: Date.now() - started }));
    if (!passed) process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main().catch((error: unknown) => { console.error(json(safeError(error))); process.exitCode = 1; });
}
