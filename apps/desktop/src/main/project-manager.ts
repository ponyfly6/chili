import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import type { ChiliEvent } from "@chili/protocol";
import type { RuntimeSessionSummary } from "@chili/sdk";
import { MAX_PINNED_TASKS, type DesktopEvent, type DesktopProject, type DesktopProjectOpener, type DesktopRequest, type DesktopResponse,
  type DesktopState } from "../shared/contracts.js";
import { safeDesktopErrorMessage } from "../shared/safe-error.js";
import type { DesktopControlService } from "./control-service.js";
import type { SidecarManager } from "./sidecar-manager.js";
import { DesktopProjectSettings, type SavedDesktopProject, type SavedPinnedTask } from "./project-settings.js";
import { projectFileUrl } from "./project-file.js";
import { projectRendererRuntimeEvent } from "./renderer-event-projection.js";

export interface DesktopProjectRuntime {
  sidecar: Pick<SidecarManager, "state" | "switchWorkspace" | "stop">;
  control: Pick<DesktopControlService, "invoke" | "beginShutdown" | "containMainProcesses" | "forceContainGitProcessGroups">;
}

interface ProjectEntry {
  saved: SavedDesktopProject;
  runtime?: DesktopProjectRuntime;
  starting?: Promise<void>;
  tasks: DesktopProject["recentTasks"];
  tasksLoaded: boolean;
  tasksRevision: number;
  running: Set<string>;
  inputs: Map<string, string>;
  refresh?: ReturnType<typeof setTimeout>;
  refreshing?: Promise<void>;
  refreshAgain: boolean;
}

export class DesktopProjectManager {
  private readonly entries = new Map<string, ProjectEntry>();
  private activeId: string | undefined;
  private selection: Promise<void> = Promise.resolve();
  private selecting = 0;
  private closing = false;
  private prewarming?: Promise<void>;

  constructor(private readonly options: {
    settings: DesktopProjectSettings;
    createRuntime(project: SavedDesktopProject): DesktopProjectRuntime;
    chooseDirectory(): Promise<string | undefined>;
    beforeActivate(): Promise<void>;
    activated(runtime: DesktopProjectRuntime): void;
    publish(event: DesktopEvent): void;
    resync(): void;
    /** Show the folder in Finder. */
    reveal(path: string): Promise<void>;
    openIn(path: string, app: DesktopProjectOpener): Promise<void>;
    openExternal(url: string): Promise<void>;
    openers(): Promise<DesktopProjectOpener[]>;
    /** Open the custom model endpoint file in the user's editor. */
    openProviderConfig(path: string): Promise<void>;
  }) {}

  async initialize(): Promise<void> {
    const saved = await this.options.settings.read();
    if (this.closing) return;
    for (const project of saved.projects) {
      const path = await realpath(project.path).catch(() => project.path);
      if (this.closing) return;
      const existing = [...this.entries.values()].find((entry) => entry.saved.path === path);
      if (!existing) this.entries.set(project.id, this.entry({ ...project, path }));
      if (project.id === saved.activeProjectId) this.activeId = existing?.saved.id ?? project.id;
    }
  }

  activeProjectId(): string | undefined { return this.activeId; }
  isSelecting(): boolean { return this.selecting > 0; }

  state(): DesktopState {
    const active = this.activeId ? this.entries.get(this.activeId) : undefined;
    const state = active?.runtime?.sidecar.state() ?? { sidecar: { phase: "idle" as const, attempt: 0 }, queuedBySession: {} };
    return {
      ...state,
      ...(active ? { projectId: active.saved.id, workspace: active.saved.path } : {}),
      projects: [...this.entries.values()].map((entry) => ({
        id: entry.saved.id, path: entry.saved.path, phase: entry.runtime?.sidecar.state().sidecar.phase ?? "idle",
        runningCount: entry.running.size, attentionCount: new Set(entry.inputs.values()).size,
        tasksLoaded: entry.tasksLoaded, recentTasks: entry.tasks, pinnedTasks: entry.saved.pinned ?? [],
      })),
    };
  }

