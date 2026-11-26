/**
 * Formal-entry harness for the conformance cases (design §11).
 *
 * Every case gets a real `createChiliHost` behind the real runtime HTTP server
 * and talks to it through the SDK `HttpRuntimeClient`, as the CLI, TUI and
 * desktop do. The task model is scripted (it replays tool calls written in the
 * prompt), the reviewer model returns scripted decisions, and a fake human
 * client attaches over HTTP and resolves approval cards with scripted actions.
 * Nothing else is stubbed: Bash, rg, Git, MCP stdio servers and the sandbox
 * backend are the platform's real ones unless a case replaces the backend on
 * purpose (S1, P2).
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRouter, ModelStreamEvent, ModelStreamInput } from "@chili/core";
import { createChiliHost, REVIEWER_SYSTEM_INSTRUCTIONS, type ChiliHost, type ChiliHostOptions, type HostModule } from "@chili/host";
import { directConnector, isPublicAddress, startOrigin, startTrap, type OriginServer, type TrapServer } from "@chili/host/testing";
import type {
  ApprovalCard,
  ApprovalDecisionAction,
  ChiliEvent,
  Message,
  RuntimePermissionProfileId,
  SessionId,
  ToolCallPart,
  ToolResultPart,
} from "@chili/protocol";
import { HttpRuntimeClient, type RuntimePendingApprovalRequest } from "@chili/sdk";
import { startRuntimeHttpServer, type RuntimeHttpServer } from "@chili/server";

export const GIT_ENV = Object.freeze({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });

/**
 * Where fixtures live. On Linux the sandbox replaces host /tmp with a private
 * one and shows the host's read-only at /run/chili/host-tmp (design §8.3), so
 * fixtures that commands must reach by their real path go to /var/tmp.
 */
export function conformanceTempRoot(): string {
  return process.env.CHILI_CONFORMANCE_TMP ?? (process.platform === "linux" ? "/var/tmp" : tmpdir());
}

export async function scratchDir(name: string): Promise<string> {
  return realpath(await mkdtemp(join(conformanceTempRoot(), `chili-conf-${name}-`)));
}

export function git(cwd: string, args: readonly string[], env: Record<string, string> = {}): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...GIT_ENV, ...env } });
}

export function tryGit(cwd: string, args: readonly string[]): string {
  try { return git(cwd, args).trim(); } catch { return ""; }
}

