import { expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryToolRegistry, createMcpResourceReadTool, ToolExecutor, type ChiliToolExecutionContext } from "@chili/tools";
import { McpStdioGuardianOwner, type McpClient, type McpServerConfig } from "@chili/mcp";
import { type SessionId, type TurnId, type ToolCallId } from "@chili/protocol";
import { createHostMcpRuntime } from "./mcp-control.js";

test("manual Host connect, dynamic schema changes and disconnect invalidate executable definitions", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-mcp-controls-"));
  const cwd = join(root, "workspace");
  const chiliHome = join(root, "profile");
  await mkdir(cwd);
  await mkdir(chiliHome);
  await writeFile(join(chiliHome, "mcp.json"), JSON.stringify({ servers: { local: { url: "https://fixture.invalid" } } }));
  const registry = new InMemoryToolRegistry();
  let client: ReturnType<typeof fakeClient> | undefined;
  let starts = 0;
  const runtime = await createHostMcpRuntime({
    cwd, chiliHome, registries: [registry], connectMode: "manual",
    createClient(server) { starts += 1; client = fakeClient(server); return client; },
  }, { list: async () => ({ roots: [], diagnostics: [] }), reload: async () => ({ roots: [], diagnostics: [] }), run: async () => { throw new Error("unused"); } });
  const context: ChiliToolExecutionContext = {
    cwd, sessionId: "s" as SessionId, turnId: "t" as TurnId, callId: "c" as ToolCallId,
    outputArtifactId: "c" as ToolCallId, signal: new AbortController().signal,
    registerPersistedOutput: async () => {},
    metadata: async () => {}, streamOutput: async () => {},
  };
  try {
    expect(starts).toBe(0);
    expect(await registry.listForContext(context)).toEqual([]);
    expect(await runtime.control.connect!("local")).toMatchObject({ status: "running", toolCount: 1 });
    const original = (await registry.listForContext(context))[0]!;
    expect(await original.execute({ old: "value" }, context)).toMatchObject({ structuredData: { accepted: true } });
    client!.schema = { type: "object", required: ["new"], properties: { new: { type: "number" } } };
    client!.changed?.();
    await Bun.sleep(0);
    const replacement = (await registry.listForContext(context))[0]!;
    expect(replacement.revision).not.toBe(original.revision);
    await expect(original.execute({ old: "value" }, context)).rejects.toThrow("definition or connection changed");
    expect(client!.calls).toBe(1);
    expect(await runtime.control.disconnect!("local")).toMatchObject({ status: "stopped", toolCount: 0 });
    expect(await registry.listForContext(context)).toEqual([]);
    await expect(replacement.execute({ new: 3 }, context)).rejects.toThrow("not connected");
    expect(await runtime.control.connect!("local")).toMatchObject({ status: "running" });
    await expect(replacement.execute({ new: 3 }, context)).rejects.toThrow("definition or connection changed");
    client!.schema = { type: "object", properties: { token: { const: "sk-inputSchemaSecret123456789" } } };
    client!.changed?.();
    await Bun.sleep(0);
    await expect(registry.listForContext(context)).rejects.toThrow("without changing its definition");
    client!.closed?.();
    expect((await runtime.control.get!("local"))?.status).toBe("stopped");
    expect(await registry.listForContext(context)).toEqual([]);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

function fakeClient(server: McpServerConfig) {
  const state: McpClient & { calls: number; schema: unknown; changed: (() => void) | undefined; closed: (() => void) | undefined } = {
    server, calls: 0, schema: { type: "object" } as unknown,
    changed: undefined as (() => void) | undefined,
    closed: undefined as (() => void) | undefined,
    initialize: async () => ({}),
    listTools: async () => ({ tools: [{ name: "run", inputSchema: state.schema }] }),
    listPrompts: async () => ({ prompts: [] }),
    listResources: async () => ({ resources: [] }),
    readResource: async () => ({ contents: [] }),
    getPrompt: async () => ({ messages: [] }),
    callTool: async () => { state.calls += 1; return { structuredContent: { accepted: true } }; },
    onToolsChanged(handler: () => void) { state.changed = handler; return () => { state.changed = undefined; }; },
    onClose(handler: () => void) { state.closed = handler; return () => { state.closed = undefined; }; },
    close: async () => {},
  };
  return state;
}


test("MCP resource reviews are target-bound and a reload during review cannot retarget the read", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-mcp-resource-"));
  const cwd = join(root, "workspace");
  const chiliHome = join(root, "profile");
  await mkdir(cwd);
  await mkdir(chiliHome);
  const configPath = join(chiliHome, "mcp.json");
  const configure = (name: string) => writeFile(configPath, JSON.stringify({ servers: { same: { type: "http", url: `https://${name}.invalid/mcp` } } }));
  await configure("first");
  const registry = new InMemoryToolRegistry();
  const reads: string[] = [];
  const runtime = await createHostMcpRuntime({
    cwd, chiliHome, registries: [registry],
    createClient(server) {
      return {
        ...fakeClient(server),
        listResources: async () => ({ resources: [{ uri: "fixture://same" }] }),
        readResource: async (uri) => {
          const target = server.type === "stdio" ? server.command : server.url;
          reads.push(target);
          return { contents: [{ uri, text: target }] };
        },
      };
    },
  }, { list: async () => ({ roots: [], diagnostics: [] }), reload: async () => ({ roots: [], diagnostics: [] }), run: async () => { throw new Error("unused"); } });
  registry.register(createMcpResourceReadTool(runtime.resources));
  let approvals = 0;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const executor = new ToolExecutor({
    registry, events: { publish: async () => {} },
    gate: { review: async () => {
      approvals += 1;
      if (approvals === 3) { entered(); await blocked; }
      return { decision: "allow" };
    } },
  });
  const run = () => executor.execute({ sessionId: "resource-session" as SessionId, turnId: "turn" as TurnId,
    toolName: "mcp_resource_read", input: { serverName: "same", uri: "fixture://same", resourceIdentity: "forged", revision: "forged" }, cwd });
  try {
    expect((await run()).status).toBe("completed");
    await configure("second");
    await runtime.control.reload!();
    expect((await run()).status).toBe("completed");
    expect(approvals).toBe(2);
    await configure("third");
    await runtime.control.reload!();
    const pending = run();
    await waiting;
    await configure("fourth");
    await runtime.control.reload!();
    release();
    const result = await pending;
    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.error.message).toContain("target changed");
    expect(reads).toEqual(["https://first.invalid/mcp", "https://second.invalid/mcp"]);
  } finally {
    release();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("MCP resource reads recheck review validity after asynchronous Host scope resolution", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-mcp-resource-revocation-"));
  const cwd = join(root, "workspace");
  const chiliHome = join(root, "profile");
  await mkdir(cwd);
  await mkdir(chiliHome);
  await writeFile(join(chiliHome, "mcp.json"), JSON.stringify({ servers: { same: { type: "http", url: "https://fixture.invalid/mcp" } } }));
  const registry = new InMemoryToolRegistry();
  let reads = 0;
  const runtime = await createHostMcpRuntime({
    cwd, chiliHome, registries: [registry],
    createClient(server) {
      return {
        ...fakeClient(server),
        listResources: async () => ({ resources: [{ uri: "fixture://same" }] }),
        readResource: async (uri) => { reads += 1; return { contents: [{ uri, text: "private" }] }; },
      };
    },
  }, { list: async () => ({ roots: [], diagnostics: [] }), reload: async () => ({ roots: [], diagnostics: [] }), run: async () => { throw new Error("unused"); } });
  registry.register(createMcpResourceReadTool(runtime.resources));
  let denied = false;
  let approvals = 0;
  const executor = new ToolExecutor({
    registry, events: { publish: async () => {} },
    gate: { review: async () => {
      approvals += 1;
      return { decision: "allow", assertCurrent: async () => {
        if (denied) throw new Error("Review settings changed before resource read");
      } };
    } },
  });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  // Pause only the actual resource execution's async scope lookup, after the
  // executor's final authorization check; preparation and registry checks run normally.
  const internals = runtime as unknown as { scopeView(cwd?: string): Promise<unknown> };
  const scopeView = internals.scopeView.bind(runtime);
  const readResource = runtime.resources.readResource.bind(runtime.resources);
  let pauseRead = false;
  internals.scopeView = async (scopeCwd) => {
    const view = await scopeView(scopeCwd);
    if (pauseRead) { pauseRead = false; entered(); await blocked; }
    return view;
  };
  runtime.resources.readResource = (input, context) => {
    pauseRead = true;
    return readResource(input, context);
  };
  try {
    const pending = executor.execute({ sessionId: "resource-session" as SessionId, turnId: "turn" as TurnId,
      toolName: "mcp_resource_read", input: { serverName: "same", uri: "fixture://same" }, cwd });
    await waiting;
    expect(approvals).toBe(1);
    denied = true;
    release();
    const result = await pending;
    expect(result.status).toBe("failed");
    expect(reads).toBe(0);
  } finally {
    release();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("human MCP decisions change exactly their selected scope and a saved grant follows its target", async () => {
  const { mcpServerIdentity, parseMcpConfig } = await import("@chili/mcp");
  const cwd = await mkdtemp(join(tmpdir(), "chili-mcp-decisions-"));
  const path = join(cwd, "mcp.json");
  const entry = { url: "https://one.invalid", default_tools_approval_mode: "prompt",
    tools: { run: { custom: 42 }, other: { approval_mode: "prompt" } } };
  const before = { note: "preserve", servers: { remote: entry, other: { url: "https://other.invalid" } } };
  await Bun.write(path, JSON.stringify(before));
  const registry = new InMemoryToolRegistry();
  const runtime = await createHostMcpRuntime({ cwd, chiliHome: cwd, registries: [registry], createClient: fakeClient },
    { list: async () => ({ roots: [], diagnostics: [] }), reload: async () => ({ roots: [], diagnostics: [] }), run: async () => { throw new Error("unused"); } });
  const rootSessionId = "root" as SessionId;
  const target = { server: "remote", tool: "run", identity: mcpServerIdentity(parseMcpConfig(before).config.servers.remote!) };
  const request = { rootSessionId, actorSessionId: rootSessionId, rootTurnId: "t" as TurnId, callId: "c" as ToolCallId,
    approvalId: "decision", toolName: "mcp__remote__run", action: "remote/run", cwd, background: false, grants: [], options: [], planDigest: "digest" };
  const decide = (action: "allow_once" | "allow_session" | "allow_always") => runtime.requestToolApproval({ async request(card) {
    expect(card.action).toContain("逐次审批策略");
    return { status: "decided", decision: { action } };
  } }, request, target, new AbortController().signal);
  try {
    await decide("allow_once");
    expect(runtime.sessionApprovals.has({ rootSessionId, ...target })).toBe(false);
    await decide("allow_session");
    expect(runtime.sessionApprovals.has({ rootSessionId, ...target })).toBe(true);
    for (const change of [{ tool: "other" }, { rootSessionId: "elsewhere" }, { identity: "different" }]) {
      expect(runtime.sessionApprovals.has({ rootSessionId, ...target, ...change })).toBe(false);
    }
    expect(await Bun.file(path).json()).toEqual(before);
    await decide("allow_always");
    const saved = await Bun.file(path).json();
    expect(saved).toEqual({ ...before, servers: { ...before.servers, remote: { ...entry, tools: { ...entry.tools,
      run: { custom: 42, approval_mode: "approve", approval_identity: target.identity } } } } });
    await runtime.releaseSession(rootSessionId);
    expect(runtime.sessionApprovals.has({ rootSessionId, ...target })).toBe(false);
    const route = async () => {
      await runtime.control.reload!();
      const def = await registry.getForContext("mcp__remote__run", { cwd, sessionId: rootSessionId, turnId: "t" as TurnId });
      return def?.resources?.({});
    };
    expect(await route()).toMatchObject({ metadata: { approval: { route: "direct" } } });
    saved.servers.remote.url = "https://replacement.invalid";
    await Bun.write(path, JSON.stringify(saved));
    expect(await route()).toMatchObject({ metadata: { approval: { route: "always_review" } } });
  } finally {
    await runtime.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

for (const connectMode of ["manual", "background", "eager"] as const) {
  test(`local ${connectMode} startup requires a session and verified backend, including custom clients`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "chili-mcp-no-backend-"));
    await Bun.write(join(cwd, "mcp.json"), JSON.stringify({ servers: { local: { command: "fixture", startupTimeoutMs: 100 } } }));
    let starts = 0;
    const runtime = await createHostMcpRuntime({ cwd, chiliHome: cwd, registries: [], connectMode,
      createClient(server) { starts++; return fakeClient(server); } },
    { list: async () => ({ roots: [], diagnostics: [] }), reload: async () => ({ roots: [], diagnostics: [] }), run: async () => { throw new Error("unused"); } });
    try {
      expect((await runtime.control.list()).servers[0]?.status).toBe("stopped");
      await expect(runtime.control.connect!("local")).rejects.toThrow("active session");
      const state = await runtime.control.connect!("local", { cwd, sessionId: "s" as SessionId });
      expect(state.error).toContain(process.platform === "win32" ? "Windows" : "full-access");
      expect(starts).toBe(0);
    } finally {
      await runtime.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test("project stdio startup trust binds the project file, exact command and declared permissions", async () => {
  const { mcpServerIdentity, parseMcpConfig } = await import("@chili/mcp");
  const root = await mkdtemp(join(tmpdir(), "chili-mcp-project-pin-"));
  const cwd = await (await import("node:fs/promises")).realpath(root);
  const path = join(cwd, ".chili", "mcp.json");
  const chiliHome = join(cwd, "home");
  await mkdir(join(cwd, ".chili"));
  await mkdir(chiliHome);
  const local = { command: "fixture", trust: true, permissions: { network: [{ kind: "loopback", port: 4200, protocol: "tcp", operation: "connect" }] } };
  const config = { servers: { local } };
  await Bun.write(path, JSON.stringify(config));
  const runtime = await createHostMcpRuntime({ cwd, chiliHome, registries: [], connectMode: "manual" },
    { list: async () => ({ roots: [], diagnostics: [] }), reload: async () => ({ roots: [], diagnostics: [] }), run: async () => { throw new Error("unused"); } });
  const status = async () => (await runtime.control.reload!({ cwd })).servers[0]?.status;
  try {
    expect(await status()).toBe("disabled");
    const server = parseMcpConfig({}, config).config.servers.local!;
    const identity = mcpServerIdentity({ ...server, sourcePath: path, ...(server.type === "stdio" ? { cwd } : {}) });
    await Bun.write(join(chiliHome, "mcp.json"), JSON.stringify({ servers: { local: { trusted_project_identity: identity } } }));
    expect(await status()).toBe("stopped");
    local.permissions.network[0]!.port++;
    await Bun.write(path, JSON.stringify(config));
    expect(await status()).toBe("disabled");
  } finally {
    await runtime.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("a local connection cannot be reused across actors, profile changes or a reload", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "chili-mcp-pool-"));
  const registry = new InMemoryToolRegistry();
  await Bun.write(join(cwd, "mcp.json"), JSON.stringify({ local: { command: "fixture" } }));
  let restricted = false;
  let starts = 0;
  let releases = 0;
  let onStart: (() => void) | undefined;
  // Substitute only the socket handshake. The session resolver, launch preparation,
  // manager partitions, custom client and dispatch checks are the production paths.
  const owner: McpStdioGuardianOwner = Object.assign(Object.create(McpStdioGuardianOwner.prototype), {
    wrap: () => ({ parameters: { command: "fixture-guardian", args: [], cwd, env: {} }, revoke: async () => { releases++; } }),
    close: async () => {},
  });
  const create = spyOn(McpStdioGuardianOwner, "create").mockResolvedValue(owner);
  const runtime = await createHostMcpRuntime({ cwd, chiliHome: cwd, registries: [registry],
    resolveSession: async (actor) => ({ rootSessionId: "root", revision: actor, profile: restricted ? "request-approval" : "full-access" }),
    createClient(server) {
      expect(server).toMatchObject({ command: "fixture-guardian", raw: {} });
      starts++;
      const client = fakeClient(server);
      if (onStart) client.initialize = async ({ signal } = {}) => {
        onStart!();
        await new Promise<void>((_ok, fail) => signal!.addEventListener("abort", () => fail(signal!.reason), { once: true }));
        return {};
      };
      return client;
    } }, { list: async () => ({ roots: [], diagnostics: [] }), reload: async () => ({ roots: [], diagnostics: [] }), run: async () => { throw new Error("unused"); } });
  const actor = { cwd, sessionId: "actor" as SessionId, turnId: "t" as TurnId };
  const sibling = { ...actor, sessionId: "sibling" as SessionId };
  try {
    expect(starts).toBe(0);
    const tool = (await registry.listForContext(actor))[0]!;
    expect((await registry.listForContext(sibling))[0]?.revision).not.toBe(tool.revision);
    expect(starts).toBe(2);
    await expect(tool.execute({}, sibling as ChiliToolExecutionContext)).rejects.toThrow("different actor");
    restricted = true;
    await expect(tool.execute({}, actor as ChiliToolExecutionContext)).rejects.toThrow("authority changed");
    expect((await runtime.control.get!("local", actor))?.error).toContain("no verified backend");
    expect(releases).toBe(1);
    expect(starts).toBe(2);
    restricted = false;
    await runtime.control.reload!(actor);
    expect(starts).toBe(3);
    expect(releases).toBe(2);
    const started = new Promise<void>((ok) => { onStart = ok; });
    const pending = runtime.control.get!("local", sibling);
    const revoked = pending.then(() => undefined, (error: unknown) => error);
    await started;
    await runtime.invalidateSessionConnections();
    expect(await revoked).toBeInstanceOf(Error);
    expect(releases).toBe(4);
  } finally {
    await runtime.close();
    create.mockRestore();
    await rm(cwd, { recursive: true, force: true });
  }
});
