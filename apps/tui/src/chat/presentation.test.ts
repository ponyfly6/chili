import { expect, test } from "bun:test";
import type { MessageId, PartId, ToolCallId } from "@chili/protocol";
import type { ChatTranscriptItem } from "@chili/sdk";
import { buildChatDisplayItems } from "./presentation.js";

test("user message presentation keeps text and images in one card", () => {
  const display = buildChatDisplayItems([{
    id: "msg_user_card" as MessageId,
    kind: "message",
    role: "user",
    createdAt: 1,
    parts: [
      { type: "text", id: "part_user_text" as PartId, text: "inspect this" },
      { type: "image", id: "part_user_image" as PartId, mimeType: "image/png", displayText: "[Image #1]" },
    ],
  }]);

  expect(display).toEqual([{
    kind: "user_message",
    id: "msg_user_card",
    text: "inspect this",
    imageLabels: ["[Image #1]"],
    time: 1,
  }]);
});

test("runtime notices render as one status line instead of a user card", () => {
  const notice = (id: string, text: string, value: NonNullable<Extract<ChatTranscriptItem, { kind: "message" }>["notice"]>): ChatTranscriptItem => ({
    id: id as MessageId, kind: "message", role: "user", createdAt: 2, notice: value,
    parts: [{ type: "text", id: `${id}_text` as PartId, text }],
  });
  const items = [
    notice("msg_process", "Background process process_dev (bun test (unit)) exited with code 1 after 4200 ms.\nUnread output:\n1 fail\nsrc/a.test.ts",
      { kind: "process", processId: "process_dev", status: "exited" }),
    notice("msg_signal", "Background process process_srv (bun run dev) exited on signal SIGTERM after 61000 ms.",
      { kind: "process", processId: "process_srv", status: "exited" }),
    notice("msg_agent", "Agent /root/worker finished input input_1 (completed).\nFinal response:\nAll green.",
      { kind: "agent", agentId: "session_worker", inputId: "input_1", outcome: "completed" }),
    notice("msg_failed", "Agent /root/reviewer finished input input_2 (failed).\nIt left no final response.",
      { kind: "agent", agentId: "session_reviewer", inputId: "input_2", outcome: "failed" }),
  ];
  expect(buildChatDisplayItems(items)).toEqual([
    { kind: "notice", id: "msg_process", title: "Background process exited 1 after 4s · bun test (unit)", detailLines: [], tone: "error", time: 2 },
    { kind: "notice", id: "msg_signal", title: "Background process exited on SIGTERM after 1m 1s · bun run dev", detailLines: [], tone: "muted", time: 2 },
    { kind: "notice", id: "msg_agent", title: "Agent /root/worker finished", detailLines: [], tone: "muted", time: 2 },
    { kind: "notice", id: "msg_failed", title: "Agent /root/reviewer failed", detailLines: [], tone: "error", time: 2 },
  ]);
  expect(buildChatDisplayItems(items.slice(0, 1), { showToolDetails: true })[0]).toMatchObject({
    detailLines: ["Unread output:", "1 fail", "src/a.test.ts"],
  });
});

test("synthetic provider errors are sanitized before chat presentation", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.c2VjcmV0LXBheWxvYWQ.c2lnbmF0dXJl";
  const display = buildChatDisplayItems([{
    id: "msg_legacy_provider_error" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    parts: [{
      type: "text",
      id: "part_legacy_provider_error" as PartId,
      synthetic: true,
      text: `Model request failed: token=private ${jwt} 103.151.173.205`,
    }],
  }]);

  expect(display[0]).toMatchObject({
    kind: "assistant_text",
    text: "Model request failed: token=[redacted-credential] [redacted-jwt] [redacted-ip]",
  });
  expect(JSON.stringify(display)).not.toContain("103.151.173.205");
  expect(JSON.stringify(display)).not.toContain(jwt);
});

