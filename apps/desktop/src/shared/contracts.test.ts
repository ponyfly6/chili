import { describe, expect, test } from "bun:test";
import { normalizePersistedError, SESSION_TITLE_MAX_CHARS } from "@chili/protocol";
import { presentSession } from "../renderer/view-model.js";
import {
  DESKTOP_INVOKE_CLOSING_RESPONSE,
  desktopJsonUtf8Bytes,
  parseDesktopEvent,
  parseDesktopEventAck,
  parseDesktopEventEnvelope,
  parseDesktopEventReady,
  parseDesktopInvokeResponse,
  parseDesktopRequest,
  parseDesktopResponse,
  parseDesktopState,
} from "./contracts.js";

describe("desktop IPC contracts", () => {
  test("validates project-scoped history cursors and rejects response scope mismatches", () => {
    const request = { type: "session.history", sessionId: "session_1", projectId: "project_1", beforeEventId: "event_1" } as const;
    expect(parseDesktopRequest(request)).toEqual(request);
    const snapshot = { sessionId: "session_1", events: [], agents: [], pendingApprovals: [], pendingInputs: [], nextBeforeEventId: "event_0" };
    expect(parseDesktopResponse(request, snapshot)).toEqual(snapshot);
    for (const cursor of ["", "__proto__", "x".repeat(513), "event\n1", 123]) {
      expect(() => parseDesktopRequest({ ...request, beforeEventId: cursor })).toThrow();
      expect(() => parseDesktopResponse(request, { ...snapshot, nextBeforeEventId: cursor })).toThrow();
    }
    expect(() => parseDesktopResponse(request, { ...snapshot, sessionId: "other" })).toThrow("sessionId");
    expect(() => parseDesktopRequest({ ...request, limit: 100_000 })).toThrow();
  });

  test("preload accepts scoped outline and jump requests and validates their replies", () => {
    const scope = { projectId: "proj", sessionId: "root", targetSessionId: "child" };
    const outline = { type: "conversation.outline", ...scope } as const;
    const jump = { type: "conversation.page", ...scope, throughMessageId: "start", beforeMessageId: "end" } as const;
    expect(parseDesktopRequest(outline)).toEqual(outline);
    expect(parseDesktopRequest(jump)).toEqual(jump);
    expect(() => parseDesktopRequest({ ...jump, throughMessageId: "" })).toThrow();
    expect(() => parseDesktopInvokeResponse(outline, { sessionId: "root", turns: [] })).toThrow("sessionId");
    expect(parseDesktopInvokeResponse(outline, { sessionId: "child", turns: [] }).turns).toEqual([]);
    const message = { sessionId: "child", id: "m", role: "assistant", createdAt: 0, parts: [] };
    const messages = Array.from({ length: 600 }, (_, i) => ({ ...message, id: String(i) }));
    expect(parseDesktopInvokeResponse(jump, { sessionId: "child", messages }).messages).toHaveLength(600);
    expect(() => parseDesktopInvokeResponse(jump, { sessionId: "child", messages: [...messages, message] })).toThrow();
  });

  test("reasoning duration round-trips through history and live IPC", () => {
    const sessionId = "session_1";
    const messageId = "message_1";
    const request = { type: "conversation.message", sessionId, messageId } as const;
    const history = (part: Record<string, unknown>) => parseDesktopResponse(request, {
      id: messageId, sessionId, role: "assistant", createdAt: 0, parts: [{ id: "p", text: "thought", hasMore: false, ...part }],
    });
    const live = (event: string, part: Record<string, unknown>) => parseDesktopEvent({
      type: "runtime.event", event: runtimeEnvelope(event, { messageId, part: { id: "p", messageId, sessionId, text: "thought", completion: "completed", ...part } }, "e"),
    });
    for (const durationMs of [0, 6000]) {
      const part = { type: "reasoning", durationMs };
      expect(history(part)).toMatchObject({ parts: [part] });
      expect(live("message.part_committed", part)).toMatchObject({ event: { payload: { part } } });
    }
    expect(history({ type: "reasoning" }).parts[0]).not.toHaveProperty("durationMs");
    for (const part of [
      ...[-1, 1.5, "6000", null, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1].map((durationMs) => ({ type: "reasoning", durationMs })),
      { type: "text", durationMs: 0 },
    ]) {
      expect(() => history(part)).toThrow();
      expect(() => live("message.part_added", part)).toThrow();
      expect(() => live("message.part_committed", part)).toThrow();
    }
  });

  test("identifies child sessions through Agent metadata", () => {
    const row = { id: "session_1", cwd: "/repo", status: "active", createdAt: 1, updatedAt: 2 };
    const agent = { parentSessionId: "root", name: "child", path: "/root/child", policy: {} };
    expect<unknown>(parseDesktopResponse({ type: "sessions.list" }, [row, { ...row, id: "child", agent }]))
      .toEqual([row, { ...row, id: "child", agent }]);
    expect(() => parseDesktopResponse({ type: "sessions.list" }, [{ ...row, agent: { ...agent, parentSessionId: "__proto__" } }])).toThrow();
    expect(() => parseDesktopResponse({ type: "sessions.list" }, [{ ...row, agent: { ...agent, name: "other" } }])).toThrow();
  });

  test("accepts compact model audit references and rejects malformed resolved identities", () => {
    const prepared = runtimeEnvelope("model.request_prepared", {
      turnId: "turn_1", requestId: "request_1", attempt: 1, contentVersion: "sha256:content",
    }, "prepared_1");
    const resolved = runtimeEnvelope("model.request_identity", {
      turnId: "turn_1", requestId: "request_1", attempt: 1,
      identity: { provider: "test", model: "test-model", profileId: "profile-a", credentialVersion: "sha256:credential" },
    }, "identity_1");
    for (const event of [prepared, resolved]) {
      expect(parseDesktopEvent({ type: "runtime.event", event })).toMatchObject({ type: "runtime.event", event });
    }
    expect(() => parseDesktopEvent({ type: "runtime.event", event: {
      ...prepared, payload: { turnId: "turn_1", requestId: "request_1", attempt: 1 },
    } })).toThrow("contentVersion");
    expect(() => parseDesktopEvent({ type: "runtime.event", event: {
      ...resolved, payload: { ...resolved.payload, identity: { provider: "test", model: 5 } },
    } })).toThrow("model");
    expect(() => parseDesktopEvent({ type: "runtime.event", event: {
      ...resolved, payload: { ...resolved.payload, identity: { provider: "test", model: "test-model", accessToken: "fake-secret" } },
    } })).toThrow("unsupported field");
  });

  test("accepts background process events through protocol validation", () => {
    const running = { sessionId: "session_1", processId: "process_1", command: "bun test", cwd: "/repo", startedAt: 1, status: "running" };
    const settled = { ...running, status: "exited", finishedAt: 2, exitCode: 0 };
    for (const event of [
      runtimeEnvelope("process.started", running, "process_started"),
      runtimeEnvelope("process.settled", settled, "process_settled"),
      runtimeEnvelope("process.snapshot", { processes: [running, settled] }, "process_snapshot"),
    ]) {
      expect(parseDesktopEvent({ type: "runtime.event", event })).toMatchObject({ type: "runtime.event", event });
    }
    expect(() => parseDesktopEvent({ type: "runtime.event", event: runtimeEnvelope("process.settled", { ...running, status: "exited" }, "bad_settled") })).toThrow("finishedAt");
  });

  test("validates execution identity for both new and legacy session binding events", () => {
    const identity = {
      profileId: "profile-a", profilePath: "/tmp/profile-a", authPath: "/tmp/profile-a/auth.json",
      projectId: "project-a", projectRoot: "/tmp/project-a",
      workspaceId: "workspace-a", workspaceRoot: "/tmp/project-a/worktree",
    };
    for (const type of ["session.created", "session.identity_bound"]) {
      const event = runtimeEnvelope(type, { sessionId: "session_1", cwd: "/tmp", identity }, `${type}_1`);
      expect(parseDesktopEvent({ type: "runtime.event", event })).toMatchObject({ type: "runtime.event", event });
      expect(() => parseDesktopEvent({ type: "runtime.event", event: {
        ...event, payload: { ...event.payload, identity: { ...identity, workspaceId: 4 } },
      } })).toThrow("workspaceId");
    }
    expect(() => parseDesktopEvent({ type: "runtime.event", event:
      runtimeEnvelope("session.identity_bound", { sessionId: "other-session", identity }, "binding_1"),
    })).toThrow("sessionId");
  });

  test("validates project-scoped requests and bounded project summaries", () => {
    const request = { type: "session.stop", projectId: "project-a", sessionId: "session-1" } as const;
    expect(parseDesktopRequest(request)).toEqual(request);
    expect(parseDesktopRequest({ type: "workspace.activate", id: "project-b" })).toEqual({ type: "workspace.activate", id: "project-b" });
    expect(() => parseDesktopRequest({ ...request, projectId: "../outside" })).toThrow();
    expect(() => parseDesktopRequest({ type: "workspace.activate", id: "project-b", path: "/arbitrary" })).toThrow();
    const project = { id: "project-a", path: "/a", phase: "healthy" as const, runningCount: 1, attentionCount: 0,
      tasksLoaded: true, recentTasks: [{ id: "session-1", title: "Task A", status: "active" as const, updatedAt: 1 }], pinnedTasks: [{ id: "session-1", title: "Task A" }] };
    const state = { projectId: "project-a", workspace: "/a", projects: [project], sidecar: { phase: "healthy" as const, attempt: 0 }, queuedBySession: {} };
    expect(parseDesktopState(state)).toEqual(state);
    expect(() => parseDesktopState({ ...state, workspace: "/b" })).toThrow("Active project");
    expect(() => parseDesktopState({ ...state, projects: [project, project] })).toThrow("Duplicate projects");
    expect(() => parseDesktopState({ ...state, projects: Array(65).fill(project) })).toThrow("project list");
    expect(() => parseDesktopState({ ...state, projects: [{ ...project, runningCount: -1 }] })).toThrow();
    expect(() => parseDesktopState({ ...state, projects: [{ ...project, recentTasks: Array(9).fill(project.recentTasks[0]) }] })).toThrow("project tasks");
    expect(() => parseDesktopState({ ...state, projects: [{ ...project, pinnedTasks: Array(51).fill(project.pinnedTasks[0]) }] })).toThrow("pinned tasks");
    expect(parseDesktopRequest({ type: "project.pin", id: "project-a", sessionId: "session-1", title: "Task A", pinned: true }))
      .toEqual({ type: "project.pin", id: "project-a", sessionId: "session-1", title: "Task A", pinned: true });
    expect(parseDesktopRequest({ type: "project.open", id: "project-a", app: "cursor" })).toEqual({ type: "project.open", id: "project-a", app: "cursor" });
    expect(parseDesktopRequest({ type: "session.fork", sessionId: "session-1" })).toEqual({ type: "session.fork", sessionId: "session-1" });
    expect(() => parseDesktopRequest({ type: "session.fork", sessionId: "session-1", title: "x" })).toThrow();
    // Only known apps; a renderer can never name an arbitrary executable or path.
    expect(() => parseDesktopRequest({ type: "project.open", id: "project-a", app: "/bin/sh" })).toThrow();
    expect(() => parseDesktopRequest({ type: "project.reveal", id: "project-a", path: "/etc" })).toThrow();
    expect(parseDesktopResponse({ type: "project.openers" }, ["vscode", "terminal"])).toEqual(["vscode", "terminal"]);
    expect(() => parseDesktopResponse({ type: "project.openers" }, ["finder"])).toThrow();
    expect(parseDesktopEvent({ type: "queue.changed", projectId: "project-b", sessionId: "session-1", count: 2 }))
      .toEqual({ type: "queue.changed", projectId: "project-b", sessionId: "session-1", count: 2 });
  });

  test("parses project file requests and validates the editor, literal path, line and open result", () => {
    const request = { type: "project.openFile", id: "project-a", app: "vscode", path: " source #1.ts " } as const;
    expect(parseDesktopRequest(request)).toEqual(request);
    for (const line of [1, 10_000_000]) {
      const absolute = { ...request, app: "cursor", path: "/repo/雪.ts", line } as const;
      expect(parseDesktopRequest(absolute)).toEqual(absolute);
    }
    for (const change of [
      { id: undefined }, { id: "../repo" }, { app: "terminal" }, { path: "" }, { path: "   " }, { path: 1 },
      { path: "a".repeat(4_097) }, { path: "\nfile.ts" }, { path: "file.ts\t" }, { path: "a\u0085b" }, { url: "file:///repo" },
    ]) expect(() => parseDesktopRequest({ ...request, ...change })).toThrow();
    for (const line of [0, -1, 1.5, NaN, Infinity, 10_000_001, 2 ** 53, "42", null]) {
      expect(() => parseDesktopRequest({ ...request, line })).toThrow();
    }
    expect(parseDesktopResponse(request, { opened: true })).toEqual({ opened: true });
    expect(parseDesktopResponse(request, { opened: false })).toEqual({ opened: false });
    for (const value of [{}, { opened: "yes" }, { opened: true, path: "/repo" }]) {
      expect(() => parseDesktopResponse(request, value)).toThrow();
    }
  });

  test("validates appearance preferences and rejects arbitrary settings at the IPC boundary", () => {
    expect(parseDesktopRequest({ type: "appearance.get" })).toEqual({ type: "appearance.get" });
    for (const theme of ["system", "dark", "light"] as const) {
      const appearance = { theme, palette: "mist", font: "system", textSize: "default" } as const;
      expect(parseDesktopRequest({ type: "appearance.set", theme })).toEqual({ type: "appearance.set", theme });
      expect(parseDesktopResponse({ type: "appearance.get" }, appearance)).toEqual(appearance);
      expect(parseDesktopResponse({ type: "appearance.set", theme }, appearance)).toEqual(appearance);
    }
    expect(parseDesktopRequest({ type: "appearance.set", palette: "paper", font: "rounded", textSize: "large" }))
      .toEqual({ type: "appearance.set", palette: "paper", font: "rounded", textSize: "large" });
    for (const field of ["palette", "font", "textSize"]) {
      expect(() => parseDesktopRequest({ type: "appearance.set", [field]: "unknown" })).toThrow();
      expect(() => parseDesktopResponse({ type: "appearance.get" }, { theme: "light", palette: "mist", font: "system", textSize: "default", [field]: "unknown" })).toThrow();
    }
    expect(() => parseDesktopRequest({ type: "appearance.set" })).toThrow();
    expect(() => parseDesktopRequest({ type: "appearance.set", theme: "unknown" })).toThrow();
    expect(() => parseDesktopRequest({ type: "appearance.set", theme: "light", path: "/tmp/settings" })).toThrow();
    expect(() => parseDesktopResponse({ type: "appearance.get" }, { theme: "unknown" })).toThrow();
    expect(() => parseDesktopResponse({ type: "appearance.get" }, { theme: "light", path: "/tmp/settings" })).toThrow();
  });

  test("turns the resolved shutdown sentinel into a renderer-local rejection", () => {
    expect(() => parseDesktopInvokeResponse(
      { type: "app.state" },
      DESKTOP_INVOKE_CLOSING_RESPONSE,
    )).toThrow("Desktop is closing");
    expect(() => parseDesktopInvokeResponse(
      { type: "app.state" },
      { ...DESKTOP_INVOKE_CLOSING_RESPONSE, unexpected: true },
    )).toThrow("Unexpected request field: unexpected");
  });

  test("accepts a typed session send request", () => {
    expect(parseDesktopRequest({
      type: "session.send",
      sessionId: "session_1",
      text: "continue",
      mode: "steer",
    })).toEqual({ type: "session.send", sessionId: "session_1", text: "continue", mode: "steer" });
  });

  test("validates the complete New Task control surface", () => {
    expect(parseDesktopRequest({
      type: "sessions.create",
      title: "Overnight",
      prompt: "finish the release",
      modelSelection: { provider: "openai", model: "gpt-5" },
      reasoningLevel: "high",
      serviceTier: "fast",
      permissionProfile: "auto-review",
      delegationPolicy: "proactive",
    })).toMatchObject({
      type: "sessions.create",
    });
    expect(() => parseDesktopRequest({
      type: "sessions.create",
      prompt: "work",
      permissionProfile: "unrestricted",
    })).toThrow("unsupported value");
  });

  test("accepts review instructions and an independent reviewer model without legacy permission modes", () => {
    const request = {
      type: "permissions.set",
      profile: "auto-review",
      reviewInstructions: "Allow routine project work. Reject unrelated destructive operations.",
      reviewerModel: { provider: "local", model: "reviewer" },
    } as const;
    expect(parseDesktopRequest(request)).toEqual(request);
    expect(parseDesktopRequest({ type: "permissions.set", profile: "full-access", reviewerModel: null }))
      .toEqual({ type: "permissions.set", profile: "full-access", reviewerModel: null });
    expect(() => parseDesktopRequest({ type: "permissions.set", profile: "default" })).toThrow();
    expect(() => parseDesktopRequest({ type: "sessions.create", permissionProfile: "default" })).toThrow();
    expect(() => parseDesktopRequest({ type: "approval.resolve", approvalId: "approval_1", decision: "allow_once" })).toThrow();
    expect(() => parseDesktopRequest({ ...request, reviewInstructions: 42 })).toThrow();
    expect(() => parseDesktopRequest({ ...request, reviewInstructions: "" })).toThrow();
    expect(() => parseDesktopRequest({ ...request, reviewInstructions: "x".repeat(32_001) })).toThrow();
    expect(() => parseDesktopRequest({ ...request, reviewerModel: { provider: "local" } })).toThrow();
    expect(() => parseDesktopRequest({ ...request, permissions: [{ permission: "bash", action: "allow" }] })).toThrow();
  });

  test("exports one shared canonical session title limit", () => {
    expect(SESSION_TITLE_MAX_CHARS).toBe(120);
  });

  test("validates project-scoped conversation deletion requests and responses", () => {
    const request = { type: "session.delete", sessionId: "session_1", projectId: "project_1" } as const;
    expect(parseDesktopRequest(request)).toEqual(request);
    expect(parseDesktopResponse(request, { deleted: true })).toEqual({ deleted: true });
    expect(() => parseDesktopRequest({ ...request, sessionId: "" })).toThrow();
    expect(() => parseDesktopRequest({ ...request, path: "/repo" })).toThrow();
    expect(() => parseDesktopResponse(request, { deleted: "true" })).toThrow();
    expect(() => parseDesktopResponse(request, { deleted: true, path: "/repo" })).toThrow();
  });

  test("enforces the runtime's canonical 120-character session title limit", () => {
    const maximumTitle = "x".repeat(SESSION_TITLE_MAX_CHARS);
    const overLimitTitle = `${maximumTitle}x`;

    expect(parseDesktopRequest({
      type: "sessions.create",
      title: maximumTitle,
    })).toMatchObject({ title: maximumTitle });
    expect(parseDesktopRequest({
      type: "session.rename",
      sessionId: "session_1",
      title: maximumTitle,
    })).toMatchObject({ title: maximumTitle });
    expect(() => parseDesktopRequest({
      type: "sessions.create",
      title: overLimitTitle,
    })).toThrow("120");
    expect(() => parseDesktopRequest({
      type: "session.rename",
      sessionId: "session_1",
      title: overLimitTitle,
    })).toThrow("120");
  });

  test("normalizes session title whitespace at the Desktop request boundary", () => {
    expect(parseDesktopRequest({
      type: "sessions.create",
      title: "  Overnight   Release\nconsole  ",
    })).toMatchObject({ title: "Overnight Release console" });
    expect(parseDesktopRequest({
      type: "session.rename",
      sessionId: "session_1",
      title: "  Overnight   Release\nconsole  ",
    })).toMatchObject({ title: "Overnight Release console" });
    expect(() => parseDesktopRequest({
      type: "sessions.create",
      title: " \n\t ",
    })).toThrow("empty");
  });

  test("validates aggregate desktop session configuration", () => {
    const request = parseDesktopRequest({ type: "session.config.get", sessionId: "session_1" });
    expect(parseDesktopResponse(request, {
      model: {
        sessionId: "session_1",
        availableReasoningLevels: ["low", "high"],
        models: [{ provider: "openai", model: "gpt-5", available: true }],
        modelSelection: { provider: "openai", model: "gpt-5" },
        reasoningLevel: "high",
        serviceTier: "fast",
      },
      permission: {
        profile: "auto-review",
        reviewInstructions: "Allow authorized work and reject destructive actions outside its scope.",
        defaultReviewInstructions: "Allow authorized work and reject destructive actions outside its scope.",
        profiles: [
          { id: "auto-review", label: "Auto review", description: "Review tool actions", current: true },
          { id: "full-access", label: "Full access", description: "Execute tools directly", current: false },
        ],
      },
      delegation: { sessionId: "session_1", policy: "proactive", source: "session" },
      mcp: {
        servers: [{ name: "github", status: "running", enabled: true, toolCount: 4 }],
        summary: { total: 1, running: 1, disabled: 0, authRequired: 0, errored: 0 },
      },
    })).toMatchObject({
      model: { sessionId: "session_1", reasoningLevel: "high" },
      delegation: { policy: "proactive" },
      mcp: { summary: { running: 1 } },
    });
  });

  test("rejects unknown operations, fields, and invalid answers", () => {
    expect(() => parseDesktopRequest({ type: "shell.exec", command: "rm" })).toThrow();
    expect(() => parseDesktopRequest({ type: "app.state", token: "secret" })).toThrow("Unexpected request field");
    expect(() => parseDesktopRequest({ type: "user-input.resolve", inputId: "input_1", answers: {} })).toThrow("between 1 and 3");
    expect(() => parseDesktopRequest({
      type: "user-input.resolve",
      inputId: "input_1",
      answers: { one: ["1"], two: ["2"], three: ["3"], four: ["4"] },
    })).toThrow("between 1 and 3");
  });

  test("rejects prototype property names in answer and queued-session maps", () => {
    const protoAnswer = JSON.parse(
      '{"type":"user-input.resolve","inputId":"input_1","answers":{"__proto__":["polluted"]}}',
    ) as unknown;
    const constructorAnswer = JSON.parse(
      '{"type":"user-input.resolve","inputId":"input_1","answers":{"constructor":["polluted"]}}',
    ) as unknown;
    const protoQueue = JSON.parse(
      '{"sidecar":{"phase":"healthy","attempt":0},"queuedBySession":{"__proto__":1}}',
    ) as unknown;

    expect(() => parseDesktopRequest(protoAnswer)).toThrow("prototype property name");
    expect(() => parseDesktopRequest(constructorAnswer)).toThrow("prototype property name");
    expect(() => parseDesktopState(protoQueue)).toThrow("prototype property name");
    expect(() => parseDesktopEvent({ type: "queue.changed", sessionId: "constructor", count: 1 })).toThrow(
      "prototype property name",
    );
    expect((Object.prototype as { polluted?: unknown }).polluted).toBeUndefined();
  });

  test("rejects prototype property names in every external object-key identifier", () => {
    expect(() => parseDesktopRequest({ type: "session.snapshot", sessionId: "__proto__" })).toThrow(
      "prototype property name",
    );
    expect(() => parseDesktopEvent({
      type: "runtime.event",
      event: {
        id: "event_1",
        type: "message.created",
        time: 1,
        sessionId: "session_1",
        payload: { messageId: "constructor", role: "assistant" },
      },
    })).toThrow("prototype property name");
    expect(() => parseDesktopEvent({
      type: "runtime.event",
      event: {
        id: "event_2",
        type: "tool.call_started",
        time: 1,
        sessionId: "session_1",
        payload: { turnId: "turn_1", callId: "prototype", toolName: "read", input: {} },
      },
    })).toThrow("prototype property name");
    expect(() => parseDesktopEvent({
      type: "runtime.event",
      event: {
        id: "event_3",
        type: "message.part_added",
        time: 1,
        sessionId: "session_1",
        payload: { messageId: "message_1", part: {
          id: "part_compaction", messageId: "message_1", sessionId: "session_1", type: "compaction",
          boundaryMessageId: "message_boundary", reason: "manual", sourceMessageIds: ["__proto__"],
        } },
      },
    })).toThrow("prototype property name");
    expect(() => parseDesktopEvent({
      type: "runtime.event",
      event: {
        id: "event_4",
        type: "message.part_added",
        time: 1,
        sessionId: "session_1",
        payload: {
          messageId: "message_1",
          part: { id: "constructor", messageId: "message_1", sessionId: "session_1", type: "text", text: "x" },
        },
      },
    })).toThrow("prototype property name");
  });

  test("accepts identifier-like fields inside opaque tool and snapshot provider data", () => {
    const opaqueEvent = {
      id: "event_opaque",
      type: "tool.call_started",
      time: 1,
      sessionId: "session_1",
      payload: {
        turnId: "turn_1",
        callId: "call_1",
        toolName: "provider_tool",
        input: { userId: 42, provider: { responseId: 7, metadata: { taskId: false } } },
      },
    };
    expect(parseDesktopEvent({ type: "runtime.event", event: opaqueEvent })).toMatchObject({
      event: { payload: { input: { userId: 42 } } },
    });

    const request = parseDesktopRequest({ type: "session.snapshot", sessionId: "session_1" });
    expect(parseDesktopResponse(request, {
      sessionId: "session_1",
      events: [opaqueEvent],
      agents: [{ agentId: "session_child", name: "research", path: "/root/research", parentAgentId: "session_1", state: "idle" }],
      pendingApprovals: [],
      pendingInputs: [],
    })).toMatchObject({
      sessionId: "session_1",
      events: [{ payload: { input: { userId: 42 } } }],
      agents: [{ agentId: "session_child" }],
    });
  });

  test("validates the unified Agent snapshot and rejects old active task shapes", () => {
    const request = parseDesktopRequest({ type: "session.snapshot", sessionId: "session_1" });
    const agent = { agentId: "session_child", name: "research", path: "/root/research", parentAgentId: "session_1", state: "running" };
    const snapshot = { sessionId: "session_1", events: [], agents: [agent], pendingApprovals: [], pendingInputs: [] };
    expect(parseDesktopResponse(request, snapshot)).toMatchObject({ agents: [agent] });
    for (const field of ["agentId", "parentAgentId"]) {
      expect(() => parseDesktopResponse(request, { ...snapshot, agents: [{ ...agent, [field]: "__proto__" }] })).toThrow("prototype property name");
    }
    expect(() => parseDesktopResponse(request, { ...snapshot, agents: [{ ...agent, state: "completed" }] })).toThrow("agent.state");
    expect(() => parseDesktopResponse(request, { ...snapshot, agents: [{ ...agent, taskId: "task_legacy" }] })).toThrow("Unexpected request field");
    expect(() => parseDesktopResponse(request, { ...snapshot, agents: Array(2_001).fill(agent) })).toThrow("snapshot agents");
    expect(() => parseDesktopResponse(request, { ...snapshot, agents: undefined })).toThrow();
    expect(() => parseDesktopResponse(request, { ...snapshot, tasks: [] })).toThrow("Unexpected request field");
    expect(() => parseDesktopResponse(request, { ...snapshot, agentTree: { nodes: [] } })).toThrow("Unexpected request field");
  });

  test("Agent IPC preserves caller scope, input budgets, and exact response identity", () => {
    const request = { type: "agent.send" as const, sessionId: "session_1", agentId: "session_child", text: "Continue the inspection" };
    expect(parseDesktopRequest(request)).toEqual(request);
    expect(parseDesktopRequest({ ...request, mode: "steer", projectId: "project_1" })).toMatchObject({ mode: "steer", projectId: "project_1" });
    expect(() => parseDesktopRequest({ ...request, mode: "start" })).toThrow("mode");
    expect(() => parseDesktopRequest({ ...request, text: "x".repeat(200_001) })).toThrow("200000");
    expect(() => parseDesktopRequest({ ...request, policy: { allowedTools: ["bash"] } })).toThrow("Unexpected request field");
    for (const field of ["sessionId", "agentId"]) {
      expect(() => parseDesktopRequest({ ...request, [field]: "constructor" })).toThrow("prototype property name");
    }
    const parsed = parseDesktopRequest(request);
    expect(parseDesktopResponse(parsed, { agentId: "session_child", inputId: "input_1" })).toEqual({ agentId: "session_child", inputId: "input_1" });
    expect(() => parseDesktopResponse(parsed, { agentId: "session_other", inputId: "input_1" })).toThrow("different agentId");
    expect(() => parseDesktopResponse(parsed, { agentId: "session_child" })).toThrow("inputId");
    expect(() => parseDesktopResponse(parsed, { agentId: "session_child", inputId: "__proto__" })).toThrow("prototype property name");
    for (const type of ["agent.stop", "agent.resume"] as const) {
      const control = parseDesktopRequest({ type, sessionId: "session_1", agentId: "session_child" });
      expect(parseDesktopResponse(control, { agentId: "session_child" })).toEqual({ agentId: "session_child" });
    }
    const stop = parseDesktopRequest({ type: "agent.stop", sessionId: "session_1", agentId: "session_child" });
    expect(() => parseDesktopResponse(stop, { agentId: "session_child", inputId: "input_1" })).toThrow("Unexpected request field");
    const resume = parseDesktopRequest({ type: "agent.resume", sessionId: "session_1", agentId: "session_child" });
    expect(parseDesktopResponse(resume, { agentId: "session_child", inputId: "input_resumed" })).toMatchObject({ inputId: "input_resumed" });
  });

  test("new Session identity and durable input references receive protocol and map-key validation", () => {
    const agent = { parentSessionId: "session_parent", name: "child", path: "/root/child", policy: { writeScope: [] } };
    const created = runtimeEnvelope("session.created", { sessionId: "session_1", cwd: "/repo", agent }, "created_agent");
    expect(parseDesktopEvent({ type: "runtime.event", event: created })).toMatchObject({ event: { payload: { agent } } });
    expect(() => parseDesktopEvent({ type: "runtime.event", event: { ...created, payload: { ...created.payload, agent: { ...agent, parentSessionId: "__proto__" } } } })).toThrow("prototype property name");
    expect(() => parseDesktopEvent({ type: "runtime.event", event: { ...created, payload: { ...created.payload, agent: { ...agent, policy: { sessionAccess: "child" } } } } })).toThrow();
    const receipt = { inputId: "input_1", submissionId: "submission_1", sessionId: "session_1", mode: "queue", state: "settled", revision: 3, sequence: 1, text: "inspect", acceptedAt: 1, updatedAt: 2, outcome: "completed", resultMessageId: "message_result" };
    const queue = { sessionId: "session_1", paused: false, revision: 3, pendingCount: 0, interruptedCount: 0, items: [receipt] };
    const queueEvent = runtimeEnvelope("session.input_queue_changed", queue, "queue_event");
    expect(parseDesktopEvent({ type: "runtime.event", event: queueEvent })).toMatchObject({ event: { payload: queue } });
    expect(() => parseDesktopEvent({ type: "runtime.event", event: { ...queueEvent, payload: { ...queue, items: [{ ...receipt, resultMessageId: "constructor" }] } } })).toThrow("prototype property name");
    expect(() => parseDesktopEvent({ type: "runtime.event", event: { ...queueEvent, payload: { ...queue, items: [{ ...receipt, sessionId: "session_other" }] } } })).toThrow();
  });

  test("rejects retired workflow events while preserving ordinary message history", () => {
    const request = { type: "session.snapshot", sessionId: "session_1" } as const;
    const snapshot = { sessionId: "session_1", agents: [], pendingApprovals: [], pendingInputs: [] };
    for (const retired of [
      runtimeEnvelope("agent.spawned", { runId: "run_old", path: "/root/worker", taskName: "worker" }, "retired_agent"),
      runtimeEnvelope("team.task_updated", { teamId: "team_old", taskId: "task_old", status: "completed" }, "retired_team"),
    ]) {
      expect(() => parseDesktopEvent({ type: "runtime.event", event: retired })).toThrow("Unsupported runtime event type");
      expect(() => parseDesktopResponse(request, { ...snapshot, events: [retired] })).toThrow("Unsupported runtime event type");
    }
    const ordinary = [
      runtimeEnvelope("session.created", { sessionId: "session_1", cwd: "/repo" }, "created"),
      runtimeEnvelope("message.created", { messageId: "message_1", role: "assistant" }, "message"),
      runtimeEnvelope("message.part_added", { messageId: "message_1", part: {
        id: "part_1", messageId: "message_1", sessionId: "session_1", type: "text", text: "Saved result remains readable",
      } }, "part"),
    ];
    const parsed = parseDesktopResponse(request, { ...snapshot, events: ordinary });
    expect(presentSession(parsed).runtime.messages.message_1?.parts).toMatchObject([{ type: "text", text: "Saved result remains readable" }]);
  });

  test("validates authoritative pending approvals without requiring event anchors", () => {
    const request = parseDesktopRequest({ type: "session.snapshot", sessionId: "session_1" });
    const snapshot = {
      sessionId: "session_1",
      events: [],
      agents: [],
      pendingApprovals: [{
        id: "approval_1",
        sessionId: "session_1",
        callId: "call_missing_from_window",
        permission: "tool.bash",
        patterns: ["bun test"],
        maxApprovalScope: "session",
        createdAt: 1,
      }],
      pendingInputs: [],
    };
    expect(parseDesktopResponse(request, snapshot)).toMatchObject({
      pendingApprovals: [{ id: "approval_1", callId: "call_missing_from_window" }],
    });
    expect(() => parseDesktopResponse(request, {
      ...snapshot,
      pendingApprovals: [{ ...snapshot.pendingApprovals[0], metadata: { hostile: "x".repeat(70_000) } }],
    })).toThrow("Pending approval exceeds the JSON byte budget");
  });

  test("validates state and pushed events", () => {
    expect(parseDesktopState({ sidecar: { phase: "healthy", attempt: 0 }, queuedBySession: {} })).toMatchObject({
      sidecar: { phase: "healthy" },
    });
    expect(parseDesktopEvent({ type: "queue.changed", sessionId: "session_1", count: 2 })).toEqual({
      type: "queue.changed",
      sessionId: "session_1",
      count: 2,
    });
    expect(() => parseDesktopEvent({ type: "queue.changed", sessionId: "session_1", count: -1 })).toThrow("Invalid queue count");
    expect(parseDesktopEvent({
      type: "runtime.resync",
      barrierId: "barrier_1",
      reason: "outbox_overflow",
    })).toEqual({ type: "runtime.resync", barrierId: "barrier_1", reason: "outbox_overflow" });
    expect(() => parseDesktopEvent({
      type: "runtime.resync",
      barrierId: "barrier_1",
      reason: "arbitrary renderer text",
    })).toThrow("Invalid desktop resync reason");
  });

  test("projects every accepted MessagePart variant without renderer type faults", () => {
    const events = [
      runtimeEnvelope("session.created", { sessionId: "session_1", cwd: "/repo" }, "event_session"),
      runtimeEnvelope("message.created", { messageId: "message_1", role: "assistant", turnId: "turn_1" }, "event_message"),
      ...[
        { id: "part_text", messageId: "message_1", sessionId: "session_1", type: "text", text: "hello" },
        { id: "part_image", messageId: "message_1", sessionId: "session_1", type: "image", data: "AA==", mimeType: "image/png" },
        { id: "part_reasoning", messageId: "message_1", sessionId: "session_1", type: "reasoning", text: "think", modelOutput: { apiFamily: "responses", item: { userId: 42 } } },
        { id: "part_call", messageId: "message_1", sessionId: "session_1", type: "tool_call", callId: "call_1", toolName: "read", input: { userId: 42 }, status: "completed" },
        { id: "part_result", messageId: "message_1", sessionId: "session_1", type: "tool_result", callId: "call_1", output: "ok", content: [{ type: "text", text: "ok" }] },
        { id: "part_patch", messageId: "message_1", sessionId: "session_1", type: "patch", files: ["a.ts"], artifactId: "artifact_1" },
        { id: "part_artifact", messageId: "message_1", sessionId: "session_1", type: "artifact", artifactId: "artifact_2" },
        { id: "part_compaction", messageId: "message_1", sessionId: "session_1", type: "compaction", boundaryMessageId: "message_0", reason: "manual" },
        { id: "part_handoff", messageId: "message_1", sessionId: "session_1", type: "agent_handoff", agentPath: "/root/worker", summary: "done" },
      ].map((part, index) => runtimeEnvelope("message.part_added", { messageId: "message_1", part }, `event_part_${index}`)),
    ].map((event) => {
      const parsed = parseDesktopEvent({ type: "runtime.event", event });
      if (parsed.type !== "runtime.event") throw new Error("Expected runtime event");
      return parsed.event;
    });

    expect(() => presentSession({
      sessionId: "session_1",
      events,
      agents: [],
      pendingApprovals: [],
      pendingInputs: [],
    })).not.toThrow();
    expect(presentSession({
      sessionId: "session_1",
      events,
      agents: [],
      pendingApprovals: [],
      pendingInputs: [],
    }).runtime.messages.message_1?.parts).toHaveLength(9);
  });

  test("rejects malformed projection-consumed event fields before renderer code", () => {
    const malformed: Array<[string, ReturnType<typeof runtimeEnvelope>]> = [
      ["unknown event", runtimeEnvelope("provider.unknown", {}, "bad_unknown")],
      ["session cwd", runtimeEnvelope("session.created", { sessionId: "session_1", cwd: { path: "/repo" } }, "bad_session")],
      ["session status", runtimeEnvelope("session.status_changed", { sessionId: "session_1", status: "sleeping" }, "bad_status")],
      ["turn retry", runtimeEnvelope("turn.retry_scheduled", { turnId: "turn_1", attempt: "one", delayMs: 1, reason: "retry" }, "bad_retry")],
      ["message role", runtimeEnvelope("message.created", { messageId: "message_1", role: "owner" }, "bad_role")],
      ["text part", runtimeEnvelope("message.part_added", { messageId: "message_1", part: { id: "part_1", messageId: "message_1", sessionId: "session_1", type: "text", text: { not: "a string" } } }, "bad_text")],
      ["part type", runtimeEnvelope("message.part_added", { messageId: "message_1", part: { id: "part_1", messageId: "message_1", sessionId: "session_1", type: "provider_blob" } }, "bad_part")],
      ["delta field", runtimeEnvelope("message.part_delta", { messageId: "message_1", partId: "part_1", field: {}, delta: "x" }, "bad_delta")],
      ["tool status", runtimeEnvelope("tool.call_updated", { callId: "call_1", status: "unknown" }, "bad_tool")],
      ["tool bytes", runtimeEnvelope("tool.output_delta", { callId: "call_1", stream: "stdout", delta: "x", bytes: "1" }, "bad_bytes")],
      ["approval patterns", runtimeEnvelope("approval.requested", { approvalId: "approval_1", permission: "read", patterns: {} }, "bad_approval")],
      ["input questions", runtimeEnvelope("user_input.requested", { inputId: "input_1", callId: "call_1", questions: "question" }, "bad_input")],
      ["mcp status", runtimeEnvelope("mcp.progress", { serverName: "server", operation: "connect", status: "unknown" }, "bad_mcp")],
    ];

    for (const [label, event] of malformed) {
      expect(() => parseDesktopEvent({ type: "runtime.event", event }), label).toThrow();
    }
  });

  test("accepts complete blocks and active streams while rejecting invalid offsets and identities", () => {
    const part = { id: "part_stream", messageId: "message_1", sessionId: "session_1", type: "reasoning", text: "thinking", ordinal: 0 };
    const delta = { messageId: "message_1", partId: "part_stream", partType: "reasoning", delta: "😀", offset: 8, ordinal: 0 };
    const parse = (type: string, payload: Record<string, unknown>) => parseDesktopEvent({
      type: "runtime.event", event: runtimeEnvelope(type, payload, "event_stream"),
    });
    expect(parse("message.part_stream_snapshot", { messageId: "message_1", part })).toMatchObject({
      event: { type: "message.part_stream_snapshot", payload: { part } },
    });
    expect(parse("message.part_stream_delta", delta)).toMatchObject({ event: { payload: delta } });
    expect(parse("message.part_committed", { messageId: "message_1", part: { ...part, completion: "cancelled" } })).toMatchObject({
      event: { payload: { part: { completion: "cancelled" } } },
    });
    for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parse("message.part_stream_delta", { ...delta, offset })).toThrow();
    }
    expect(() => parse("message.part_stream_delta", { ...delta, partId: "__proto__" })).toThrow();
    expect(() => parse("message.part_stream_snapshot", { messageId: "message_1", part: { ...part, completion: "completed" } })).toThrow();
    expect(() => parse("message.part_committed", { messageId: "message_2", part })).toThrow();
    expect(() => parse("message.part_committed", { messageId: "message_1", part: { ...part, sessionId: "other" } })).toThrow();
    expect(() => parse("message.part_added", { messageId: "message_1", part: { ...part, completion: "interrupted" } })).toThrow();
    expect(() => parse("message.part_added", { messageId: "message_1", part: { ...part, ordinal: -1 } })).toThrow();
  });

  test("validates sequenced event envelopes and private stream control messages", () => {
    const envelope = {
      version: 1,
      streamId: "stream_1",
      sequence: 7,
      event: { type: "queue.changed", sessionId: "session_1", count: 2 },
    } as const;
    expect(parseDesktopEventEnvelope(envelope)).toEqual(envelope);
    expect(parseDesktopEventAck({ version: 1, streamId: "stream_1", sequence: 7 })).toEqual({
      version: 1,
      streamId: "stream_1",
      sequence: 7,
    });
    expect(parseDesktopEventReady({ version: 1, streamId: "stream_1" })).toEqual({ version: 1, streamId: "stream_1" });
    expect(() => parseDesktopEventEnvelope({ ...envelope, sequence: 0 })).toThrow("positive integer");
    expect(() => parseDesktopEventAck({ version: 1, streamId: "stream_1", sequence: 8, extra: true })).toThrow(
      "Unexpected request field",
    );
  });

  test("counts exact serialized UTF-8 bytes including JSON escapes", () => {
    const value = { text: "😀\n\\\"" };
    expect(desktopJsonUtf8Bytes(value)).toBe(Buffer.byteLength(JSON.stringify(value), "utf8"));
  });

  test("rejects runtime events whose cumulative strings exceed the IPC byte budget", () => {
    const base64Chunk = "A".repeat(600_000);
    expect(() => parseDesktopEvent({
      type: "runtime.event",
      event: {
        id: "event_oversized_content",
        type: "tool.call_finished",
        time: 1,
        sessionId: "session_1",
        payload: {
          content: Array.from({ length: 21 }, () => ({ type: "image", data: base64Chunk })),
        },
      },
    })).toThrow("JSON byte budget");
  });

  test("carries a normalized worst-escaped 5 MiB error below the desktop IPC cap without cause data", () => {
    const secret = "CAUSE_SECRET_MUST_NOT_CROSS_IPC";
    const hostile = Object.assign(new Error("\u0000".repeat(5 * 1024 * 1024)), {
      cause: { secret },
      code: "E_PROVIDER",
    });
    const normalized = normalizePersistedError(hostile);
    const envelope = parseDesktopEventEnvelope({
      version: 1,
      streamId: "stream_1",
      sequence: 1,
      event: {
        type: "runtime.event",
        event: {
          id: "event_error",
          type: "tool.call_finished",
          time: 1,
          sessionId: "session_1",
          payload: {
            callId: "call_1",
            status: "failed",
            error: normalized.message,
            errorDetails: normalized.persistedErrorDetails,
          },
        },
      },
    });
    const serialized = JSON.stringify(envelope);
    expect(desktopJsonUtf8Bytes(envelope)).toBeLessThan(12_000_000);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("cause");
    expect(envelope.event).toMatchObject({
      event: { payload: { errorDetails: { truncated: true, name: "Error" } } },
    });
  });

  test("validates responses at both ends of the IPC bridge", () => {
    const request = parseDesktopRequest({ type: "sessions.create" });
    expect(parseDesktopResponse(request, {
      sessionId: "session_1",
      status: "created",
      startState: "not_started",
      started: false,
    })).toEqual({ sessionId: "session_1", status: "created", startState: "not_started", started: false });
    expect(() => parseDesktopResponse(request, {
      sessionId: "",
      status: "created",
      startState: "not_started",
      started: false,
    })).toThrow("must not be empty");
    expect(() => parseDesktopResponse(
      { type: "session.send", sessionId: "session_1", text: "hi", mode: "queue" },
      { status: "unknown" },
    )).toThrow("Invalid send status");

    const resync = parseDesktopRequest({ type: "events.resync.complete", barrierId: "barrier_1" });
    expect(parseDesktopResponse(resync, { status: "completed" })).toEqual({ status: "completed" });
    expect(() => parseDesktopResponse(resync, { status: "unknown" })).toThrow("Invalid resync completion status");
  });
});

