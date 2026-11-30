import { expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseChiliEvent, type ChiliEvent } from "@chili/protocol";
import type { RuntimeSessionSummary } from "@chili/sdk";
import type { DesktopEvent, DesktopProjectOpener, DesktopRequest, DesktopResponse, DesktopState } from "../shared/contracts.js";
import { createDesktopRequestDispatcher } from "./ipc-dispatcher.js";
import { DesktopProjectManager, type DesktopProjectRuntime } from "./project-manager.js";
import { DesktopProjectSettings } from "./project-settings.js";

test("keeps both project runtimes alive and routes captured requests to their owner", async () => {
  const f = await fixture();
  try {
    const a = await f.manager.add(f.a);
    const aRuntime = f.runtimes.get(a.projectId!)!;
    const pending = aRuntime.holdNextRequest();
    const send = f.manager.invoke({ type: "session.send", projectId: a.projectId!, sessionId: "same-id", text: "A only", mode: "queue" });
    const b = await f.manager.add(f.b);
    expect(aRuntime.stops).toBe(0);
    pending.resolve();
    await send;
    await f.manager.invoke({ type: "session.send", projectId: b.projectId!, sessionId: "same-id", text: "B only", mode: "queue" });
    expect(aRuntime.calls.filter((request) => request.type === "session.send")).toHaveLength(1);
    expect(f.runtimes.get(b.projectId!)!.calls.filter((request) => request.type === "session.send")).toHaveLength(1);
    await f.manager.activate(a.projectId!);
    expect(f.runtimes.size).toBe(2);
    expect(aRuntime.starts).toBe(1);
    expect(f.runtimes.get(b.projectId!)!.stops).toBe(0);
    await expect(f.manager.invoke({ type: "sessions.list", projectId: "unknown" })).rejects.toThrow("Open the project");
  } finally { await f.close(); }
});

test("opens a referenced file in its owning project with an encoded editor URL", async () => {
  const f = await fixture(["cursor", "vscode"]);
  try {
    const { projectId: id } = await f.manager.add(f.a);
    await f.manager.add(f.b);
    const dir = "source files";
    const name = "雪 #?%20.ts";
    await mkdir(join(f.a, dir));
    const file = join(f.a, dir, name);
    await writeFile(file, "");
    await symlink(file, join(f.a, "link.ts"));
    const invoke = createDesktopRequestDispatcher(f.manager, { completeResync: () => ({ status: "completed" }) });
    const open = { type: "project.openFile", id, app: "cursor" };
    expect(await invoke({ ...open, path: `${dir}/${name}`, line: 42 })).toEqual({ opened: true });
    expect(await invoke({ ...open, path: join(f.a, "link.ts"), app: "vscode" })).toEqual({ opened: true });
    const encodedRoot = f.a.split("/").map(encodeURIComponent).join("/");
    const path = `${encodedRoot}/source%20files/%E9%9B%AA%20%23%3F%2520.ts`;
    expect(f.opened).toEqual([`cursor://file${path}:42`, `vscode://file${path}`]);
  } finally { await f.close(); }
});

test("refuses invalid project file requests before launching an editor", async () => {
  const f = await fixture(["vscode", "terminal"]);
  try {
    const { projectId: id } = await f.manager.add(f.a);
    await writeFile(join(f.a, "local.ts"), "");
    const outside = join(f.b, "outside.ts");
    await writeFile(outside, "");
    await symlink(outside, join(f.a, "link.ts"));
    await symlink(f.b, join(f.a, "other"));
    await mkdir(join(f.a, "directory"));
    const invoke = createDesktopRequestDispatcher(f.manager, { completeResync: () => ({ status: "completed" }) });
    const open = { type: "project.openFile", id, app: "vscode", path: "local.ts" };
    for (const path of ["../project-b/outside.ts", outside, "link.ts", "other/outside.ts", "missing.ts", "directory"]) {
      await expect(invoke({ ...open, path })).rejects.toThrow();
    }
    for (const change of [{ id: "missing" }, { line: 0 }, { line: 10_000_001 }, { app: "terminal" }, { app: "cursor" }]) {
      await expect(invoke({ ...open, ...change })).rejects.toThrow();
    }
    expect(f.opened).toEqual([]);
  } finally { await f.close(); }
});