test("synthetic failure checkpoints retain their multiline body in chat presentation", () => {
  const checkpoint = [
    "The task remains incomplete. Partial progress was saved.",
    "",
    "Failure reason: Path must stay inside the workspace: /tmp/mcp_list.py",
    "",
    "Previously saved assistant progress:",
    `- ${"retained progress ".repeat(50)}`,
    "",
    "Tool activity completed before the failure:",
    "- read: completed (/repo/src/runtime.ts)",
  ].join("\n");
  const display = buildChatDisplayItems([{
    id: "msg_failure_checkpoint" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    parts: [{
      type: "text",
      id: "part_failure_checkpoint" as PartId,
      synthetic: true,
      text: checkpoint,
    }],
  }]);

  expect(display[0]).toMatchObject({ kind: "assistant_text", text: checkpoint });
});

test("tool activity presentation carries renderer cell fields", () => {
  const display = buildChatDisplayItems([
    chatTool("git_diff_1" as ToolCallId, "git_diff", "completed", "succeeded", { title: "git_diff", detail: "src/example.ts" }, {
      output: "diff --git a/src/example.ts b/src/example.ts\n+const ok = true;",
    }),
  ], { showToolDetails: true });

  const item = display[0];
  expect(item?.kind).toBe("tool_activity");
  if (item?.kind !== "tool_activity") throw new Error("expected a tool activity");

  expect(item.activity).toMatchObject({
    mode: "block",
    title: "Read git diff src/example.ts",
    summary: "src/example.ts",
    bodyKind: "diff",
    bodyLines: ["diff --git a/src/example.ts b/src/example.ts", "+const ok = true;"],
    bodyTruncated: false,
  });
});

test("tool activity details preserve execution context from rows and fallback results", () => {
  const context = {
    executionMode: "unsandboxed",
    sandbox: "none",
    exitCode: 0,
  } as const;
  const rowCallId = "tool_execution_row" as ToolCallId;
  const rowDisplay = buildChatDisplayItems([
    chatTool(rowCallId, "bash", "completed", "succeeded", { title: "bash", command: "echo row" }, {
      executionContext: context,
    }),
  ], { showToolDetails: true });
  const fallbackCallId = "tool_execution_fallback" as ToolCallId;
  const fallbackDisplay = buildChatDisplayItems([{
    id: "msg_execution_fallback" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    parts: [
      {
        type: "tool_call",
        id: "part_execution_fallback_call" as PartId,
        callId: fallbackCallId,
        toolName: "bash",
        status: "completed",
        input: { command: "echo fallback" },
      },
      {
        type: "tool_result",
        id: "part_execution_fallback_result" as PartId,
        callId: fallbackCallId,
        output: "ok",
        executionContext: context,
      },
    ],
  }], { showToolDetails: true });

  for (const item of [rowDisplay[0], fallbackDisplay[0]]) {
    expect(item?.kind).toBe("tool_activity");
    if (item?.kind !== "tool_activity") throw new Error("expected a tool activity");
    expect(item.activity.executionContext).toEqual(context);
    expect(item.activity.details).toContainEqual({
      label: "execution",
      tone: "muted",
      lines: ["mode: unsandboxed", "sandbox: none", "exit code: 0"],
      truncated: false,
    });
  }
});

test("fallback command results treat nonzero exit codes as failures", () => {
  const callId = "tool_nonzero_fallback" as ToolCallId;
  const display = buildChatDisplayItems([{
    id: "msg_nonzero_fallback" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    parts: [
      {
        type: "tool_call",
        id: "part_nonzero_call" as PartId,
        callId,
        toolName: "bash",
        status: "completed",
        input: { command: "exit 7" },
      },
      {
        type: "tool_result",
        id: "part_nonzero_result" as PartId,
        callId,
        output: "",
        executionContext: { exitCode: 7 },
      },
    ],
  }]);

  expect(display[0]).toMatchObject({
    kind: "tool_activity",
    activity: {
      displayStatus: "failed",
      compactErrorLines: ["Command exited with code 7"],
    },
  });
});

