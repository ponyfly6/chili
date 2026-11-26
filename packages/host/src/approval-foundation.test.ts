import { expect, test } from "bun:test";
import type { ModelRouter, ModelStreamEvent, ModelStreamInput } from "@chili/core";
import { DEFAULT_CLASSIFIER_SETTINGS, type SessionId, type ToolCallId, type TurnId } from "@chili/protocol";
import { permissionGrantSummaries, ToolReviewFailureGuard, type ToolReviewRequest } from "@chili/tools";
import { HostModuleRegistry } from "./hooks.js";
import { createModuleExecutionGate } from "./module-gate.js";
import { createExecutionReviewModule, createHostExecutionGate, DEFAULT_REVIEW_INSTRUCTIONS, reviewPromptFragment, type ReviewSettings } from "./approval.js";

const request: ToolReviewRequest = {
  sessionId: "session" as SessionId, turnId: "turn" as TurnId, callId: "call" as ToolCallId,
  toolName: "write", toolDescription: "Write a file", risk: "write", cwd: "/workspace",
  input: Object.freeze({ filePath: "/workspace/result.txt", content: "complete payload" }),
};
const defaults = (): ReviewSettings => ({ profile: "auto-review", reviewInstructions: DEFAULT_REVIEW_INSTRUCTIONS, revision: 0 });
const answer = (value: string): ModelRouter => ({ async *stream() { yield { type: "text_delta", text: value }; yield { type: "finish", reason: "stop" }; } });
const context = async () => ({ evidence: { humanInstructions: [{ source: "human_user", content: "Write result.txt" }] } });

test("Full Access does not invoke the reviewer or gather model evidence", async () => {
  const gate = createHostExecutionGate({ settings: () => ({ ...defaults(), profile: "full-access" }),
    model: { async *stream() { throw new Error("must not request a model"); } },
    contextForRequest: async () => { throw new Error("must not gather evidence"); },
  });
  expect((await gate.review(request)).decision).toBe("allow");
});

test("automatic review receives exact action and editable instructions without any tools", async () => {
  const inputs: ModelStreamInput[] = [];
  const instructions = "Allow autonomous changes; protect my private documents.";
  const gate = createHostExecutionGate({ settings: () => ({ ...defaults(), reviewInstructions: instructions, reviewerModel: { provider: "fixture", model: "reviewer" } }),
    contextForRequest: context,
    model: { async *stream(input) { inputs.push(input); yield* answer('{"decision":"allow","reason":"Within the requested task."}').stream(input); } },
  });
  const taskRequest = { ...request, modelSelection: { provider: "fixture", model: "task" } };
  const permit = await gate.review(taskRequest);
  expect(permit.decision).toBe("allow");
  await permit.assertCurrent?.();
  expect(inputs).toHaveLength(1);
  expect(inputs[0]?.tools).toEqual([]);
  expect(inputs[0]?.modelSelection).toEqual({ provider: "fixture", model: "reviewer" });
  expect(inputs[0]?.developer?.join("\n")).toContain(instructions);
  const part = inputs[0]?.messages[0]?.parts[0];
  expect(part?.type).toBe("text");
  if (part?.type !== "text") throw new Error("Missing review payload");
  expect(JSON.parse(part.text).action).toEqual(taskRequest);
  expect(JSON.parse(part.text).evidence.humanInstructions[0].source).toBe("human_user");
});

test("an implicit task router default takes precedence over a stored session selection", async () => {
  const inputs: ModelStreamInput[] = [];
  const selection = { provider: "fixture", model: "stored" };
  const gate = createHostExecutionGate({ settings: defaults, contextForRequest: context, modelSelectionForRequest: async () => selection,
    model: { async *stream(input) { inputs.push(input); yield* answer('{"decision":"allow","reason":"ok"}').stream(input); } },
  });
  await gate.review({ ...request, modelSelection: null });
  await gate.review(request);
  expect(inputs.map((input) => input.modelSelection)).toEqual([undefined, selection]);
});