test("pins persist per project, follow renames, and disappear when archived or deleted", async () => {
  const f = await fixture();
  try {
    const a = await f.manager.add(f.a);
    const id = a.projectId!;
    await f.manager.invoke({ type: "project.pin", id, sessionId: "first", title: "First", pinned: true });
    const pinned = await f.manager.invoke({ type: "project.pin", id, sessionId: "second", title: "Second", pinned: true });
    expect(pinned.projects?.find((project) => project.id === id)?.pinnedTasks).toEqual([{ id: "second", title: "Second" }, { id: "first", title: "First" }]);
    await f.manager.invoke({ type: "session.rename", projectId: id, sessionId: "first", title: "Renamed" });
    await f.manager.invoke({ type: "session.archive", projectId: id, sessionId: "second" });
    const reopened = f.makeManager();
    await reopened.initialize();
    expect(reopened.state().projects?.find((project) => project.id === id)?.pinnedTasks).toEqual([{ id: "first", title: "Renamed" }]);
    await f.manager.invoke({ type: "session.delete", projectId: id, sessionId: "first" });
    expect(f.manager.state().projects?.find((project) => project.id === id)?.pinnedTasks).toEqual([]);
  } finally { await f.close(); }
});

test("removing a folder keeps its files, switches away when active, and refuses the last folder or running work", async () => {
  const f = await fixture();
  try {
    const a = await f.manager.add(f.a);
    const b = await f.manager.add(f.b);
    const bRuntime = f.runtimes.get(b.projectId!)!;
    await expect(f.manager.invoke({ type: "project.reveal", id: b.projectId! })).resolves.toEqual({ opened: true });
    await f.manager.invoke({ type: "project.open", id: b.projectId!, app: "cursor" });
    expect(f.opened).toEqual([`finder:${f.b}`, `cursor:${f.b}`]);
    await expect(f.manager.invoke({ type: "providers.config.open" })).resolves.toEqual({ opened: true });
    expect(f.opened.at(-1)).toBe("config:/home/.chili/providers.json");
    expect(await f.manager.invoke({ type: "project.openers" })).toEqual(["terminal"]);
    f.manager.observeEvent(b.projectId!, { id: "run", type: "session.status_changed", time: 1, sessionId: "busy", payload: { sessionId: "busy", status: "running" } } as ChiliEvent);
    await expect(f.manager.invoke({ type: "project.remove", id: b.projectId! })).rejects.toThrow("正在处理");
    f.manager.observeEvent(b.projectId!, { id: "idle", type: "session.status_changed", time: 2, sessionId: "busy", payload: { sessionId: "busy", status: "idle" } } as ChiliEvent);
    const removed = await f.manager.invoke({ type: "project.remove", id: b.projectId! });
    expect(removed.projectId).toBe(a.projectId);
    expect(removed.projects?.map((project) => project.path)).toEqual([f.a]);
    expect(bRuntime.stops).toBe(1);
    expect((await f.settings.read()).projects.map((project) => project.path)).toEqual([f.a]);
    await expect(f.manager.invoke({ type: "project.remove", id: a.projectId! })).rejects.toThrow("至少要保留一个目录");
    expect(await stat(f.b).then((info) => info.isDirectory())).toBe(true);
  } finally { await f.close(); }
});

test("recent project conversations exclude archives before applying the display limit", async () => {
  const f = await fixture();
  try {
    const a = await f.manager.add(f.a);
    const runtime = f.runtimes.get(a.projectId!)!;
    runtime.sessions = Array.from({ length: 10 }, (_, index) => ({
      id: `session_${index}` as RuntimeSessionSummary["id"], cwd: f.a,
      status: index < 8 ? "archived" as const : "active" as const,
      createdAt: 1 as RuntimeSessionSummary["createdAt"],
      updatedAt: (10 - index) as RuntimeSessionSummary["updatedAt"],
    }));
    await f.manager.invoke({ type: "sessions.list", projectId: a.projectId! });
    await f.manager.add(f.b);
    expect(f.manager.state().projects?.find((project) => project.id === a.projectId)?.recentTasks.map((task) => task.id))
      .toEqual(["session_8", "session_9"]);
  } finally { await f.close(); }
});

