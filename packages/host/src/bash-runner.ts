import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ProcessLeaseSummary, RuntimePermissionProfileId, SessionId, TurnId } from "@chili/protocol";
import {
  bashArguments,
  chiliReservedPorts,
  createUnsandboxedBashRunner,
  diagnoseSandboxDenial,
  isNarrowWriteDelegation,
  isRestrictedDelegation,
  runProcess,
  shortGrantLabels,
  SandboxLaunchRefusedError,
  ToolResourceError,
  EMPTY_PERMISSION_TARGETS,
  type BashRunner,
  type BashRunRequest,
  type ExecutionGrant,
  type HelperProcessLauncher,
  type BashRunResult,
  type SandboxGrantViolation,
  type ExecutionPermitBinding,
  type ExecutionPermitIssuer,
  type SandboxBackend,
  type SandboxGrantSummary,
  type ToolResourceDenials,
} from "@chili/tools";
import { quarantineCreatedGitObjects, quarantineNotice, type QuarantinedGitObject } from "./git-pointer-quarantine.js";
import { assertApprovedWriteTargetsCurrent, compileSandboxPolicy, dangerousGitConfig, gitConfigChanges, gitConfigWriteTargets } from "./sandbox-policy.js";
import { applyEgressProxyEnv, stripInheritedProxyEnv } from "./egress-proxy/env.js";
import type { ProcessLeaseRecords } from "./process-leases.js";

export interface ShellPermissionSettings {
  profile: RuntimePermissionProfileId;
  revision: number;
  globalRevision?: number;
  /** Session loopback of the root conversation (design §5, N4). */
  allowSessionLoopback?: boolean;
}

/** The slice of the egress proxy manager the runner uses. */
export interface EgressLeaseProvider {
  openGrant(request:
    | { leaseId: string; mode?: "internet"; lanTargets?: readonly { address: string; port: number }[]; noProxy?: readonly string[] }
    | { leaseId: string; mode: "lan"; targets: readonly { address: string; port: number }[]; noProxy?: readonly string[] }): Promise<{
    port: number; env: Readonly<Record<string, string>>; grants: readonly SandboxGrantSummary[];
    /** What the lease lets through (the managed manager always reports it). */
    mode?: "internet" | "lan";
    /** Stops accepting new connections; existing ones stay until `close`. */
    freeze?(): void;
    /** Freezes and drops every connection, keeping the port bound until `close` (a timed-out reclaim). */
    sever?(): void;
    close(): Promise<void>;
  }>;
}

export interface HostBashRunnerOptions {
  /** The Host permit authority shared with the execution gate. */
  permits: ExecutionPermitIssuer;
  /** Where Git pointer files created by a sandboxed tree are moved (`<CHILI_HOME>/run/quarantine`, defect D5). */
  quarantineDirectory?: string;
  /** Restricted-mode backend; undefined means no backend, so restricted Bash is unavailable. */
  backend?: SandboxBackend | (() => SandboxBackend | undefined);
  /** Current root-session settings, rechecked immediately before spawn. */
  settings?: (sessionId: SessionId) => Promise<ShellPermissionSettings>;
  /** Full Access host runner. Defaults to the unsandboxed runner. */
  hostRunner?: BashRunner;
  /**
   * Test seam: replaces the process launch in both modes after every Host
   * check and the permit consumption. It receives the compiled policy.
   */
  launcher?: BashRunner;
  /** Parent directory for per-launch private temp directories. */
  tempRoot?: string;
  /**
   * Managed egress proxy (design §5.1). Approved `internet` / `lan` increments
   * get a per-launch lease whose port is the only network the sandbox reaches.
   */
  egress?: EgressLeaseProvider;
  /** Running-launch registry; a tightening mode change ends launches beyond the new boundary. */
  launches?: { beginLaunch(input: { rootSessionId: SessionId; profile: RuntimePermissionProfileId; rootTurnId?: TurnId; permitId?: string }): {
    signal: AbortSignal; end(): void;
    /** Marks the launch as depending on session loopback: turning it off reclaims this tree. */
    useSessionLoopback?(): void;
    /** What a timed-out reclaim closes at once: this launch's proxy lease and forwarding, or its tree (with its process group). */
    onForceClose?(close: () => void, group?: number): void;
  } };
  /** Ports session loopback never opens: Chili's own listeners, read at each launch. */
  hostOwnedPorts?: () => Iterable<number>;
  /** Durable lease records, so a restarted Host can release what a crashed one left (design §5.2). */
  leases?: ProcessLeaseRecords;
  /** Chili's own state under `CHILI_HOME`, protected in every launch (read at each launch). */
  hostState?: () => readonly string[];
  /** `CHILI_HOME`, whose protection the policy compiles from this launch's write roots (preferred over `hostState`). */
  chiliHome?: string;
  resolveResourceDenials?: (request: BashRunRequest) => Promise<ToolResourceDenials | undefined> | ToolResourceDenials | undefined;
}

