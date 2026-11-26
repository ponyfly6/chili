import { normalizePersistedError, type ProcessEvent, type ProcessLeaseSummary, type RuntimeSessionProcess, type SessionId, type TimestampMs, type PersistedToolPolicy } from "@chili/protocol";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { BashRunRequest, BashRunResult, BashRunner } from "./builtins/bash.js";
import type { ProcessOutputAccumulator, ProcessOutputSnapshot } from "./process-output-accumulator.js";

export interface ManagedProcessOwner {
  sessionId: SessionId;
  workspaceRoot: string;
}

export type ManagedProcessStatus = "running" | "exited" | "stopped" | "failed";

export interface ManagedProcessInfo {
  processId: string;
  status: ManagedProcessStatus;
  command: string;
  cwd: string;
  startedAt: number;
  finishedAt?: number;
  /** The authority the process tree holds, once its launch is prepared (design §5.2). */
  lease?: ProcessLeaseSummary;
}

export interface ManagedProcessSnapshot extends ManagedProcessInfo {
  output: ProcessOutputSnapshot;
  result?: BashRunResult;
  error?: string;
}

export interface ManagedProcessManagerOptions {
  maxRunning?: number;
  maxCompleted?: number;
  onEvent?: (event: ProcessEvent) => void;
  onNotice?: (owner: SessionId, processId: string, text: string, policy?: PersistedToolPolicy) => Promise<void>;
  onObserved?: (owner: SessionId, processId: string) => Promise<void>;
  onNoticeError?: (error: unknown) => void;
}

export interface ManagedProcessStartInput {
  owner: ManagedProcessOwner;
  noticeToolPolicy?: PersistedToolPolicy;
  runner: BashRunner;
  request: Omit<BashRunRequest, "signal" | "onOutput" | "onRawOutput" | "onLease">;
  capture: ProcessOutputAccumulator;
}

export interface ManagedProcessReadOptions {
  waitMs?: number;
  signal?: AbortSignal;
}

interface ManagedProcessEntry {
  owner: ManagedProcessOwner;
  info: ManagedProcessInfo;
  controller: AbortController;
  capture: ProcessOutputAccumulator;
  completion: Promise<void>;
  waiters: Set<() => void>;
  observedChars: number;
  noticeToolPolicy?: PersistedToolPolicy;
  output?: ProcessOutputSnapshot;
  result?: BashRunResult;
  error?: string;
  /** Ended by the Host because its permissions were tightened. */
  reclaimed?: boolean;
}

/** Owns non-interactive commands for one harness lifetime, including their cleanup. */
export class ManagedProcessManager {
  private readonly entries = new Map<string, ManagedProcessEntry>();
  private readonly maxRunning: number;
  private readonly maxCompleted: number;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(private readonly options: ManagedProcessManagerOptions = {}) {
    this.maxRunning = positiveInteger(options.maxRunning ?? 8, "maxRunning");
    this.maxCompleted = positiveInteger(options.maxCompleted ?? 32, "maxCompleted");
  }

  start(input: ManagedProcessStartInput): string {
    if (this.closed) throw new Error("Managed process manager is closed");
    if ([...this.entries.values()].filter((entry) => entry.info.status === "running").length >= this.maxRunning) {
      throw new Error(`Cannot start more than ${this.maxRunning} managed processes; stop an existing process first`);
    }
    const owner = canonicalOwner(input.owner);
    const workspaceRoot = canonicalPath(input.request.workspaceRoot);
    if (workspaceRoot !== owner.workspaceRoot) throw new Error("Process workspace does not match its owner");
    const cwd = canonicalPath(input.request.cwd);
    const local = relative(workspaceRoot, cwd);
    if (isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) {
      throw new Error("Process working directory must remain inside its workspace");
    }
    const processId = `process_${randomUUID()}`;
    const entry: ManagedProcessEntry = {
      owner,
      info: { processId, status: "running", command: input.request.command, cwd, startedAt: Date.now() },
      controller: new AbortController(),
      capture: input.capture,
      completion: Promise.resolve(),
      waiters: new Set(), observedChars: 0,
      ...(input.noticeToolPolicy ? { noticeToolPolicy: input.noticeToolPolicy } : {}),
    };
    const request = {
      ...input.request,
      workspaceRoot,
      cwd,
      ...(input.request.env ? { env: { ...input.request.env } } : {}),
    };
    const runner = input.runner;
    this.entries.set(processId, entry);
    // Register before invoking a runner, which may throw or finish synchronously.
    // Deferring also lets close/stop cancel a launch before it starts.
    entry.completion = Promise.resolve().then(() => this.run(entry, runner, request));
    this.options.onEvent?.({ type: "process.started", id: randomUUID(), sessionId: owner.sessionId, time: entry.info.startedAt as TimestampMs,
      payload: { ...processIdentity(entry), status: "running" } });
    return processId;
  }