test("each action is reviewed independently and denial has its own reason", async () => {
  let calls = 0;
  const gate = createHostExecutionGate({ settings: defaults, contextForRequest: context,
    model: { async *stream(input) { calls++; yield* answer(JSON.stringify({ decision: calls === 1 ? "allow" : "deny", reason: "A separate decision for this exact call." })).stream(input); } },
  });
  expect((await gate.review(request)).decision).toBe("allow");
  expect(await gate.review(request)).toMatchObject({ decision: "deny", reason: "A separate decision for this exact call." });
  expect(calls).toBe(2);
});

for (const malformed of ['allow', '```json\n{"decision":"allow","reason":"ok"}\n```', '{"decision":"allow"}', '{"decision":"allow_always","reason":"ok"}', '{"decision":"allow","reason":"ok","scope":"session"}']) {
  test(`malformed reviewer output fails without becoming a decision: ${malformed}`, async () => {
    const gate = createHostExecutionGate({ settings: defaults, contextForRequest: context, model: answer(malformed) });
    await expect(gate.review(request)).rejects.toThrow(/invalid/i);
  });
}

test("review errors and timeouts never authorize execution", async () => {
  const failing = createHostExecutionGate({ settings: defaults, contextForRequest: context,
    model: { async *stream() { yield { type: "error", error: new Error("Provider unavailable") }; } },
  });
  await expect(failing.review(request)).rejects.toThrow("Provider unavailable");
  const hanging = createHostExecutionGate({ settings: defaults, contextForRequest: context, timeoutMs: 10,
    model: { async *stream(): AsyncIterable<ModelStreamEvent> { await new Promise(() => {}); } },
  });
  await expect(hanging.review(request)).rejects.toThrow("timed out");
});

test("policy reads leave the reviewer failure streak intact and pending reviews stop at the threshold", async () => {
  const failures = new ToolReviewFailureGuard();
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  let calls = 0;
  const module = createExecutionReviewModule({ settings: defaults, contextForRequest: context,
    model: { async *stream(input): AsyncIterable<ModelStreamEvent> {
      if (++calls === 1) {
        notifyStarted();
        await new Promise<void>((resolve) => input.signal!.addEventListener("abort", () => resolve(), { once: true }));
      }
      throw new Error("Provider unavailable");
    } },
  });
  const gate = createModuleExecutionGate({ settings: defaults, modules: new HostModuleRegistry({ builtins: [module] }) });
  const pending = gate.review(request, undefined, failures).then(() => "allowed", (error: Error) => error.message);
  await started;
  const read: ToolReviewRequest = { ...request, toolName: "mcp_status", risk: "read", builtin: { staticallyReadOnly: true } };
  for (let index = 0; index < 3; index++) {
    expect(await gate.review(read, undefined, failures)).toMatchObject({ decision: "allow", source: "policy" });
    await expect(gate.review(request, undefined, failures)).rejects.toThrow("Provider unavailable");
  }
  expect(await pending).toContain("Automatic reviewer unavailable");
  await expect(gate.review(request, undefined, failures)).rejects.toThrow("Automatic reviewer unavailable");
  expect(calls).toBe(4);
});

test("cancellation returns promptly even when reviewer ignores cancellation", async () => {
  const controller = new AbortController();
  const gate = createHostExecutionGate({ settings: defaults, contextForRequest: context,
    model: { async *stream(): AsyncIterable<ModelStreamEvent> { await new Promise(() => {}); } },
  });
  const pending = gate.review(request, controller.signal);
  controller.abort(new Error("User interrupted"));
  await expect(pending).rejects.toThrow("User interrupted");
});