/**
 * The complete environment of a sandboxed command: the same small inherited
 * set as host launches (`process.ts` normalizeEnv), then the call's overrides.
 * Host credentials such as provider API keys are never inherited.
 */
export function sandboxCommandEnv(overrides: Readonly<Record<string, string | undefined>> | undefined): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["PATH", "HOME", "SHELL", "LANG", "LC_ALL", "TERM"] as const) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // `undefined` means "unset" (the fixed Git helper clears GIT_DIR and friends); backends only take strings.
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** No backend on this machine: the restricted modes refuse fixed helpers instead of starting them on the host. */
export const unavailableHelperLauncher: HelperProcessLauncher = async (helper) => {
  throw new ToolResourceError(`backend_unavailable: the ${helper.command} helper cannot start because no shell sandbox is available on this machine. The user can switch this session to Full Access.`);
};

/**
 * Fixed `rg`/Git helpers of the direct tools in the restricted modes (design
 * §3.2): launched through the same backend, offline, under the call's scope.
 * Search and filter checks are read-only; the Git helper may write the
 * workspace and Git working data like an in-sandbox Bash command.
 */
export function createSandboxedHelperLauncher(options: {
  backend: SandboxBackend; grant: ExecutionGrant; tempRoot?: string; hostState?: () => readonly string[]; chiliHome?: string;
}): HelperProcessLauncher {
  return async (helper) => {
    // Second gate: probed on the volume of this workspace (cached per volume).
    const capabilities = await options.backend.probe({ workspaceRoot: options.grant.plan.action.workspaceRoot,
      ...(helper.options.signal ? { signal: helper.options.signal } : {}) });
    if (!capabilities.available) throw new Error(`The ${helper.command} helper is unavailable: no usable sandbox (${capabilities.disabledReason ?? "probe failed"}).`);
    const workspaceRoot = await realpath(options.grant.plan.action.workspaceRoot);
    const privateTmp = await realpath(await mkdtemp(join(options.tempRoot ?? tmpdir(), "chili-helper-")));
    try {
      const executionPolicy = options.grant.plan.authority.executionPolicy;
      const policy = await compileSandboxPolicy({
        approved: EMPTY_PERMISSION_TARGETS, workspaceRoot, privateTmp, readOnly: helper.purpose !== "git",
        ...(executionPolicy ? { executionPolicy } : {}),
        ...(options.hostState ? { hostState: options.hostState() } : {}),
          ...(options.chiliHome ? { chiliHome: options.chiliHome } : {}),
      });
      const prepared = await options.backend.prepareLaunch({
        argv: [helper.command, ...helper.args], cwd: helper.options.cwd, workspaceRoot,
        env: sandboxCommandEnv(helper.options.env as Record<string, string | undefined> | undefined), policy,
        ...(helper.options.signal ? { signal: helper.options.signal } : {}),
      });
      try {
        return await runProcess(prepared.executable, prepared.args, { ...helper.options, cwd: prepared.cwd, env: { ...prepared.env } });
      } finally { await prepared.cleanup(); }
    } finally {
      await rm(privateTmp, { recursive: true, force: true });
    }
  };
}

/**
 * Host shell runner (design §3.1, §8). Only an approved permit can start a
 * command; the permit fixes the profile and increments. Full Access runs on the
 * host; the restricted modes always launch through the sandbox backend and
 * never fall back to an unsandboxed process.
 */