  async invoke<Request extends DesktopRequest>(request: Request): Promise<DesktopResponse<Request>> {
    if (this.closing) throw new Error("Desktop is closing");
    if (request.type === "app.state") return this.state() as DesktopResponse<Request>;
    if (request.type === "workspace.select") {
      return this.serializeSelection(async () => {
        await this.options.beforeActivate();
        this.assertOpen();
        const directory = await this.options.chooseDirectory();
        this.assertOpen();
        return directory ? this.addInside(directory) : this.state();
      }) as Promise<DesktopResponse<Request>>;
    }
    if (request.type === "workspace.activate") return this.activate(request.id) as Promise<DesktopResponse<Request>>;
    if (request.type === "project.openers") return this.options.openers() as Promise<DesktopResponse<Request>>;
    if (request.type === "project.reveal" || request.type === "project.open" || request.type === "project.openFile") {
      const entry = this.entries.get(request.id);
      if (!entry) throw new Error("Project is no longer available");
      if (request.type === "project.reveal") await this.options.reveal(entry.saved.path);
      else if (request.type === "project.open") await this.options.openIn(entry.saved.path, request.app);
      else {
        if (!(await this.options.openers()).includes(request.app)) throw new Error("The selected editor is not installed");
        await this.options.openExternal(await projectFileUrl(entry.saved.path, request));
      }
      return { opened: true } as DesktopResponse<Request>;
    }
    if (request.type === "project.pin") {
      const { id, sessionId, title, pinned } = request;
      return this.serializeSelection(() => this.updatePins(id, (pins) => {
        const others = pins.filter((pin) => pin.id !== sessionId);
        if (pinned && others.length >= MAX_PINNED_TASKS) throw new Error(`最多置顶 ${MAX_PINNED_TASKS} 个会话`);
        return pinned ? [{ id: sessionId, title }, ...others] : others;
      })) as Promise<DesktopResponse<Request>>;
    }
    if (request.type === "project.remove") return this.serializeSelection(() => this.removeInside(request.id)) as Promise<DesktopResponse<Request>>;
    const id = request.projectId ?? this.activeId;
    const owner = id ? this.entries.get(id) : undefined;
    const runtime = owner?.runtime;
    if (!runtime) throw new Error("Open the project before using its tasks");
    if (request.type === "providers.config.open") {
      // The sidecar names the file; the renderer never supplies a path to open.
      const { configPath } = await runtime.control.invoke({ type: "providers.list" });
      await this.options.openProviderConfig(configPath);
      return { opened: true } as DesktopResponse<Request>;
    }
    // Capture the owner before awaiting; a later UI selection cannot redirect this request.
    const tasksRevision = owner!.tasksRevision;
    const result = await runtime.control.invoke(request);
    if (request.type === "sessions.list" && owner!.tasksRevision === tasksRevision) {
      this.updateTasks(id!, result as RuntimeSessionSummary[]);
    }
    if (request.type === "session.rename") {
      const { sessionId, title } = request;
      if (owner!.saved.pinned?.some((pin) => pin.id === sessionId)) {
        await this.serializeSelection(() => this.updatePins(id!, (pins) => pins.map((pin) => pin.id === sessionId ? { id: sessionId, title: title.slice(0, 160) } : pin)));
      }
    }
    if (request.type === "session.fork") this.scheduleTasks(id!);
    if (request.type === "session.archive" || request.type === "session.delete") {
      const entry = this.entries.get(id!);
      if (entry?.saved.pinned?.some((pin) => pin.id === request.sessionId)) {
        await this.serializeSelection(() => this.updatePins(id!, (pins) => pins.filter((pin) => pin.id !== request.sessionId)));
      }
      if (entry) {
        entry.tasksRevision += 1;
        entry.tasks = entry.tasks.filter((task) => task.id !== request.sessionId);
        entry.running.delete(request.sessionId);
        for (const [inputId, sessionId] of entry.inputs) {
          if (sessionId === request.sessionId) entry.inputs.delete(inputId);
        }
        this.publishState();
        this.scheduleTasks(id!);
      }
    }
    return result;
  }

  add(directory: string): Promise<DesktopState> {
    return this.serializeSelection(() => this.addInside(directory));
  }

  activate(id: string): Promise<DesktopState> {
    return this.serializeSelection(() => this.activateInside(id));
  }

  /** One startup pass in saved order, independent of the selection queue. */
  prewarm(): Promise<void> {
    return this.prewarming ??= this.prewarmSavedProjects();
  }

  private async prewarmSavedProjects(): Promise<void> {
    // Take the snapshot after any pending settings change has settled.
    await this.selection;
    let attempted = 0;
    for (const entry of [...this.entries.values()]) {
      if (this.closing || attempted >= 8) break;
      const { id } = entry.saved;
      if (id === this.activeId || this.entries.get(id) !== entry || entry.runtime?.sidecar.state().sidecar.phase === "healthy") continue;
      attempted++;
      try {
        const runtime = entry.runtime ??= this.options.createRuntime(entry.saved);
        await this.startProject(entry, runtime);
        await this.refreshTasks(id);
      } catch (error) {
        if (!this.closing && this.entries.get(id) === entry) {
          console.error("Failed to prewarm project", safeDesktopErrorMessage(error));
          this.publishState();
        }
      }
    }
  }