function runtimeEnvelope(type: string, payload: Record<string, unknown>, id: string) {
  return { id, type, time: 1, sessionId: "session_1", payload };
}

test("desktop accepts bounded user images on first messages and follow-ups", () => {
  const images = [{ filename: "截图.png", data: "AA==", mimeType: "image/png" }];
  for (const request of [
    { type: "sessions.create", prompt: "", images },
    { type: "session.send", sessionId: "session", mode: "followup", text: "", images },
  ] as const) {
    expect(parseDesktopRequest(request)).toEqual(request);
    for (const invalid of [[], Array(9).fill(images[0]), [{ ...images[0], sourcePath: "/file" }],
      [{ ...images[0], data: "invalid!" }], [{ ...images[0], mimeType: "image/svg+xml" }]]) {
      expect(() => parseDesktopRequest({ ...request, images: invalid })).toThrow();
    }
  }
  expect(() => parseDesktopRequest({ type: "session.send", sessionId: "session", mode: "followup", text: "" })).toThrow();
});

test("provider account changes are validated before they reach the sidecar", () => {
  expect(parseDesktopRequest({ type: "providers.change", change: { action: "credential.set", id: "deepseek", apiKey: "  sk-test  " } }))
    .toEqual({ type: "providers.change", change: { action: "credential.set", id: "deepseek", apiKey: "sk-test" } });
  expect(() => parseDesktopRequest({ type: "providers.change", change: { action: "credential.set", id: "Deep Seek", apiKey: "sk" } })).toThrow();
  expect(() => parseDesktopRequest({ type: "providers.change", change: { action: "credential.delete", id: "deepseek", apiKey: "sk" } })).toThrow("Unexpected");
  expect(() => parseDesktopRequest({ type: "providers.change", change: { action: "oauth.replace", id: "openai-codex" } })).toThrow();
  const provider = { id: "lab", displayName: "Lab", protocol: "openai-chat-completions", baseUrl: "https://lab.example/v1", models: [{ id: "m" }] };
  expect(parseDesktopRequest({ type: "providers.change", change: { action: "create", provider: { ...provider, apiKey: "sk" } } }))
    .toMatchObject({ change: { action: "create", provider: { id: "lab", apiKey: "sk" } } });
  expect(() => parseDesktopRequest({ type: "providers.change", change: { action: "update", provider: { ...provider, baseUrl: "https://lab.example/v1?api_key=x" } } })).toThrow();
  expect(parseDesktopRequest({ type: "providers.discover", discovery: { protocol: "anthropic-messages", baseUrl: "https://lab.example", providerId: "lab" } }))
    .toMatchObject({ discovery: { providerId: "lab" } });
  expect(parseDesktopRequest({ type: "providers.config.open" })).toEqual({ type: "providers.config.open" });
  expect(() => parseDesktopRequest({ type: "providers.config.open", path: "/etc/passwd" })).toThrow("Unexpected");

  const list = { configPath: "/home/.chili/providers.json", authPath: "/home/.chili/auth.json", providers: [
    { id: "deepseek", displayName: "DeepSeek", kind: "builtin", auth: "api-key", endpoint: "https://api.deepseek.com/v1",
      credential: { configured: true, source: "auth-file", hint: "abcd" }, modelCount: 2, availableModelCount: 2 },
  ] };
  expect(parseDesktopResponse({ type: "providers.list" }, list)).toEqual(list as never);
  const leaked = { ...list, providers: [{ ...list.providers[0], credential: { configured: true, source: "auth-file", hint: "sk-full-secret" } }] };
  expect(() => parseDesktopResponse({ type: "providers.list" }, leaked)).toThrow();
});