export function createHostBashRunner(options: HostBashRunnerOptions): BashRunner {
  const hostRunner = options.hostRunner ?? createUnsandboxedBashRunner();
  const backend = (): SandboxBackend | undefined => typeof options.backend === "function" ? options.backend() : options.backend;
  return {
    // The Host compiles delegated scopes and explicit denials into each launch.
    supportsExecutionPolicy: true,
    supportsResourceDenials: true,
    async run(input): Promise<BashRunResult> {
      const permit = input.permit;
      if (!permit) throw new Error("Bash requires a Host execution permit; this call was not admitted by the Host execution gate.");
      const registered = options.permits.inspect(permit);
      const launch = options.launches?.beginLaunch({ rootSessionId: registered.plan.identity.rootSessionId, profile: registered.profile,
        rootTurnId: registered.plan.identity.rootTurnId, permitId: registered.permitId });
      try {
        return await runPermitted(launch ? { ...input, signal: AbortSignal.any([input.signal, launch.signal]) } : input,
          () => launch?.useSessionLoopback?.(), (close, group) => launch?.onForceClose?.(close, group));
      } catch (error) {
        // The Host reclaimed this tree (a tightened mode or session loopback turned off): a stop, with its reason.
        if (launch?.signal.aborted && !input.signal.aborted) {
          const reclaimed = new Error(launch.signal.reason instanceof Error ? launch.signal.reason.message : "Stopped by the Host.");
          reclaimed.name = "ProcessReclaimedError";
          throw reclaimed;
        }
        throw error;
      } finally {
        launch?.end();
      }
    },
  };

  async function sessionLoopbackFor(grant: ExecutionGrant, request: BashRunRequest, backendId: string) {
    if (grant.profile === "full-access" || !options.settings || !request.sessionId) return undefined;
    if (!(await options.settings(request.sessionId)).allowSessionLoopback) return undefined;
    const network = grant.plan.authority.delegation.network;
    if (network !== undefined && !network.includes("*") && !network.includes("loopback")) return undefined;
    if (backendId !== "macos-seatbelt" && backendId !== "linux-bwrap") return undefined;
    // Chili's reserved ranges always (a listener may start after this command), plus every other registered listener.
    const excludePorts = [...new Set([...(options.hostOwnedPorts?.() ?? []), ...chiliReservedPorts()])].sort((left, right) => left - right);
    // Decisions §8: connections only, on every platform; a listener is requested per command.
    return { connect: true, listen: false, excludePorts };
  }

  async function runPermitted(request: BashRunRequest, markSessionLoopback: () => void = () => undefined,
    onForceClose: (close: () => void, group?: number) => void = () => undefined): Promise<BashRunResult> {
      const permit = request.permit;
      if (!permit) throw new Error("Bash requires a Host execution permit; this call was not admitted by the Host execution gate.");
      const binding: ExecutionPermitBinding = {
        shell: { command: request.command, cwd: request.cwd, background: request.background === true, ...(request.env ? { env: request.env } : {}) },
      };
      const grant = options.permits.inspect(permit, binding);
      const latest = await options.resolveResourceDenials?.(request);
      const denials: ToolResourceDenials = {
        readPaths: [...new Set([...(request.resourceDenials?.readPaths ?? []), ...(latest?.readPaths ?? [])])],
        writePaths: [...new Set([...(request.resourceDenials?.writePaths ?? []), ...(latest?.writePaths ?? [])])],
      };
      const hasDenials = denials.readPaths.length + denials.writePaths.length > 0;
      let consumed = false;
      const authorize = async (): Promise<void> => {
        await request.assertCurrentAuthorization?.();
        if (options.settings && request.sessionId) {
          const current = await options.settings(request.sessionId);
          const bound = grant.plan.version.permission;
          if (current.profile !== grant.profile || current.revision !== grant.settingsRevision
            || (grant.globalRevision !== undefined && current.globalRevision !== grant.globalRevision)
            || (bound && (bound.profile !== current.profile || bound.revision !== current.revision))) {
            throw new Error("Shell permission settings changed after approval; prepare the command again before executing.");
          }
        }
        if (grant.approved.write.length) await assertApprovedWriteTargetsCurrent(grant);
        if (!consumed) {
          // Atomic, exactly once, at the last boundary that can still prevent the effect.
          options.permits.consume(permit, binding);
          consumed = true;
        }
      };

      if (grant.profile === "full-access") {
        const executionPolicy = request.executionPolicy ?? grant.plan.authority.executionPolicy;
        if (isRestrictedDelegation(grant.plan.authority.delegation) || isNarrowWriteDelegation(executionPolicy) || hasDenials) {
          throw new Error("Full Access turns off Chili's sandbox, so general Bash cannot honor this Agent's delegated read, write or network limits or explicit file denies.");
        }
        const leaseId = request.leaseId ?? `lease_${grant.permitId.replace(/^permit_/, "")}`;
        request.onLease?.(leaseSummary(grant, leaseId, "host"));
        if (options.launcher) {
          await authorize();
          return await options.launcher.run({ ...request, assertCurrentAuthorization: authorize });
        }
        return await hostRunner.run({ ...request, assertCurrentAuthorization: authorize });
      }

      const sandbox = backend();
      const capabilities = sandbox ? await sandbox.probe({ signal: request.signal, workspaceRoot: request.workspaceRoot }) : undefined;
      if (!sandbox || !capabilities?.available) {
        throw new Error(`Bash is unavailable: no usable shell sandbox on this machine${capabilities?.disabledReason ? ` (${capabilities.disabledReason})` : ""}. Switch this session to Full Access to run shell commands directly.`);
      }
      const workspaceRoot = await realpath(resolve(request.workspaceRoot));
      // Session loopback (design §5, N4): root setting, restricted mode, the actor's own network cap and the backend's scope.
      const sessionLoopback = await sessionLoopbackFor(grant, request, capabilities.backend);
      if (sessionLoopback) markSessionLoopback();
      const privateTmp = await realpath(await mkdtemp(join(options.tempRoot ?? tmpdir(), "chili-sandbox-")));
      const leaseId = request.leaseId ?? `lease_${grant.permitId.replace(/^permit_/, "")}`;
      const tmpStat = await lstat(privateTmp);
      // The record names the exact directory this Host created, so a restart deletes only that object.
      const releaseRecord = options.leases?.open({ leaseId, rootSessionId: grant.plan.identity.rootSessionId,
        actorSessionId: grant.plan.identity.actorSessionId, privateTmp, privateTmpIdentity: { dev: tmpStat.dev, ino: tmpStat.ino } });
      // A proxy lease for public-internet / LAN increments; it lives exactly as long as this process tree.
      let lease: Awaited<ReturnType<EgressLeaseProvider["openGrant"]>> | undefined;
      // Reclaim order (design §5.2): 1 freeze new connections, 2 end the tree, 3 close forwarding, 4 release.
      const freeze = (): void => { lease?.freeze?.(); };
      let forwardingClosed = false;
      const closeForwarding = async (): Promise<void> => {
        if (!lease || forwardingClosed) return;
        forwardingClosed = true;
        await lease.close().catch(() => undefined);
      };
      request.signal.addEventListener("abort", freeze, { once: true });
      try {
        lease = await openEgressLease(options.egress, grant, leaseId);
        if (request.signal.aborted) freeze();
        // A reclaim that times out cuts this lease's forwarding at once; the port is released when the tree ends.
        const opened = lease;
        if (opened) onForceClose(() => { if (opened.sever) opened.sever(); else opened.freeze?.(); });
        const executionPolicy = request.executionPolicy ?? grant.plan.authority.executionPolicy;
        const policy = await compileSandboxPolicy({
          approved: grant.approved, workspaceRoot, privateTmp, readOnly: request.readOnly === true,
          ...(executionPolicy ? { executionPolicy } : {}),
          ...(hasDenials ? { resourceDenials: denials } : {}),
          ...(lease ? { egressProxy: { port: lease.port, leaseId, mode: leaseMode(grant),
            lanTargets: grant.approved.network.flatMap((target) => target.kind === "lan" ? [`${target.address}:${target.port}`] : []) } } : {}),
          ...(options.hostState ? { hostState: options.hostState() } : {}),
          ...(options.chiliHome ? { chiliHome: options.chiliHome } : {}),
          ...(sessionLoopback ? { sessionLoopback } : {}),
        });
        const commandEnv = lease ? applyEgressProxyEnv(sandboxCommandEnv(request.env), lease) : stripInheritedProxyEnv(sandboxCommandEnv(request.env));
        let prepared: Awaited<ReturnType<SandboxBackend["prepareLaunch"]>>;
        try {
          prepared = await sandbox.prepareLaunch({
            argv: ["/bin/bash", ...bashArguments(request.command)],
            cwd: request.cwd, workspaceRoot, env: commandEnv, policy, signal: request.signal,
          });
        } catch (error) {
          if (error instanceof SandboxLaunchRefusedError) {
            // Nothing ran. The backend cannot enforce this exact plan; never fall back to the host.
            throw new Error(error.kind === "backend_unavailable"
              ? `Bash is unavailable in the sandbox: ${error.message} Switch this session to Full Access to run it directly.`
              : `The sandbox cannot grant this request (${error.kind}): ${error.message}`);
          }
          throw error;
        }
        let result: BashRunResult;
        // A Git config increment may move hooks or include files: compare the dangerous keys around the tree.
        const configWrites = await gitConfigWriteTargets(workspaceRoot, grant.approved.write).catch(() => []);
        const configBefore = configWrites.length ? await dangerousGitConfig(workspaceRoot).catch(() => undefined) : undefined;
        request.onLease?.(leaseSummary(grant, leaseId, prepared.backend, sessionLoopback !== undefined));
        let stopWatch: (() => void) | undefined;
        let quarantined: QuarantinedGitObject[] = [];
        try {
          if (options.launcher) {
            await authorize();
            result = await options.launcher.run({ ...request, sandboxPolicy: policy, assertCurrentAuthorization: authorize });
          } else {
            // Path-authorized objects swapped outside the sandbox end the whole tree (design §2.1).
            const replacement = new AbortController();
            let replaced: SandboxGrantViolation | undefined;
            stopWatch = prepared.watchGrantedObjects?.((violation) => { replaced = violation; replacement.abort(); });
            result = await runProcess(prepared.executable, prepared.args, {
              beforeSpawn: authorize,
              cwd: prepared.cwd,
              env: { ...prepared.env },
              signal: stopWatch ? (request.signal ? AbortSignal.any([request.signal, replacement.signal]) : replacement.signal) : request.signal,
              timeoutMs: request.timeoutMs,
              maxOutputBytes: request.maxOutputBytes,
              ...(request.onOutput ? { onOutput: request.onOutput } : {}),
              ...(request.onRawOutput ? { onRawOutput: request.onRawOutput } : {}),
              // A reclaim that has not confirmed the end kills the whole tree again on every retry.
              onTreeHandle: (tree) => onForceClose(() => tree.kill(), tree.group),
            }).catch((error: unknown) => {
              throw replaced ? new Error(`Stopped the sandboxed command: an approved object was replaced (${replaced.reason}).`) : error;
            });
            if (replaced) throw new Error(`Stopped the sandboxed command: an approved object was replaced (${replaced.reason}).`);
          }
        } finally {
          stopWatch?.();
          // The tree has ended (the backend reaps it before the run settles): close forwarding, then the ACL.
          await closeForwarding();
          await prepared.cleanup();
          // D5: pointer files the backend could not block are checked once the whole tree is gone.
          if (prepared.watchAbsentAfterExit?.length) {
            quarantined = await quarantineCreatedGitObjects(prepared.watchAbsentAfterExit, {
              directory: options.quarantineDirectory ?? join(tmpdir(), "chili-quarantine"), workspaceRoot,
            }).catch(() => []);
          }
        }
        const notices: string[] = quarantined.map(quarantineNotice);
        if (configBefore) {
          const changed = gitConfigChanges(configBefore, await dangerousGitConfig(workspaceRoot).catch(() => new Map<string, string>()));
          if (changed.length) {
            notices.push(`This command changed Git configuration that can move hooks, include other files or run programs: ${changed.join(", ")}. `
              + "Check that these changes were intended; later commands are protected by the new Git layout.");
          }
        }
        const denial = result.denial ?? diagnoseSandboxDenial({
          exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, granted: grant.approved, command: request.command, cwd: request.cwd,
        });
        return {
          ...result,
          sandbox: prepared.backend,
          readOnly: request.readOnly === true,
          // A LAN-only lease is never described as public internet, whatever label a backend used.
          ...(prepared.grants.length || lease?.grants.length ? { grants: mergeGrants(
            leaseMode(grant) === "lan" ? prepared.grants.filter((item) => item.kind !== "internet") : prepared.grants, lease?.grants ?? []) } : {}),
          ...(denial ? { denial } : {}),
          ...(notices.length ? { notices } : {}),
        };
      } finally {
        request.signal.removeEventListener("abort", freeze);
        await closeForwarding();
        await rm(privateTmp, { recursive: true, force: true });
        // Released last, once nothing of the launch remains.
        releaseRecord?.();
      }
  }
}