  async read(
    owner: ManagedProcessOwner,
    processId: string,
    options: ManagedProcessReadOptions = {},
  ): Promise<ManagedProcessSnapshot> {
    const entry = this.ownedEntry(owner, processId);
    throwIfAborted(options.signal);
    const requestedWait = options.waitMs ?? 0;
    if (!Number.isFinite(requestedWait) || requestedWait < 0) throw new Error("waitMs must be a non-negative number");
    if (entry.info.status === "running" && requestedWait > 0) {
      await waitForCompletion(entry, Math.min(30_000, requestedWait), options.signal);
    }
    throwIfAborted(options.signal);
    const snapshot = await this.snapshot(entry);
    if (snapshot.status !== "running") await entry.completion;
    throwIfAborted(options.signal);
    return snapshot;
  }

  /** Called by a tool only once it is returning this snapshot to the model. */
  async observed(owner: ManagedProcessOwner, snapshot: ManagedProcessSnapshot): Promise<void> {
    const entry = this.entries.get(snapshot.processId);
    if (entry && !sameOwner(entry.owner, canonicalOwner(owner))) throw new Error("Process owner mismatch");
    if (snapshot.status === "running") {
      if (entry && !snapshot.output.truncated) entry.observedChars = Math.max(entry.observedChars, snapshot.output.preview.length);
    } else if (snapshot.status !== "stopped") {
      // Settlement enqueues before waking waiters. A concurrent terminal read
      // also waits for that commit before withdrawing, within the same tool batch.
      await this.options.onObserved?.(owner.sessionId, snapshot.processId);
    }
  }

  sessionProcesses(sessionId?: SessionId): RuntimeSessionProcess[] {
    return [...this.entries.values()].filter((entry) => !sessionId || entry.owner.sessionId === sessionId)
      .map((entry) => entry.info.status === "running"
        ? { ...processIdentity(entry), status: "running" } : settledProcess(entry, entry.info.status));
  }

  async stopProcess(sessionId: SessionId, processId: string): Promise<boolean> {
    const entry = this.entries.get(processId);
    if (entry?.owner.sessionId !== sessionId || entry.info.status !== "running") return false;
    this.requestStop(entry, "Process stopped");
    await entry.completion;
    return true;
  }

  list(owner: ManagedProcessOwner): ManagedProcessInfo[] {
    const canonical = canonicalOwner(owner);
    return [...this.entries.values()]
      .filter((entry) => sameOwner(entry.owner, canonical))
      .map((entry) => ({ ...entry.info }));
  }

  async stop(owner: ManagedProcessOwner, processId: string): Promise<ManagedProcessSnapshot> {
    const entry = this.ownedEntry(owner, processId);
    this.requestStop(entry, "Process stopped");
    await entry.completion;
    return this.snapshot(entry);
  }

  async stopSession(sessionId: SessionId, reason = "Session stopped"): Promise<boolean> {
    const running = [...this.entries.values()]
      .filter((entry) => entry.owner.sessionId === sessionId && entry.info.status === "running");
    for (const entry of running) this.requestStop(entry, reason);
    await Promise.all(running.map((entry) => entry.completion));
    if (reason === "session_deleted") {
      for (const [id, entry] of this.entries) if (entry.owner.sessionId === sessionId) this.entries.delete(id);
      this.publishSnapshot(sessionId);
    }
    return running.length > 0;
  }