test("background status appears in the project list without entering the active timeline", async () => {
  const f = await fixture();
  try {
    const a = await f.manager.add(f.a);
    const b = await f.manager.add(f.b);
    f.events.length = 0;
    f.manager.observeEvent(a.projectId!, statusEvent("session-a", "running"));
    f.manager.observeEvent(a.projectId!, statusEvent("session-a", "waiting_for_approval"));
    expect(f.manager.state().projectId).toBe(b.projectId);
    expect(f.manager.state().projects?.find((project) => project.id === a.projectId)).toMatchObject({ runningCount: 1, attentionCount: 0 });
    expect(f.events.filter((event) => event.type === "runtime.event")).toHaveLength(0);
    f.manager.observeEvent(b.projectId!, statusEvent("session-b", "running"));
    expect(f.events.filter((event) => event.type === "runtime.event")).toMatchObject([{ projectId: b.projectId }]);
    f.manager.observeEvent(a.projectId!, statusEvent("session-a", "idle"));
    expect(f.manager.state().projects?.find((project) => project.id === a.projectId)).toMatchObject({ runningCount: 0, attentionCount: 0 });
  } finally { await f.close(); }
});

test.each(["session.archive", "session.delete"] as const)("%s removes the cached project row and rejects stale list updates", async (type) => {
  const f = await fixture();
  try {
    const a = await f.manager.add(f.a);
    const runtime = f.runtimes.get(a.projectId!)!;
    runtime.sessions = [{
      id: "session_remove" as RuntimeSessionSummary["id"], cwd: f.a, status: "active",
      createdAt: 1 as RuntimeSessionSummary["createdAt"], updatedAt: 1 as RuntimeSessionSummary["updatedAt"],
    }];
    await f.manager.invoke({ type: "sessions.list", projectId: a.projectId! });
    const recentTasks = () => f.manager.state().projects?.find((project) => project.id === a.projectId)?.recentTasks;
    expect(recentTasks()).toHaveLength(1);
    const pending = runtime.holdNextRequest();
    const staleList = f.manager.invoke({ type: "sessions.list", projectId: a.projectId! });
    await f.manager.add(f.b);
    runtime.sessions = [];
    await f.manager.invoke({ type, projectId: a.projectId!, sessionId: "session_remove" });
    expect(recentTasks()).toEqual([]);
    expect(f.manager.activeProjectId()).not.toBe(a.projectId);
    pending.resolve();
    expect(await staleList).toHaveLength(1);
    expect(recentTasks()).toEqual([]);
  } finally { await f.close(); }
});

test("publishes display-safe Agent creation and subsequent status without execution identity events", async () => {
  const f = await fixture();
  try {
    const project = await f.manager.add(f.a);
    const identity = {
      profileId: "profile_fixture",
      profilePath: "/private/chili-profile-canary",
      authPath: "/private/chili-profile-canary/auth.json",
      projectId: "project_fixture",
      projectRoot: "/private/source-checkout-canary",
      workspaceId: "workspace_fixture",
      workspaceRoot: f.a,
    };
    const agent = { parentSessionId: "session_root", name: "reader", path: "/root/reader", policy: {} };
    const created = parseChiliEvent({
      id: "event_agent_created", type: "session.created", sessionId: "session_agent", time: 1,
      payload: { sessionId: "session_agent", cwd: f.a, identity, agent },
    });
    const bound = parseChiliEvent({
      id: "event_identity_bound", type: "session.identity_bound", sessionId: "session_agent", time: 2,
      payload: { sessionId: "session_agent", identity },
    });
    const status = parseChiliEvent({
      id: "event_agent_running", type: "session.status_changed", sessionId: "session_agent", time: 3,
      payload: { sessionId: "session_agent", status: "running" },
    });
    const originalCreated = structuredClone(created);
    const originalBound = structuredClone(bound);
    f.events.length = 0;

    f.manager.observeEvent(project.projectId!, created);
    f.manager.observeEvent(project.projectId!, bound);
    f.manager.observeEvent(project.projectId!, status);

    const published = f.events.filter((event) => event.type === "runtime.event");
    expect<unknown>(published).toEqual([
      {
        type: "runtime.event", projectId: project.projectId!,
        event: { ...created, payload: { sessionId: "session_agent", cwd: f.a, agent } },
      },
      { type: "runtime.event", projectId: project.projectId!, event: status },
    ]);
    expect(published[0]?.event.payload).not.toHaveProperty("identity");
    const rendererEvents = JSON.stringify(f.events);
    expect(rendererEvents).not.toContain(identity.profilePath);
    expect(rendererEvents).not.toContain(identity.authPath);
    expect(rendererEvents).not.toContain(identity.projectRoot);
    expect(created).toEqual(originalCreated);
    expect(bound).toEqual(originalBound);
    expect(created.payload).toHaveProperty("identity", identity);
  } finally { await f.close(); }
});