test("changing review settings invalidates both pending review and an issued permit", async () => {
  let settings = defaults();
  let finish!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const wait = new Promise<void>((resolve) => { finish = resolve; });
  const gate = createHostExecutionGate({ settings: () => settings, contextForRequest: context,
    model: { async *stream(input) { entered(); await wait; yield* answer('{"decision":"allow","reason":"ok"}').stream(input); } },
  });
  const pending = gate.review(request);
  await started;
  settings = { ...settings, revision: 1 };
  finish();
  await expect(pending).rejects.toThrow("settings changed");
  const permit = await gate.review(request);
  settings = { ...settings, revision: 2 };
  await expect(permit.assertCurrent?.()).rejects.toThrow("settings changed");
});

test("new human intent invalidates a permit through captured evidence", async () => {
  let humanVersion = 1;
  const gate = createHostExecutionGate({ settings: defaults, model: answer('{"decision":"allow","reason":"ok"}'),
    contextForRequest: async () => { const captured = humanVersion; return { evidence: "current intent", assertCurrent: async () => { if (captured !== humanVersion) throw new Error("Human intent changed"); } }; },
  });
  const permit = await gate.review(request);
  humanVersion++;
  await expect(permit.assertCurrent?.()).rejects.toThrow("Human intent changed");
});

test("oversized exact payload is rejected before a model request, never truncated", async () => {
  let calls = 0;
  const gate = createHostExecutionGate({ settings: defaults, contextForRequest: context, maxInputBytes: 10,
    model: { async *stream() { calls++; } },
  });
  await expect(gate.review(request)).rejects.toThrow("too large");
  expect(calls).toBe(0);
});

test("settings changing during an awaited freshness check invalidate the permit", async () => {
  let settings: ReviewSettings = { ...defaults(), profile: "full-access" };
  let finish!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const wait = new Promise<void>((resolve) => { finish = resolve; });
  const gate = createHostExecutionGate({ settings: () => settings, contextForRequest: context,
    model: answer('{"decision":"allow","reason":"ok"}'),
    assertRequestCurrent: async () => { entered(); await wait; },
  });
  const pending = gate.review(request);
  await started;
  settings = { ...settings, profile: "auto-review", revision: 1 };
  finish();
  await expect(pending).rejects.toThrow("settings changed");
});

test("changing the active model invalidates a permit that used the task model fallback", async () => {
  let selection = { provider: "fixture", model: "first" };
  const gate = createHostExecutionGate({ settings: defaults, contextForRequest: context,
    model: answer('{"decision":"allow","reason":"ok"}'), modelSelectionForRequest: async () => selection,
  });
  const permit = await gate.review(request);
  selection = { provider: "fixture", model: "second" };
  await expect(permit.assertCurrent?.()).rejects.toThrow("active reviewer model changed");
});

test("decisions §8: restricted prompts say a dev server requests its listen port, which the LAN may reach on macOS, and session loopback never covers it", () => {
  const settings = { profile: "auto-review" as const, reviewInstructions: "x", classifier: DEFAULT_CLASSIFIER_SETTINGS };
  const restricted = reviewPromptFragment(settings).content;
  expect(restricted).toContain("per-command loopback listen grant");
  expect(restricted).toContain("On macOS the listener may also be reachable from the LAN");
  expect(reviewPromptFragment({ ...settings, allowSessionLoopback: true }).content).toContain("It never covers listening");
  expect(reviewPromptFragment({ ...settings, profile: "full-access" }).content).not.toContain("listen grant");
  // Cards and the review payload carry the decided text verbatim on macOS; Linux keeps listeners on loopback.
  const listen = { network: [{ kind: "loopback" as const, protocol: "tcp" as const, port: 5173, operation: "listen" as const }], write: [] };
  expect(permissionGrantSummaries(listen, { backend: "macos-seatbelt" })).toEqual([{ kind: "loopback", label: "启动开发服务器并监听 5173 端口；如果服务绑定所有网卡，局域网设备也可能访问" }]);
  expect(permissionGrantSummaries(listen, { backend: "linux-bwrap" })[0]!.label).toBe("启动开发服务器并监听 5173 端口（仅本机回环）");
});