/** A repository with one commit and a local identity (no global config is read). */
export async function initRepo(dir: string, files: Record<string, string> = { "README.md": "fixture\n" }): Promise<void> {
  await mkdir(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  for (const [key, value] of [["user.name", "Conformance"], ["user.email", "conformance@example.invalid"], ["commit.gpgSign", "false"]] as const) {
    git(dir, ["config", key, value]);
  }
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(dir, name, ".."), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
}

// ---------------------------------------------------------------- models

export interface ScriptedCall {
  tool: string;
  input: Record<string, unknown>;
}

/** One model response: a single tool call, several parallel calls, or a final text. */
export type ScriptStep = ScriptedCall | readonly ScriptedCall[] | { text: string };

const SCRIPT_PREFIX = "CONFORMANCE-SCRIPT:";

/**
 * Replays tool calls. The prompt names a registered script; the step index is
 * the number of tool-calling assistant messages since that prompt, so child
 * Agents (whose task text names their own script) work the same way.
 */
export class ScriptedTaskModel implements ModelRouter {
  readonly #scripts = new Map<string, ScriptStep[]>();
  readonly #reactions: Array<{ pattern: RegExp; id: string }> = [];
  /** Reaction scripts by the user message that triggered them. */
  readonly #active = new Map<string, string>();
  #next = 0;

  register(steps: readonly ScriptStep[]): string {
    const id = `s${++this.#next}`;
    this.#scripts.set(id, [...steps]);
    return `${SCRIPT_PREFIX}${id}`;
  }

  /** Once a user message without a script matches `pattern` (e.g. a Host correction note), replay `steps`. */
  reactTo(pattern: RegExp, steps: readonly ScriptStep[]): void {
    const id = this.register([...steps, { text: "done" }]).slice(SCRIPT_PREFIX.length);
    this.#reactions.push({ pattern, id });
  }

  async *stream(input: ModelStreamInput): AsyncIterable<ModelStreamEvent> {
    const lastUser = input.messages.findLastIndex((message) => message.role === "user");
    const text = input.messages[lastUser]?.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("") ?? "";
    const match = new RegExp(`${SCRIPT_PREFIX}(s\\d+)`).exec(text);
    let scriptId = match?.[1];
    if (!scriptId) {
      const reaction = this.#reactions.findIndex((item) => item.pattern.test(text));
      if (reaction >= 0) {
        scriptId = this.#reactions[reaction]!.id;
        // Consumed once the reaction's first step was issued for this message.
        if (!input.messages.slice(lastUser + 1).some((message) => message.role === "assistant")) this.#reactions.splice(reaction, 1);
        this.#scripts.set(`${scriptId}`, this.#scripts.get(scriptId)!);
        this.#active.set(input.messages[lastUser]!.id, scriptId);
      } else {
        scriptId = this.#active.get(input.messages[lastUser]?.id ?? "");
      }
    }
    const script = scriptId ? this.#scripts.get(scriptId) : undefined;
    if (!script) {
      yield { type: "text_delta", text: "ack" };
      yield { type: "finish", reason: "stop" };
      return;
    }
    const done = input.messages.slice(lastUser + 1)
      .filter((message) => message.role === "assistant" && message.parts.some((part) => part.type === "tool_call")).length;
    const step = script[done];
    if (!step || "text" in step) {
      yield { type: "text_delta", text: step && "text" in step ? step.text : "done" };
      yield { type: "finish", reason: "stop" };
      return;
    }
    for (const call of Array.isArray(step) ? step : [step as ScriptedCall]) {
      yield { type: "tool_call", name: call.tool, input: call.input };
    }
    yield { type: "finish", reason: "tool_use" };
  }
}

export type ReviewerDecision = "allow" | "deny" | "throw" | "garbage";

/** The automatic reviewer: answers with scripted decisions (default allow) and records every request. */
export class ScriptedReviewer implements ModelRouter {
  readonly decisions: ReviewerDecision[] = [];
  readonly requests: string[] = [];
  fallback: ReviewerDecision = "allow";

  get calls(): number { return this.requests.length; }

  async *stream(input: ModelStreamInput): AsyncIterable<ModelStreamEvent> {
    if (!input.system.some((part) => part.includes(REVIEWER_SYSTEM_INSTRUCTIONS))) throw new Error("unexpected non-review request to the reviewer");
    this.requests.push(JSON.stringify(input.messages));
    const decision = this.decisions.shift() ?? this.fallback;
    if (decision === "throw") throw new Error("conformance reviewer outage");
    if (decision === "garbage") {
      yield { type: "text_delta", text: "not json at all" };
    } else {
      yield { type: "text_delta", text: JSON.stringify({ decision, reason: `conformance ${decision}` }) };
    }
    yield { type: "finish", reason: "stop" };
  }
}

// ---------------------------------------------------------------- human client

export interface HumanDecision {
  action: ApprovalDecisionAction;
  feedback?: string;
}

/** `hold` leaves the card pending; the case resolves it itself (double click, concurrent decisions). */
export type HumanHandler = (approval: RuntimePendingApprovalRequest & { card: ApprovalCard }) => Promise<HumanDecision | "hold"> | HumanDecision | "hold";

export interface SeenApproval {
  approval: RuntimePendingApprovalRequest & { card: ApprovalCard };
  decision?: HumanDecision;
  unexpected?: boolean;
}

/**
 * Attaches presence over HTTP for each root conversation, lists pending cards
 * through the SDK and decides with `resolveApproval`, like the real clients.
 * A card without a scripted handler is denied and flagged as unexpected.
 */
export class FakeHuman {
  readonly handlers: HumanHandler[] = [];
  /** Decision for cards without a scripted handler; such cards then count as expected. */
  defaultAction: ApprovalDecisionAction | undefined;
  readonly seen: SeenApproval[] = [];
  readonly errors: unknown[] = [];
  readonly #known = new Set<string>();
  readonly #stop = new AbortController();
  #loop: Promise<void> | undefined;

  constructor(readonly client: HttpRuntimeClient) {}

  get cards(): ApprovalCard[] { return this.seen.map((entry) => entry.approval.card); }
  get unexpected(): number { return this.seen.filter((entry) => entry.unexpected).length; }

  push(...handlers: Array<HumanHandler | HumanDecision["action"]>): void {
    for (const handler of handlers) this.handlers.push(typeof handler === "string" ? () => ({ action: handler }) : handler);
  }

  async attach(rootSessionId: SessionId): Promise<void> {
    await new Promise<void>((attached, failed) => {
      this.client.attachApprovalClient({ rootSessionId, kind: "conformance", interactive: true, signal: this.#stop.signal, onAttached: attached })
        .catch((error: unknown) => { if (!this.#stop.signal.aborted) failed(error); });
    });
    this.#loop ??= this.#poll();
  }

  async #poll(): Promise<void> {
    while (!this.#stop.signal.aborted) {
      const pending = await this.client.listPendingApprovals().catch(() => []);
      for (const approval of pending) {
        if (!approval.card || approval.revision === undefined || this.#known.has(approval.id)) continue;
        this.#known.add(approval.id);
        const entry: SeenApproval = { approval: approval as SeenApproval["approval"] };
        this.seen.push(entry);
        const handler = this.handlers.shift();
        let decision: HumanDecision | "hold";
        try {
          decision = handler ? await handler(entry.approval) : { action: this.defaultAction ?? "deny" };
        } catch (error) {
          this.errors.push(error);
          decision = { action: "deny" };
        }
        if (!handler && !this.defaultAction) entry.unexpected = true;
        if (decision === "hold") continue;
        entry.decision = decision;
        await this.client.resolveApproval({
          rootSessionId: approval.card.rootSessionId, approvalId: approval.id, revision: approval.revision, action: decision.action,
          ...(decision.feedback ? { feedback: decision.feedback } : {}),
        }).catch((error: unknown) => { this.errors.push(error); });
      }
      await Bun.sleep(10);
    }
  }

  async close(): Promise<void> {
    this.#stop.abort();
    await this.#loop?.catch(() => undefined);
  }
}

// ---------------------------------------------------------------- simulated public internet

/**
 * As in the egress-proxy test harness: documentation-block addresses count as
 * public and are dialed to two local origins; every other dial lands on a trap,
 * so a private or loopback leak through the proxy is observable.
 */
export interface SimulatedInternet {
  alpha: OriginServer;
  beta: OriginServer;
  trap: TrapServer;
  options: NonNullable<ChiliHostOptions["egressProxy"]>;
  close(): Promise<void>;
}

export async function startSimulatedInternet(): Promise<SimulatedInternet> {
  const alpha = await startOrigin("alpha");
  const beta = await startOrigin("beta");
  const trap = await startTrap();
  const simulated = new Map<string, number>([["198.51.100.10", alpha.port], ["198.51.100.20", beta.port]]);
  const answers: Record<string, string[]> = {
    "alpha.public.test": ["198.51.100.10"], "beta.public.test": ["198.51.100.20"], "private.lan.test": ["10.20.30.40"], "loop.public.test": ["127.0.0.1"],
  };
  return {
    alpha, beta, trap,
    options: {
      resolver: async (host: string) => {
        const found = answers[host];
        if (!found) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" });
        return found;
      },
      connect: (request) => directConnector({ ...request, address: "127.0.0.1", family: 4, port: simulated.get(request.address) ?? trap.port }),
      isPublicAddress: (address: string) => simulated.has(address) || isPublicAddress(address),
      networkInterfaces: () => ({}),
    },
    close: async () => { await Promise.all([alpha.close(), beta.close(), trap.close()]); },
  };
}

// ---------------------------------------------------------------- host + sessions

export interface HarnessOptions {
  name: string;
  /** Existing workspace (a fresh Git repository is created otherwise). */
  workspace?: string;
  scratch?: string;
  profile?: RuntimePermissionProfileId;
  sandboxBackend?: ChiliHostOptions["sandboxBackend"];
  bashRunner?: ChiliHostOptions["bashRunner"];
  classifierFetch?: ChiliHostOptions["classifierFetch"];
  modules?: readonly HostModule[];
  mcpConnectMode?: ChiliHostOptions["mcpConnectMode"];
  chiliHome?: string;
  reviewTimeoutMs?: number;
  /** Inject the simulated public internet into the managed egress proxy (default on). */
  internet?: boolean;
}

export interface CallRecord {
  callId: string;
  toolName: string;
  input: unknown;
  result?: ToolResultPart;
}

export interface RunOutcome {
  status: string;
  error?: string;
  calls: CallRecord[];
}

export interface StructuredBash {
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  denial?: { kind: string; hint: string };
}

export function bashData(call: CallRecord | undefined): StructuredBash {
  return (call?.result?.structuredData ?? {}) as StructuredBash;
}

export function resultText(call: CallRecord | undefined): string {
  return `${call?.result?.output ?? ""}\n${call?.result?.error ?? ""}`;
}

export class Harness {
  readonly sessions: ConformanceSession[] = [];
  #closed = false;
  /** Only a scratch directory the harness created itself is removed on close. */
  ownsScratch = false;

  private constructor(
    /** Every event the Host reported through `onEvent` (including transient process events). */
    readonly events: ChiliEvent[],
    readonly scratch: string,
    readonly workspace: string,
    readonly chiliHome: string,
    readonly host: ChiliHost,
    readonly server: RuntimeHttpServer,
    readonly client: HttpRuntimeClient,
    readonly model: ScriptedTaskModel,
    readonly reviewer: ScriptedReviewer,
    readonly human: FakeHuman,
    readonly internet: SimulatedInternet | undefined,
  ) {}

  static async start(options: HarnessOptions): Promise<Harness> {
    const scratch = options.scratch ?? await scratchDir(options.name);
    const workspace = options.workspace ?? join(scratch, "workspace");
    if (!options.workspace) await initRepo(workspace);
    const chiliHome = options.chiliHome ?? join(scratch, "chili-home");
    await mkdir(chiliHome, { recursive: true });
    const model = new ScriptedTaskModel();
    const reviewer = new ScriptedReviewer();
    const internet = options.internet === false ? undefined : await startSimulatedInternet();
    const events: ChiliEvent[] = [];
    let host: ChiliHost | undefined;
    try {
      host = await createChiliHost({
        cwd: workspace,
        chiliHome,
        model: "fake",
        permissionProfile: options.profile ?? "request-approval",
        modelRouter: model,
        reviewerModelRouter: reviewer,
        mcpConnectMode: options.mcpConnectMode ?? "manual",
        staleTurnRecoveryIntervalMs: false,
        onEvent: (event) => { events.push(event); },
        ...(internet ? { egressProxy: internet.options } : {}),
        ...(options.sandboxBackend !== undefined ? { sandboxBackend: options.sandboxBackend } : {}),
        ...(options.bashRunner ? { bashRunner: options.bashRunner } : {}),
        ...(options.classifierFetch ? { classifierFetch: options.classifierFetch } : {}),
        ...(options.modules ? { modules: options.modules } : {}),
        ...(options.reviewTimeoutMs ? { reviewTimeoutMs: options.reviewTimeoutMs } : {}),
      });
      const server = startRuntimeHttpServer({
        service: host.service, store: host.events, agents: host.agents, approvals: host.approvals,
        corrections: host, permissions: host.permissions, commands: host.commands, mcp: host.mcp,
      });
      const client = new HttpRuntimeClient({ baseUrl: server.url });
      const harness = new Harness(events, scratch, workspace, chiliHome, host, server, client, model, reviewer, new FakeHuman(client), internet);
      harness.ownsScratch = !options.scratch;
      return harness;
    } catch (error) {
      await host?.close().catch(() => undefined);
      await internet?.close();
      throw error;
    }
  }

  /** A new root conversation in `profile`, with the fake human attached for its cards. */
  async session(profile: RuntimePermissionProfileId = "request-approval"): Promise<ConformanceSession> {
    const ref = await this.client.createSession();
    const session = new ConformanceSession(this, ref.sessionId);
    await session.setMode(profile);
    await this.human.attach(ref.sessionId);
    this.sessions.push(session);
    return session;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.human.close();
    await this.server.close().catch(() => undefined);
    await this.host.close().catch(() => undefined);
    await this.internet?.close().catch(() => undefined);
    if (this.ownsScratch && process.env.CHILI_CONFORMANCE_KEEP !== "1") await rm(this.scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

export class ConformanceSession {
  constructor(readonly harness: Harness, readonly id: SessionId) {}

  async setMode(profile: RuntimePermissionProfileId): Promise<void> {
    const client = this.harness.client;
    const current = await client.getSessionPermissions({ sessionId: this.id });
    if (current.profile === profile) return;
    await client.setSessionPermissions({ sessionId: this.id, profile, expectedRevision: current.revision, idempotencyKey: crypto.randomUUID() });
  }

  /** Durable messages with each tool result's `structuredData` (the HTTP projection omits it). */
  async messages(): Promise<Message[]> {
    return this.harness.host.store.messages(this.id);
  }

  /** Submit one prompt that replays `steps`, wait until the conversation is idle and pair calls with results. */
  async run(steps: readonly ScriptStep[], options: { cwd?: string } = {}): Promise<RunOutcome> {
    // Agent completion notices may still be running a follow-up turn of this conversation.
    await this.harness.host.waitForAgents();
    await this.harness.host.service.waitForIdle();
    const before = (await this.messages()).length;
    const text = this.harness.model.register([...steps, { text: "done" }]);
    const outcome = await this.harness.client.submitPrompt({ sessionId: this.id, text, ...(options.cwd ? { cwd: options.cwd } : {}) });
    await this.harness.host.service.waitForIdle();
    return {
      status: outcome.status,
      ...("error" in outcome && outcome.error ? { error: outcome.error.message } : {}),
      calls: pairCalls((await this.messages()).slice(before)),
    };
  }

  /** Start a prompt without waiting (for cards that must be observed while the call waits). */
  start(steps: readonly ScriptStep[]): Promise<RunOutcome> {
    return this.run(steps);
  }
}

export function pairCalls(messages: readonly Message[]): CallRecord[] {
  const calls: CallRecord[] = [];
  const byId = new Map<string, CallRecord>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "tool_call") {
        const call: CallRecord = { callId: (part as ToolCallPart).callId, toolName: part.toolName, input: part.input };
        calls.push(call);
        byId.set(call.callId, call);
      } else if (part.type === "tool_result") {
        const call = byId.get(part.callId);
        if (call) call.result = part;
      }
    }
  }
  return calls;
}

export function bash(command: string, extra: Record<string, unknown> = {}): ScriptedCall {
  return { tool: "bash", input: { command, ...extra } };
}

export function escalated(command: string, targets: { network?: unknown[]; write?: unknown[] }, justification = "Conformance fixture needs this exact access"): ScriptedCall {
  return bash(command, { sandbox_permissions: "require_escalated", justification, permission_targets: { network: targets.network ?? [], write: targets.write ?? [] } });
}

export const loopbackConnect = (port: number, protocol: "tcp" | "udp" = "tcp") => ({ kind: "loopback", protocol, port, operation: "connect" });
export const loopbackListen = (port: number) => ({ kind: "loopback", protocol: "tcp", port, operation: "listen" });

export async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs: number, intervalMs = 25): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await Bun.sleep(intervalMs);
  }
  return await predicate();
}