  private startProject(entry: ProjectEntry, runtime: DesktopProjectRuntime): Promise<void> {
    // A second switchWorkspace would supersede an in-flight launch for the same directory.
    return entry.starting ??= runtime.sidecar.switchWorkspace(entry.saved.path).finally(() => { delete entry.starting; });
  }

  observeState(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || this.closing) return;
    if (entry.runtime?.sidecar.state().sidecar.phase === "healthy") this.scheduleTasks(id);
    else { entry.running.clear(); entry.inputs.clear(); }
    this.publishState();
  }

  observeEvent(id: string, event: ChiliEvent): void {
    const entry = this.entries.get(id);
    if (!entry || this.closing) return;
    if (id === this.activeId) {
      // The sidecar has already advanced its durable cursor. Filter before the
      // renderer outbox allocates a sequence number, so ACKs stay contiguous.
      const projected = projectRendererRuntimeEvent(event);
      if (projected) this.options.publish({ type: "runtime.event", projectId: id, event: projected });
    }
    if (event.sessionId && event.type === "session.status_changed") {
      const sessionId = String(event.sessionId);
      if (["running", "waiting_for_approval", "cancelling"].includes(event.payload.status)) entry.running.add(sessionId);
      else entry.running.delete(sessionId);
      this.publishState();
    }
    if (event.sessionId && event.type === "user_input.requested") {
      entry.inputs.set(String(event.payload.inputId), String(event.sessionId));
      this.publishState();
    }
    if (event.sessionId && (event.type === "user_input.resolved" || event.type === "user_input.cancelled")) {
      entry.inputs.delete(String(event.payload.inputId));
      this.publishState();
    }
    // A decidable approval card needs the person just like a question does; count it on its root.
    if (event.type === "approval.requested" && event.payload.card && event.payload.revision !== undefined) {
      entry.inputs.set(`approval:${String(event.payload.approvalId)}`, String(event.payload.card.rootSessionId));
      this.publishState();
    }
    if (event.type === "approval.resolved" && entry.inputs.delete(`approval:${String(event.payload.approvalId)}`)) this.publishState();
    if (event.type.startsWith("session.") || event.type === "turn.completed") this.scheduleTasks(id);
  }

  observeQueue(id: string, sessionId: string, count: number): void {
    if (!this.closing && id === this.activeId) this.options.publish({ type: "queue.changed", projectId: id, sessionId, count });
  }

  beginShutdown(): void {
    this.closing = true;
    for (const entry of this.entries.values()) {
      if (entry.refresh) clearTimeout(entry.refresh);
      entry.runtime?.control.beginShutdown();
    }
  }

  async stop(): Promise<void> {
    this.beginShutdown();
    // Start every containment owner together, including background projects.
    const results = await Promise.allSettled([...this.entries.values()].flatMap(({ runtime }) => runtime
      ? [runtime.sidecar.stop(), runtime.control.containMainProcesses()] : []));
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Project process containment failed");
  }

  forceContainGitProcessGroups(): void {
    for (const entry of this.entries.values()) entry.runtime?.control.forceContainGitProcessGroups();
  }

  private async addInside(directory: string): Promise<DesktopState> {
    const path = await realpath(directory);
    if (!(await stat(path)).isDirectory()) throw new Error("Choose a project directory");
    this.assertOpen();
    let entry = [...this.entries.values()].find((entry) => entry.saved.path === path);
    const newlyAdded = !entry;
    if (!entry) {
      if (this.entries.size >= 64) throw new Error("Up to 64 projects can be saved");
      entry = this.entry({ id: randomUUID(), path });
      this.entries.set(entry.saved.id, entry);
    }
    try {
      return await this.activateInside(entry.saved.id);
    } catch (error) {
      // A failed settings write must not leave an unsaved, unusable project.
      if (newlyAdded && !entry.runtime && this.activeId !== entry.saved.id) this.entries.delete(entry.saved.id);
      throw error;
    }
  }

  private async activateInside(id: string): Promise<DesktopState> {
    this.assertOpen();
    const entry = this.entries.get(id);
    if (!entry) throw new Error("Project is no longer available");
    if (id === this.activeId && entry.runtime?.sidecar.state().sidecar.phase === "healthy") return this.state();
    await this.options.beforeActivate();
    this.assertOpen();
    await this.options.settings.write({ projects: [...this.entries.values()].map((entry) => entry.saved), activeProjectId: id });
    this.assertOpen();
    const runtime = entry.runtime ??= this.options.createRuntime(entry.saved);
    const cold = runtime.sidecar.state().sidecar.phase !== "healthy";
    this.activeId = id;
    this.options.activated(runtime);
    this.publishState();
    try {
      // Each SidecarManager only ever owns this one directory. Re-selecting a
      // healthy project reuses its process and queues without stopping either.
      await this.startProject(entry, runtime);
    } finally {
      if (!this.closing) {
        this.publishState();
        this.options.resync();
        if (cold) void this.refreshTasks(id).catch(() => undefined);
        else this.scheduleTasks(id);
      }
    }
    return this.state();
  }

  private async updatePins(id: string, update: (pins: SavedPinnedTask[]) => SavedPinnedTask[]): Promise<DesktopState> {
    this.assertOpen();
    const entry = this.entries.get(id);
    if (!entry) throw new Error("Project is no longer available");
    const previous = entry.saved;
    const { pinned: _pinned, ...rest } = previous;
    const pinned = update(previous.pinned ?? []);
    entry.saved = pinned.length ? { ...rest, pinned } : rest;
    try {
      await this.saveProjects();
    } catch (error) {
      entry.saved = previous;
      throw error;
    }
    this.publishState();
    return this.state();
  }

  /** Forget a folder in the sidebar; its files and conversations stay on disk. */
  private async removeInside(id: string): Promise<DesktopState> {
    this.assertOpen();
    const entry = this.entries.get(id);
    if (!entry) return this.state();
    if (entry.running.size > 0) throw new Error("先停止这个目录里正在处理的会话，再从侧栏移除");
    if (id === this.activeId) {
      const next = [...this.entries.values()].find((other) => other.saved.id !== id);
      if (!next) throw new Error("至少要保留一个目录");
      await this.activateInside(next.saved.id);
    }
    this.entries.delete(id);
    try {
      await this.saveProjects();
    } catch (error) {
      this.entries.set(id, entry);
      throw error;
    }
    if (entry.refresh) clearTimeout(entry.refresh);
    this.publishState();
    if (entry.runtime) {
      entry.runtime.control.beginShutdown();
      await Promise.allSettled([entry.runtime.sidecar.stop(), entry.runtime.control.containMainProcesses()]);
    }
    return this.state();
  }

  private saveProjects(): Promise<void> {
    return this.options.settings.write({ projects: [...this.entries.values()].map((entry) => entry.saved),
      ...(this.activeId ? { activeProjectId: this.activeId } : {}) });
  }

  private serializeSelection<T>(operation: () => Promise<T>): Promise<T> {
    this.selecting += 1;
    const next = this.selection.then(() => { this.assertOpen(); return operation(); });
    this.selection = next.then(() => undefined, () => undefined);
    return next.finally(() => { this.selecting -= 1; });
  }

  private assertOpen(): void { if (this.closing) throw new Error("Desktop is closing"); }
  private entry(saved: SavedDesktopProject): ProjectEntry {
    return { saved, tasks: [], tasksLoaded: false, tasksRevision: 0, running: new Set(), inputs: new Map(), refreshAgain: false };
  }
  private publishState(): void { if (!this.closing) this.options.publish({ type: "state.changed", state: this.state() }); }

  private scheduleTasks(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || this.closing || entry.refresh) return;
    if (entry.refreshing) { entry.refreshAgain = true; return; }
    entry.refresh = setTimeout(() => {
      delete entry.refresh;
      void this.refreshTasks(id).catch(() => undefined);
    }, 150);
  }

  private async refreshTasks(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || this.closing) return;
    if (entry.refresh) {
      clearTimeout(entry.refresh);
      delete entry.refresh;
    }
    if (entry.runtime?.sidecar.state().sidecar.phase !== "healthy") return;
    if (entry.refreshing) return entry.refreshing;
    const tasksRevision = entry.tasksRevision;
    return entry.refreshing = entry.runtime.control.invoke({ type: "sessions.list", status: "all" })
      .then((sessions) => { if (entry.tasksRevision === tasksRevision) this.updateTasks(id, sessions); })
      .finally(() => {
        delete entry.refreshing;
        if (entry.refreshAgain) { entry.refreshAgain = false; this.scheduleTasks(id); }
      });
  }

  private updateTasks(id: string, sessions: RuntimeSessionSummary[]): void {
    const entry = this.entries.get(id);
    if (!entry || this.closing) return;
    const tasks = sessions.filter((session) => !session.agent && session.status === "active")
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8)
      .map((session) => ({ id: String(session.id), title: (session.title || session.preview || "Untitled task").slice(0, 160),
        status: session.status, updatedAt: session.updatedAt }));
    if (entry.tasksLoaded && JSON.stringify(tasks) === JSON.stringify(entry.tasks)) return;
    entry.tasks = tasks;
    entry.tasksLoaded = true;
    this.publishState();
  }
}