/** The process-list view of a launch's authority (design §5.2). */
function leaseSummary(grant: ExecutionGrant, leaseId: string, backend: string, sessionLoopback = false): ProcessLeaseSummary {
  const grants = [...(sessionLoopback ? ["会话回环"] : []), ...shortGrantLabels(grant.approved)].slice(0, 32);
  const scope = grant.source === "user" && grant.humanScope ? (grant.humanScope === "once" ? "once" : "session") : undefined;
  const authority = grant.profile === "full-access" ? "完全访问（无沙箱）"
    : scope === "once" ? "本次" : scope === "session" ? "本会话"
    : grant.source === "model" ? "模型批准" : grant.source === "classifier" ? "分类器放行"
    : grant.source === "extension" ? "扩展放行" : grants.length ? "已批准" : "沙箱内";
  const source = grant.source === "user" || grant.source === "model" || grant.source === "classifier" || grant.source === "extension"
    ? grant.source : "policy";
  return { leaseId, rootSessionId: grant.plan.identity.rootSessionId, actorSessionId: grant.plan.identity.actorSessionId,
    profile: grant.profile, source, ...(scope ? { scope } : {}), backend: backend.slice(0, 64), grants,
    label: [authority, ...grants].join(" · ").slice(0, 2_048), ...(sessionLoopback ? { sessionLoopback: true as const } : {}) };
}