test("live tool rows render partial input labels without exposing assistant tool parts", () => {
  const callId = "tool_live_partial" as ToolCallId;
  const display = buildChatDisplayItems([
    {
      id: "msg_live_partial" as MessageId,
      kind: "message",
      role: "assistant",
      createdAt: 1,
      parts: [
        {
          type: "tool_call",
          id: "part_live_partial" as PartId,
          callId,
          toolName: "bash",
          status: "pending",
          input: { command: "bun test" },
          displayStatus: "queued",
        },
      ],
    },
    chatTool(callId, "bash", "running", "running", { title: "bash", command: "bun test", detail: "bun test" }, {
      input: { command: "bun test" },
    }),
  ]);

  const activities = display.filter((item) => item.kind === "tool_activity");
  expect(activities).toHaveLength(1);
  expect(activities[0]).toMatchObject({
    kind: "tool_activity",
    activity: {
      id: callId,
      label: "Running bun test",
      inputSummary: { command: "bun test" },
    },
  });
  expect(display.some((item) => item.kind === "summary" && item.text.includes("tool_call"))).toBe(false);
});

test("preserves explicit assistant phases when commentary is visible", () => {
  const display = buildChatDisplayItems([{
    id: "msg_visible_phases" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    completedAt: 2,
    parts: [
      { type: "text", id: "part_visible_commentary" as PartId, text: "Checking.", phase: "commentary" },
      { type: "text", id: "part_visible_final" as PartId, text: "Done.", phase: "final_answer" },
    ],
  }]);

  expect(display).toEqual([
    {
      kind: "assistant_text",
      id: "msg_visible_phases:part_visible_commentary:0",
      text: "Checking.",
      phase: "commentary",
      time: 1,
    },
    {
      kind: "assistant_text",
      id: "msg_visible_phases:part_visible_final:1",
      text: "Done.",
      phase: "final_answer",
      time: 1,
    },
  ]);
});

test("marks every text part in the active assistant message as streaming", () => {
  const display = buildChatDisplayItems([{
    id: "msg_streaming_phases" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    parts: [
      { type: "text", id: "part_streaming_commentary" as PartId, text: "Checking.", phase: "commentary" },
      { type: "text", id: "part_streaming_final" as PartId, text: "Draft answer.", phase: "final_answer" },
    ],
  }], {
    sessionStatus: "running",
    activeToolCount: 0,
  });

  expect(display.filter((item) => item.kind === "assistant_text")).toEqual([
    expect.objectContaining({
      id: "msg_streaming_phases:part_streaming_commentary:0",
      streaming: true,
    }),
    expect.objectContaining({
      id: "msg_streaming_phases:part_streaming_final:1",
      streaming: true,
    }),
  ]);
});

test("finalized content blocks retain their completion and stop streaming while later blocks remain active", () => {
  const display = buildChatDisplayItems([{
    id: "msg_block_completion" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    parts: [
      { type: "reasoning", id: "part_completed_thinking" as PartId, text: "Finished thinking.", completion: "completed" },
      { type: "text", id: "part_cancelled_text" as PartId, text: "Partial answer.", completion: "cancelled" },
      { type: "reasoning", id: "part_failed_thinking" as PartId, text: "Partial thinking.", completion: "failed" },
      { type: "text", id: "part_completed_text" as PartId, text: "Finished answer.", completion: "completed" },
      { type: "text", id: "part_live_text" as PartId, text: "Working on another block." },
    ],
  }], { sessionStatus: "running" });

  expect(display).toHaveLength(5);
  expect(display[0]).toMatchObject({ kind: "reasoning", completion: "completed" });
  expect(display[1]).toMatchObject({ kind: "assistant_text", completion: "cancelled" });
  expect(display[2]).toMatchObject({ kind: "reasoning", completion: "failed" });
  expect(display[3]).toMatchObject({ kind: "assistant_text", completion: "completed" });
  for (const item of display.slice(0, 4)) {
    expect(item).not.toHaveProperty("active");
    expect(item).not.toHaveProperty("streaming");
  }
  expect(display[4]).toMatchObject({ streaming: true });
});

test("reasoning-only messages mark unfinished blocks active", () => {
  const display = buildChatDisplayItems([{
    id: "msg_live_thinking" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    parts: [
      { type: "reasoning", id: "part_saved_thinking" as PartId, text: "Finished.", completion: "completed" },
      { type: "reasoning", id: "part_live_thinking" as PartId, text: "Considering the next step." },
    ],
  }], { sessionStatus: "running" });

  expect(display[0]).not.toHaveProperty("active");
  expect(display[1]).toMatchObject({ kind: "reasoning", active: true });
});