test("human approval cards and every decision, including deny with feedback, cross the renderer boundary", () => {
  const card = { rootSessionId: "session_1", rootTurnId: "turn_1", actorSessionId: "session_1", toolName: "bash",
    action: "printf ok > /outside/file", cwd: "/repo", background: false, grants: [{ kind: "write", label: "允许写入文件 /outside/file" }],
    options: ["allow_once", "allow_session", "deny", "deny_with_feedback"], planDigest: "plan_1" };
  const requested = runtimeEnvelope("approval.requested", { approvalId: "approval_1", callId: "call_1", permission: "bash", patterns: [], revision: 1, card }, "requested");
  expect(parseDesktopEvent({ type: "runtime.event", event: requested })).toMatchObject({ event: { payload: { card } } });
  expect(() => parseDesktopEvent({ type: "runtime.event", event: { ...requested, payload: { ...requested.payload, card: { ...card, options: [] } } } })).toThrow();
  for (const decision of ["allow_once", "allow_session", "allow_always", "deny", "deny_with_feedback"]) {
    const resolved = runtimeEnvelope("approval.resolved", { approvalId: "approval_1", decision, revision: 1,
      ...(decision === "deny_with_feedback" ? { feedback: "只写工作区" } : {}) }, `resolved_${decision}`);
    expect(parseDesktopEvent({ type: "runtime.event", event: resolved })).toMatchObject({ event: { payload: { decision } } });
  }
  const closed = runtimeEnvelope("approval.resolved", { approvalId: "approval_1", decision: "deny", revision: 1, closure: "host_closed" }, "closed");
  expect(parseDesktopEvent({ type: "runtime.event", event: closed })).toMatchObject({ event: { payload: { closure: "host_closed" } } });
  expect(() => parseDesktopEvent({ type: "runtime.event", event: { ...closed, payload: { ...closed.payload, closure: "vanished" } } })).toThrow();
});

test("approval selection accepts a scoped root or a cleared selection", () => {
  expect(parseDesktopRequest({ type: "session.selection", sessionId: "root" })).toEqual({ type: "session.selection", sessionId: "root" });
  expect(parseDesktopRequest({ type: "session.selection" })).toEqual({ type: "session.selection" });
  expect(() => parseDesktopRequest({ type: "session.selection", sessionId: "__proto__" })).toThrow();
  expect(parseDesktopResponse({ type: "session.selection" }, true)).toBe(true);
});