function leaseMode(grant: ExecutionGrant): "internet" | "lan" {
  return grant.approved.network.some((target) => target.kind === "internet") ? "internet" : "lan";
}

/** Opens the managed egress lease an approved plan needs, or none. */
async function openEgressLease(egress: EgressLeaseProvider | undefined, grant: ExecutionGrant, leaseId: string) {
  const internet = grant.approved.network.some((target) => target.kind === "internet");
  const lan = grant.approved.network.flatMap((target) => target.kind === "lan" ? [{ address: target.address, port: target.port }] : []);
  if (!internet && !lan.length) return undefined;
  if (!egress) throw new Error("Public internet and LAN access need Chili's managed egress proxy, which is not running.");
  // Approved loopback targets stay direct for proxy-aware clients.
  const noProxy = grant.approved.network.flatMap((target) => target.kind === "loopback" ? [`localhost:${target.port}`, `127.0.0.1:${target.port}`] : []);
  return internet
    ? egress.openGrant({ leaseId, mode: "internet", ...(lan.length ? { lanTargets: lan } : {}), ...(noProxy.length ? { noProxy } : {}) })
    : egress.openGrant({ leaseId, mode: "lan", targets: lan, ...(noProxy.length ? { noProxy } : {}) });
}

function mergeGrants(left: readonly SandboxGrantSummary[], right: readonly SandboxGrantSummary[]): SandboxGrantSummary[] {
  const seen = new Set<string>();
  return [...left, ...right].filter((grant) => !seen.has(grant.label) && seen.add(grant.label));
}
