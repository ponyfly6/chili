import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelStreamEvent, ModelStreamInput } from "@chili/core";
import type { ChiliEvent } from "@chili/protocol";
import { createChiliHost, type ChiliHostOptions } from "./host.js";

test("Host continues after a rejected path and a later disconnect without repeating a completed write", async () => {
  await withWorkspace(async (options) => {
    await writeFile(join(options.cwd, "valid.txt"), "verified source");
    let requests = 0;
    const host = await createChiliHost({
      ...options,
      modelRouter: {
        async *stream(input): AsyncIterable<ModelStreamEvent> {
          requests++;
          const results = input.messages.flatMap((message) => message.parts).filter((part) => part.type === "tool_result");
          if (requests === 1) {
            yield { type: "tool_call", name: "read", input: { filePath: "valid.txt" } };
            yield { type: "tool_call", name: "read", input: { filePath: "../outside.txt" } };
            yield { type: "finish", reason: "tool_use" };
          } else if (requests === 2) {
            expect(results).toHaveLength(2);
            expect(results.some((part) => part.output === "verified source" && !part.error)).toBe(true);
            expect(results.filter((part) => part.error)).toHaveLength(1);
            yield { type: "tool_call", name: "write", input: { filePath: "result.txt", content: "completed artifact" } };
            yield { type: "finish", reason: "tool_use" };
          } else if (requests === 3) {
            expect(await readFile(join(options.cwd, "result.txt"), "utf8")).toBe("completed artifact");
            yield { type: "text_delta", text: "The file is ready. " };
            throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
          } else {
            expect(requests).toBe(4);
            expect(input.messages.flatMap((message) => message.parts)
              .filter((part) => part.type === "tool_call" && part.toolName === "write")).toHaveLength(1);
            expect(requestText(input)).toContain("The file is ready.");
            yield { type: "text_delta", text: "Verified result.txt." };
            yield { type: "finish", reason: "stop" };
          }
        },
      },
    });
    try {
      const { sessionId } = await host.service.createSession();
      const result = await host.service.submitPrompt({ sessionId, text: "Read the source and create a result." });
      expect(result.status).toBe("completed");
      expect(requests).toBe(4);
      expect(await readFile(join(options.cwd, "result.txt"), "utf8")).toBe("completed artifact");
      const writes = (await host.store.events({ sessionId, type: "tool.call_started" }))
        .filter((event): event is Extract<ChiliEvent, { type: "tool.call_started" }> => event.type === "tool.call_started")
        .filter((event) => event.payload.toolName === "write");
      expect(writes).toHaveLength(1);
      const messages = await host.store.messages(sessionId);
      expect(messages.flatMap((message) => message.parts).some((part) => part.type === "text" && part.text.includes("Verified result.txt."))).toBe(true);
    } finally { await host.close(); }
  });
});

test("Host compacts a legal large read with complete source coverage and continues the same session", async () => {
  await withWorkspace(async (options) => {
    const content = `BEGIN_REQUIRED_FACT\n${"a".repeat(75_000)}\nMIDDLE_REQUIRED_FACT\n${"b".repeat(75_000)}\nEND_REQUIRED_FACT`;
    await writeFile(join(options.cwd, "large.txt"), content);
    const compactionRequests: string[] = [];
    let taskRequests = 0;
    const host = await createChiliHost({
      ...options,
      modelRouter: {
        resolveRequestLimits: () => ({ contextWindowTokens: 1_000_000, requestMaxOutputTokens: 32_000 }),
        async *stream(input): AsyncIterable<ModelStreamEvent> {
          if (input.purpose === "compaction" || input.system.some((text) => text.includes("context compression engine"))) {
            compactionRequests.push(requestText(input));
            yield { type: "text_delta", text: "<context_summary>Read large.txt and retain the recorded requirements.</context_summary>" };
            yield { type: "finish", reason: "stop" };
            return;
          }
          taskRequests++;
          if (taskRequests === 1) {
            yield { type: "tool_call", name: "read", input: { filePath: "large.txt", maxBytes: 200_000 } };
            yield { type: "finish", reason: "tool_use" };
          } else {
            if (taskRequests === 3) expect(requestText(input)).toContain("retain the recorded requirements");
            yield { type: "text_delta", text: "Read and retained the required facts." };
            yield { type: "finish", reason: "stop" };
          }
        },
      },
    });
    try {
      const { sessionId } = await host.service.createSession();
      expect((await host.service.submitPrompt({ sessionId, text: "Read the complete large file." })).status).toBe("completed");
      const before = await host.store.messages(sessionId);
      expect(before.flatMap((message) => message.parts).some((part) => part.type === "tool_result" && part.output === content)).toBe(true);
      expect((await host.service.compactSession({ sessionId })).status).toBe("completed");
      expect(compactionRequests.length).toBeGreaterThan(0);
      const source = compactionRequests.join("\n");
      for (const marker of ["BEGIN_REQUIRED_FACT", "MIDDLE_REQUIRED_FACT", "END_REQUIRED_FACT"]) expect(source).toContain(marker);
      expect((await host.service.submitPrompt({ sessionId, text: "Continue using those facts." })).status).toBe("completed");
      expect(taskRequests).toBe(3);
      expect(await host.store.events({ sessionId, type: "turn.compaction_failed" })).toHaveLength(0);
    } finally { await host.close(); }
  });
});

function requestText(input: ModelStreamInput): string {
  return input.messages.flatMap((message) => message.parts)
    .filter((part) => part.type === "text" || part.type === "compaction")
    .map((part) => part.type === "text" ? part.text : part.summary ?? "").join("\n");
}

async function withWorkspace(run: (options: ChiliHostOptions & { chiliHome: string }) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "chili-host-reliability-"));
  try {
    const cwd = join(directory, "workspace");
    await mkdir(cwd);
    await run({ cwd, chiliHome: join(directory, "home"), model: "fake", permissionProfile: "full-access", mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false });
  } finally { await rm(directory, { recursive: true, force: true }); }
}