  close(reason = "Runtime closed"): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const entries = [...this.entries.values()];
    let resolveClose!: () => void;
    let rejectClose!: (error: unknown) => void;
    this.closePromise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolveClose = resolvePromise;
      rejectClose = rejectPromise;
    });
    // Abort listeners can synchronously reenter close; publish its one promise first.
    for (const entry of entries) this.requestStop(entry, reason);
    void Promise.all(entries.map((entry) => entry.completion)).then(() => resolveClose(), rejectClose);
    return this.closePromise;
  }

  private async run(
    entry: ManagedProcessEntry,
    runner: BashRunner,
    request: ManagedProcessStartInput["request"],
  ): Promise<void> {
    try {
      throwIfAborted(entry.controller.signal);
      if (request.assertCurrentAuthorization) await request.assertCurrentAuthorization();
      throwIfAborted(entry.controller.signal);
      entry.result = await runner.run({
        ...request,
        signal: entry.controller.signal,
        onOutput: undefined,
        onRawOutput: (chunk) => entry.capture.append(chunk),
        onLease: (lease) => {
          // Process lists show the lease as soon as the tree holds it.
          if (entry.info.status !== "running") return;
          entry.info.lease = { ...lease, grants: [...lease.grants] };
          this.publishSnapshot(entry.owner.sessionId);
        },
      });
    } catch (error) {
      // A Host reclaim (tightened permissions) is a stop, not a failure; its reason is kept.
      if (error instanceof Error && error.name === "ProcessReclaimedError") { entry.reclaimed = true; entry.error = error.message; }
      else if (!entry.controller.signal.aborted) entry.error = normalizePersistedError(error).message;
    }
    try {
      entry.output = await entry.capture.finish();
    } catch (error) {
      entry.error ??= normalizePersistedError(error).message;
      entry.output = emptyOutput();
    }
    entry.info.status = entry.controller.signal.aborted || entry.reclaimed ? "stopped" : entry.error !== undefined ? "failed" : "exited";
    entry.info.finishedAt = Date.now();
    const { sessionId } = entry.owner;
    const { processId, status, finishedAt } = entry.info;
    this.options.onEvent?.({ type: "process.settled", id: randomUUID(), sessionId, time: finishedAt as TimestampMs,
      payload: settledProcess(entry, status) });
    if ((status !== "stopped" || entry.reclaimed) && this.options.onNotice) {
      try { await this.options.onNotice(sessionId, processId, processNoticeText(entry), entry.noticeToolPolicy); }
      catch (error) { this.options.onNoticeError?.(error); }
    }
    this.pruneCompleted();
    for (const wake of entry.waiters) wake();
  }

  private requestStop(entry: ManagedProcessEntry, reason: string): void {
    if (entry.info.status === "running" && !entry.controller.signal.aborted) entry.controller.abort(reason);
  }

  private ownedEntry(owner: ManagedProcessOwner, processId: string): ManagedProcessEntry {
    const canonical = canonicalOwner(owner);
    const entry = this.entries.get(processId);
    if (!entry || !sameOwner(entry.owner, canonical)) {
      throw new Error("Managed process is not available in this session and workspace");
    }
    return entry;
  }

  private async snapshot(entry: ManagedProcessEntry): Promise<ManagedProcessSnapshot> {
    const currentOutput = entry.output ?? await entry.capture.snapshot();
    const output = entry.output ?? currentOutput;
    return {
      ...entry.info,
      output: { ...output },
      ...(entry.result ? { result: { ...entry.result } } : {}),
      ...(entry.error !== undefined ? { error: entry.error } : {}),
    };
  }

  private pruneCompleted(): void {
    const completed = [...this.entries.values()]
      .filter((entry) => entry.info.status !== "running")
      .sort((left, right) => left.info.finishedAt! - right.info.finishedAt!);
    const pruned = new Set<SessionId>();
    for (const entry of completed.slice(0, Math.max(0, completed.length - this.maxCompleted))) {
      this.entries.delete(entry.info.processId);
      pruned.add(entry.owner.sessionId);
    }
    for (const sessionId of pruned) this.publishSnapshot(sessionId);
  }

  private publishSnapshot(sessionId: SessionId): void {
    this.options.onEvent?.({ type: "process.snapshot", id: randomUUID(), sessionId, time: Date.now() as TimestampMs,
      payload: { processes: this.sessionProcesses(sessionId) } });
  }
}