test("hidden thinking preserves incomplete progress commentary", () => {
  const display = buildChatDisplayItems([{
    id: "msg_hidden_completion" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    parts: [
      { type: "reasoning", id: "part_hidden_complete" as PartId, text: "Saved thought.", completion: "completed" },
      { type: "text", id: "part_hidden_failed" as PartId, text: "Partial progress.", phase: "commentary", completion: "failed" },
    ],
  }], { sessionStatus: "running", hideThinking: true });

  expect(display).toEqual([{
    kind: "assistant_text",
    id: "msg_hidden_completion:part_hidden_failed:1",
    text: "Partial progress.",
    phase: "commentary",
    time: 1,
    completion: "failed",
  }]);
});

test("hidden thinking leaves all live and saved thinking out of the chat scrollback", () => {
  const items: ChatTranscriptItem[] = Array.from({ length: 50 }, (_, index) => ({
    id: `msg_thinking_${index}` as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: index,
    ...(index < 49 ? { completedAt: index + 1 } : {}),
    parts: [{ type: "reasoning", id: `part_thinking_${index}` as PartId, text: "Working through the task." }],
  }));

  expect(buildChatDisplayItems(items, { hideThinking: true, sessionStatus: "idle" })).toEqual([]);
  const running = buildChatDisplayItems(items, { hideThinking: true, sessionStatus: "running" });
  expect(running).toEqual([]);
  expect(buildChatDisplayItems(items, { hideThinking: false, sessionStatus: "idle" })).toHaveLength(50);
});

test("hideThinking keeps commentary and the final answer beside tool calls", () => {
  const callId = "tool_phase_visibility" as ToolCallId;
  const display = buildChatDisplayItems([{
    id: "msg_phase_visibility" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    parts: [
      { type: "text", id: "part_phase_commentary" as PartId, text: "Checking.", phase: "commentary" },
      {
        type: "tool_call",
        id: "part_phase_tool" as PartId,
        callId,
        toolName: "read",
        status: "pending",
      },
      { type: "text", id: "part_phase_final" as PartId, text: "Done.", phase: "final_answer" },
    ],
  }], {
    hideThinking: true,
    sessionStatus: "running",
    activeToolCount: 0,
  });

  expect(display).toEqual([
    {
      kind: "assistant_text",
      id: "msg_phase_visibility:part_phase_commentary:0",
      text: "Checking.",
      phase: "commentary",
      streaming: true,
      time: 1,
    },
    {
      kind: "assistant_text",
      id: "msg_phase_visibility:part_phase_final:2",
      text: "Done.",
      phase: "final_answer",
      streaming: true,
      time: 1,
    },
  ]);
});

test("hideThinking never classifies phase-less assistant text as thinking", () => {
  const display = buildChatDisplayItems([{
    id: "msg_unclassified_visibility" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    completedAt: 2,
    parts: [
      { type: "reasoning", id: "part_hidden_reasoning" as PartId, text: "Internal reasoning." },
      { type: "text", id: "part_hidden_commentary" as PartId, text: "Checking.", phase: "commentary" },
      { type: "text", id: "part_visible_unclassified" as PartId, text: "Provider text." },
      { type: "text", id: "part_visible_answer" as PartId, text: "Done.", phase: "final_answer" },
    ],
  }], { hideThinking: true });

  expect(display).toEqual([
    { kind: "assistant_text", id: "msg_unclassified_visibility:part_hidden_commentary:1", text: "Checking.", phase: "commentary", time: 1 },
    {
      kind: "assistant_text",
      id: "msg_unclassified_visibility:part_visible_unclassified:2",
      text: "Provider text.",
      time: 1,
    },
    {
      kind: "assistant_text",
      id: "msg_unclassified_visibility:part_visible_answer:3",
      text: "Done.",
      phase: "final_answer",
      time: 1,
    },
  ]);
});