test("saves multiple projects and selection, reuses canonical paths, and restores lazily", async () => {
  const f = await fixture();
  try {
    const a = await f.manager.add(f.a);
    const alias = join(f.directory, "alias-a");
    await symlink(f.a, alias);
    expect((await f.manager.add(alias)).projectId).toBe(a.projectId);
    const b = await f.manager.add(f.b);
    const saved = await f.settings.read();
    expect(saved.projects).toHaveLength(2);
    expect(saved.activeProjectId).toBe(b.projectId);
    expect(JSON.parse(await readFile(f.settingsPath, "utf8")).workspace).toBe(f.b);
    const restored = f.makeManager();
    await restored.initialize();
    expect(restored.state().projects).toHaveLength(2);
    expect(restored.state().projectId).toBe(b.projectId);
    expect(restored.state().projects?.every((project) => project.phase === "idle")).toBe(true);
    await restored.stop();
  } finally { await f.close(); }
});

test("migrates the previous single-workspace settings without losing its directory", async () => {
  const f = await fixture();
  try {
    await writeFile(f.settingsPath, JSON.stringify({ workspace: f.a }));
    const restored = f.makeManager();
    await restored.initialize();
    const id = restored.activeProjectId()!;
    expect(restored.state().workspace).toBe(f.a);
    await restored.activate(id);
    await restored.add(f.b);
    expect((await f.settings.read()).projects.map((project) => project.path)).toEqual([f.a, f.b]);
    await restored.stop();
  } finally { await f.close(); }
});