function settledProcess(entry: ManagedProcessEntry, status: Exclude<ManagedProcessStatus, "running">) {
  return { ...processIdentity(entry), status, finishedAt: entry.info.finishedAt!,
    ...(entry.result?.exitCode != null ? { exitCode: entry.result.exitCode } : {}),
    ...(entry.result?.signal ? { signal: entry.result.signal } : {}) };
}

function processIdentity(entry: ManagedProcessEntry) {
  const { processId, command, cwd, startedAt, lease } = entry.info;
  // Bound display data across the manager's retained handles so a reconnect
  // snapshot always fits the event stream. The tool retains the full command.
  const display = command.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "�");
  return { sessionId: entry.owner.sessionId, processId, command: display.length > 4096 ? display.slice(0, 4095) + "…" : display, cwd, startedAt,
    ...(lease ? { leaseSummary: { ...lease, grants: [...lease.grants] } } : {}) };
}

function processNoticeText(entry: ManagedProcessEntry): string {
  const { processId, command, startedAt, finishedAt, status } = entry.info;
  const firstLine = command.split(/[\r\n]/u, 1)[0]!.slice(0, 120);
  const reason = entry.result?.signal ? ` on signal ${entry.result.signal}`
    : entry.result?.exitCode != null ? ` with code ${entry.result.exitCode}` : "";
  const header = `Background process ${processId} (${firstLine}) ${status}${reason} after ${Math.max(0, finishedAt! - startedAt)} ms.`;
  const output = entry.output!;
  const unread = output.preview.slice(entry.observedChars);
  const detail = output.truncated || Buffer.byteLength(unread) > 2048 ? "Read its output with process read."
    : unread ? `Unread output:\n${unread}` : entry.error?.slice(0, 512);
  // Host warnings (e.g. a quarantined Git pointer file) reach the model with the completion notice.
  const hostNotices = (entry.result?.notices ?? []).slice(0, 4).map((notice) => `[host] ${notice.slice(0, 2_000)}`);
  const body = [detail ? `${header}\n${detail}` : header, ...hostNotices].join("\n");
  return body.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
}

function canonicalOwner(owner: ManagedProcessOwner): ManagedProcessOwner {
  return { sessionId: owner.sessionId, workspaceRoot: canonicalPath(owner.workspaceRoot) };
}

function canonicalPath(path: string): string {
  return realpathSync.native(resolve(path));
}

function sameOwner(left: ManagedProcessOwner, right: ManagedProcessOwner): boolean {
  return left.sessionId === right.sessionId && left.workspaceRoot === right.workspaceRoot;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error("Process operation aborted");
  error.name = "AbortError";
  throw error;
}

function waitForCompletion(entry: ManagedProcessEntry, waitMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveWait, rejectWait) => {
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      entry.waiters.delete(wake);
      if (error) rejectWait(error);
      else resolveWait();
    };
    const abort = (): void => {
      const error = new Error("Process read aborted");
      error.name = "AbortError";
      finish(error);
    };
    const wake = (): void => finish();
    const timer = setTimeout(() => finish(), waitMs);
    entry.waiters.add(wake);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function emptyOutput(): ProcessOutputSnapshot {
  return {
    preview: "",
    truncated: false,
    truncatedBy: null,
    totalLines: 0,
    totalBytes: 0,
    previewLines: 0,
    previewBytes: 0,
  };
}