test("empty opaque reasoning stays hidden while the final answer remains visible", () => {
  const display = buildChatDisplayItems([{
    id: "msg_opaque_reasoning" as MessageId,
    kind: "message",
    role: "assistant",
    createdAt: 1,
    parts: [
      { type: "reasoning", id: "part_opaque_reasoning" as PartId, text: "", redacted: true },
      { type: "text", id: "part_opaque_answer" as PartId, text: "Done.", phase: "final_answer" },
    ],
  }]);

  expect(display).toHaveLength(1);
  expect(display[0]).toMatchObject({ kind: "assistant_text", text: "Done." });
});

test("exploration groups contain only consecutive successes and retain failures", () => {
  const display = buildChatDisplayItems([
    chatTool("read_done_1" as ToolCallId, "read", "completed", "succeeded", { title: "read", path: "package.json", detail: "package.json" }),
    chatTool("grep_done_1" as ToolCallId, "grep", "completed", "succeeded", { title: "grep", pattern: "TODO", scope: "apps/tui", detail: "TODO in apps/tui" }),
    chatTool("grep_failed" as ToolCallId, "grep", "failed", "failed", { title: "grep", pattern: "TODO", scope: "apps/tui", detail: "TODO in apps/tui" }, {
      error: "grep failed",
      output: "SECRET_GREP_OUTPUT",
    }),
    chatTool("glob_done_2" as ToolCallId, "glob", "completed", "succeeded", { title: "glob", pattern: "*.tsx", path: "apps/tui/src", detail: "*.tsx under apps/tui/src" }),
    chatTool("read_done_2" as ToolCallId, "read", "completed", "succeeded", { title: "read", path: "README.md", detail: "README.md" }),
  ]);

  expect(display).toHaveLength(3);
  expect(display[0]).toMatchObject({
    kind: "tool_group",
    label: "Explored 1 file, searched 1 pattern",
    activities: [
      { id: "read_done_1", displayStatus: "succeeded" },
      { id: "grep_done_1", displayStatus: "succeeded" },
    ],
  });
  expect(display[1]).toMatchObject({
    kind: "tool_activity",
    activity: {
      id: "grep_failed",
      displayStatus: "failed",
      compactErrorLines: ["Search failed: apps/tui"],
    },
  });
  expect(display[2]).toMatchObject({
    kind: "tool_group",
    label: "Explored 1 file, listed 1 path",
    activities: [
      { id: "glob_done_2", displayStatus: "succeeded" },
      { id: "read_done_2", displayStatus: "succeeded" },
    ],
  });
});

test("exploration group labels surface exact no-match results", () => {
  const display = buildChatDisplayItems([
    chatTool("grep_empty" as ToolCallId, "grep", "completed", "succeeded", { title: "grep", pattern: "missing", scope: "apps/tui" }, {
      output: "(no matches)",
    }),
    chatTool("glob_done" as ToolCallId, "glob", "completed", "succeeded", { title: "glob", pattern: "*.tsx", path: "apps/tui/src" }, {
      output: "apps/tui/src/index.tsx",
    }),
  ]);

  expect(display).toHaveLength(1);
  expect(display[0]).toMatchObject({
    kind: "tool_group",
    label: "Explored searched 1 pattern, listed 1 path · No matches",
  });
});

function chatTool(
  id: ToolCallId,
  toolName: string,
  status: Extract<ChatTranscriptItem, { kind: "tool" }>["status"],
  displayStatus: Extract<ChatTranscriptItem, { kind: "tool" }>["displayStatus"],
  inputSummary: Extract<ChatTranscriptItem, { kind: "tool" }>["inputSummary"],
  extra: Partial<Pick<Extract<ChatTranscriptItem, { kind: "tool" }>, "output" | "error" | "input" | "executionContext">> = {},
): Extract<ChatTranscriptItem, { kind: "tool" }> {
  return {
    id,
    kind: "tool",
    toolName,
    status,
    displayStatus,
    waitingForApproval: displayStatus === "waiting_permission",
    updatedAt: 1,
    inputSummary,
    ...extra,
  };
}