test("prewarm loads up to eight cold projects in saved order and publishes their tasks without selecting them", async () => {
  const ids = [..."abcdefghijk"];
  const f = await fixture(undefined, ids);
  try {
    await f.manager.activate("b");
    await f.manager.activate("a");
    const list = { type: "sessions.list", status: "all" } as const;
    expect(f.runtimes.get("a")!.calls).toEqual([list]);
    const writes = spyOn(f.settings, "write");
    const loads: string[][] = [];
    f.beforeStart = async () => {
      loads.push(f.manager.state().projects!.filter((p) => p.tasksLoaded).map((p) => p.id));
    };
    f.events.length = 0;
    await f.manager.prewarm();
    const warmed = ids.slice(2, 10);
    expect(loads).toEqual(warmed.map((_, i) => ids.slice(0, i + 2)));
    expect([...f.runtimes.keys()]).toEqual(["b", "a", ...warmed]);
    for (const id of warmed) expect(f.runtimes.get(id)!.calls).toEqual([list]);
    expect(f.events.at(-1)).toMatchObject({ type: "state.changed", state: { projectId: "a",
      projects: ids.map((id) => id === "k" ? { id, phase: "idle", tasksLoaded: false }
        : { id, phase: "healthy", tasksLoaded: true, recentTasks: [{ id: `session_${id}` }] }) } });
    expect(f.manager.activeProjectId()).toBe("a");
    expect(f.activated).toHaveBeenCalledTimes(2);
    expect(f.resync).toHaveBeenCalledTimes(2);
    expect(writes).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test("activation joins a prewarming sidecar launch without waiting for its task list", async () => {
  const f = await fixture(undefined, ["a", "b"]);
  const started = deferred<void>();
  const healthy = deferred<void>();
  const selected = deferred<void>();
  try {
    await f.manager.activate("a");
    f.beforeStart = () => { started.resolve(); return healthy.promise; };
    const warming = f.manager.prewarm();
    await started.promise;
    const runtime = f.runtimes.get("b")!;
    const listing = runtime.holdNextRequest();
    f.activated.mockImplementationOnce(() => selected.resolve());
    const activation = f.manager.activate("b");
    await selected.promise;
    expect(f.manager.activeProjectId()).toBe("b");
    expect(f.runtimes.get("b")).toBe(runtime);
    expect(runtime.starts).toBe(1);
    healthy.resolve();
    await activation;
    expect(runtime.calls).toEqual([{ type: "sessions.list", status: "all" }]);
    listing.resolve();
    await warming;
    expect(f.manager.state().projects?.find((p) => p.id === "b")?.tasksLoaded).toBe(true);
  } finally { healthy.resolve(); await f.close(); }
});

test("removing a prewarming project stops its runtime and skips its task list", async () => {
  const f = await fixture(undefined, ["a", "b", "c"]);
  const started = deferred<void>();
  const healthy = deferred<void>();
  try {
    f.beforeStart = () => { started.resolve(); return healthy.promise; };
    const warming = f.manager.prewarm();
    await started.promise;
    const removed = await f.manager.invoke({ type: "project.remove", id: "b" });
    const runtime = f.runtimes.get("b")!;
    expect(runtime.stops).toBe(1);
    expect(runtime.containments).toBe(1);
    expect(removed.projects?.map((p) => p.id)).toEqual(["a", "c"]);
    healthy.resolve();
    await warming;
    expect(runtime.calls).toEqual([]);
    expect(f.runtimes.get("c")?.starts).toBe(1);
  } finally { healthy.resolve(); await f.close(); }
});

test("shutdown during prewarm contains the launch and skips remaining work", async () => {
  const f = await fixture(undefined, ["a", "b", "c"]);
  const started = deferred<void>();
  const healthy = deferred<void>();
  try {
    f.beforeStart = () => { started.resolve(); return healthy.promise; };
    const warming = f.manager.prewarm();
    await started.promise;
    await f.manager.stop();
    healthy.resolve();
    await warming;
    expect([...f.runtimes.keys()]).toEqual(["b"]);
    expect(f.runtimes.get("b")).toMatchObject({ stops: 1, containments: 1, calls: [] });
    expect(f.events).toEqual([]);
  } finally { healthy.resolve(); await f.close(); }
});

test("a failed prewarm leaves the project available and continues to the next project", async () => {
  const f = await fixture(undefined, ["a", "b", "c"]);
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    f.failPath = f.b;
    await f.manager.prewarm();
    expect(log).toHaveBeenCalledWith("Failed to prewarm project", "fixture launch failure");
    expect(f.manager.state().projects).toMatchObject([
      { id: "a", phase: "idle" }, { id: "b", phase: "error", tasksLoaded: false }, { id: "c", phase: "healthy", tasksLoaded: true },
    ]);
  } finally { log.mockRestore(); await f.close(); }
});

test("a failed project launch does not stop an existing project", async () => {
  const f = await fixture();
  try {
    const a = await f.manager.add(f.a);
    f.failPath = f.b;
    await expect(f.manager.add(f.b)).rejects.toThrow("fixture launch failure");
    expect(f.runtimes.get(a.projectId!)!.stops).toBe(0);
    expect(f.manager.state().sidecar.phase).toBe("error");
    await f.manager.activate(a.projectId!);
    expect(f.manager.state().sidecar.phase).toBe("healthy");
    expect(f.runtimes.get(a.projectId!)!.starts).toBe(1);
  } finally { await f.close(); }
});

test("a failed settings write keeps the existing project selected without a phantom new project", async () => {
  const f = await fixture();
  try {
    const a = await f.manager.add(f.a);
    f.settings.write = async () => { throw new Error("fixture disk failure"); };
    await expect(f.manager.add(f.b)).rejects.toThrow("fixture disk failure");
    expect(f.manager.state().projectId).toBe(a.projectId);
    expect(f.manager.state().projects).toHaveLength(1);
    expect(f.runtimes.size).toBe(1);
    expect(f.runtimes.get(a.projectId!)!.stops).toBe(0);
  } finally { await f.close(); }
});

test("resolving one background input keeps other inputs visible without requesting legacy approval", async () => {
  const f = await fixture();
  try {
    const a = await f.manager.add(f.a);
    await f.manager.add(f.b);
    const input = (type: string, inputId: string) => ({ id: `${type}-${inputId}`, type, sessionId: "session-a",
      time: 1, payload: { inputId } }) as ChiliEvent;
    f.manager.observeEvent(a.projectId!, input("user_input.requested", "one"));
    f.manager.observeEvent(a.projectId!, input("user_input.requested", "two"));
    f.manager.observeEvent(a.projectId!, input("user_input.resolved", "one"));
    const count = () => f.manager.state().projects?.find((project) => project.id === a.projectId)?.attentionCount;
    expect(count()).toBe(1);
    f.manager.observeEvent(a.projectId!, statusEvent("session-a", "waiting_for_approval"));
    f.manager.observeEvent(a.projectId!, input("user_input.cancelled", "two"));
    expect(count()).toBe(0);
    f.manager.observeEvent(a.projectId!, statusEvent("session-a", "idle"));
    expect(count()).toBe(0);
    // A sub-agent's approval card counts on its root conversation until someone decides it.
    const card = { rootSessionId: "session-a", rootTurnId: "turn", actorSessionId: "child", toolName: "bash", action: "true",
      cwd: "/repo", background: false, grants: [], options: ["allow_once", "deny"], planDigest: "plan" };
    f.manager.observeEvent(a.projectId!, { id: "approval-requested", type: "approval.requested", sessionId: "child", time: 1,
      payload: { approvalId: "approval_1", permission: "bash", patterns: [], revision: 1, card } } as unknown as ChiliEvent);
    expect(count()).toBe(1);
    f.manager.observeEvent(a.projectId!, { id: "approval-resolved", type: "approval.resolved", sessionId: "child", time: 2,
      payload: { approvalId: "approval_1", decision: "allow_once", revision: 1 } } as unknown as ChiliEvent);
    expect(count()).toBe(0);
  } finally { await f.close(); }
});

test("shutdown contains all projects and refuses a directory picker that returns late", async () => {
  const f = await fixture();
  try {
    await f.manager.add(f.a);
    await f.manager.add(f.b);
    const picker = deferred<string | undefined>();
    f.choose = () => picker.promise;
    const selecting = f.manager.invoke({ type: "workspace.select" });
    await Promise.resolve();
    await f.manager.stop();
    picker.resolve(f.a);
    await expect(selecting).rejects.toThrow("Desktop is closing");
    for (const runtime of f.runtimes.values()) {
      expect(runtime.stops).toBeGreaterThan(0);
      expect(runtime.containments).toBeGreaterThan(0);
    }
    await expect(f.manager.add(f.a)).rejects.toThrow("Desktop is closing");
  } finally { await f.close(); }
});

test("rapid selections serialize and canceling the picker preserves the active project", async () => {
  const f = await fixture();
  try {
    const a = await f.manager.add(f.a);
    const b = await f.manager.add(f.b);
    await Promise.all([f.manager.activate(a.projectId!), f.manager.activate(b.projectId!)]);
    expect(f.manager.activeProjectId()).toBe(b.projectId);
    f.choose = async () => undefined;
    expect((await f.manager.invoke({ type: "workspace.select" })).projectId).toBe(b.projectId);
    expect(f.manager.isSelecting()).toBe(false);
  } finally { await f.close(); }
});

class FakeRuntime implements DesktopProjectRuntime {
  starts = 0;
  stops = 0;
  containments = 0;
  calls: DesktopRequest[] = [];
  sessions: RuntimeSessionSummary[] = [];
  private state: DesktopState = { sidecar: { phase: "idle", attempt: 0 }, queuedBySession: {} };
  private held: Promise<void> | undefined;
  constructor(private readonly fail: boolean, private readonly beforeStart: () => Promise<void>) {}
  holdNextRequest() { const held = deferred<void>(); this.held = held.promise; return held; }
  sidecar = {
    state: () => this.state,
    switchWorkspace: async (path: string) => {
      if (this.state.workspace === path && this.state.sidecar.phase === "healthy") return;
      this.starts += 1;
      await this.beforeStart();
      this.state = { workspace: path, sidecar: { phase: this.fail ? "error" : "healthy", attempt: 0 }, queuedBySession: {} };
      if (this.fail) throw new Error("fixture launch failure");
    },
    stop: async () => { this.stops += 1; },
  };
  control = {
    invoke: async <Request extends DesktopRequest>(request: Request): Promise<DesktopResponse<Request>> => {
      this.calls.push(request);
      const response = request.type === "sessions.list" ? this.sessions
        : request.type === "providers.list" ? { providers: [], configPath: "/home/.chili/providers.json", authPath: "/home/.chili/auth.json" }
        : { status: "accepted" };
      if (this.held) { const held = this.held; this.held = undefined; await held; }
      return response as DesktopResponse<Request>;
    },
    beginShutdown: () => undefined,
    containMainProcesses: async () => { this.containments += 1; },
    forceContainGitProcessGroups: () => undefined,
  };
}

async function fixture(installed: DesktopProjectOpener[] = ["terminal"], savedIds: string[] = []) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "chili-projects-")));
  const a = join(directory, "project-a");
  const b = join(directory, "project-b");
  const projects = savedIds.map((id) => ({ id, path: join(directory, `project-${id}`) }));
  await Promise.all([...new Set([a, b, ...projects.map((p) => p.path)])].map((path) => mkdir(path)));
  const settingsPath = join(directory, "desktop-state.json");
  const settings = new DesktopProjectSettings(settingsPath);
  if (projects.length) await settings.write({ projects, activeProjectId: "a" });
  const events: DesktopEvent[] = [];
  const runtimes = new Map<string, FakeRuntime>();
  const config = { failPath: "", beforeStart: async () => {}, choose: async (): Promise<string | undefined> => undefined };
  const activated = mock(() => {});
  const resync = mock(() => {});
  const opened: string[] = [];
  const makeManager = () => new DesktopProjectManager({
    settings, chooseDirectory: () => config.choose(), beforeActivate: async () => undefined,
    activated, publish: (event) => events.push(event), resync,
    reveal: async (path) => { opened.push(`finder:${path}`); },
    openIn: async (path, app) => { opened.push(`${app}:${path}`); },
    openExternal: async (url) => { opened.push(url); },
    openers: async () => installed,
    openProviderConfig: async (path) => { opened.push(`config:${path}`); },
    createRuntime: (project) => {
      const runtime = new FakeRuntime(project.path === config.failPath, () => config.beforeStart());
      if (savedIds.includes(project.id)) runtime.sessions = [{
        id: `session_${project.id}` as RuntimeSessionSummary["id"], cwd: project.path, status: "active",
        createdAt: 1 as RuntimeSessionSummary["createdAt"], updatedAt: 1 as RuntimeSessionSummary["updatedAt"],
      }];
      runtimes.set(project.id, runtime);
      return runtime;
    },
  });
  const manager = makeManager();
  await manager.initialize();
  return {
    directory, a, b, manager, runtimes, settings, settingsPath, events, makeManager, opened, activated, resync,
    set beforeStart(value: () => Promise<void>) { config.beforeStart = value; },
    set failPath(value: string) { config.failPath = value; },
    set choose(value: () => Promise<string | undefined>) { config.choose = value; },
    close: async () => { await manager.stop(); await rm(directory, { recursive: true, force: true }); },
  };
}

function statusEvent(sessionId: string, status: string): ChiliEvent {
  return { id: `${sessionId}-${status}`, type: "session.status_changed", sessionId, time: Date.now(), payload: { status } } as ChiliEvent;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
