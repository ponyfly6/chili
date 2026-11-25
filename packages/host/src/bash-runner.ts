import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { RuntimePermissionProfileId, SessionId } from "@chili/protocol";
import {
  bashArguments,
  createUnsandboxedBashRunner,
  diagnoseSandboxDenial,
  isNarrowWriteDelegation,
  runProcess,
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
  type ToolResourceDenials,
} from "@chili/tools";
import { assertApprovedWriteTargetsCurrent, compileSandboxPolicy } from "./sandbox-policy.js";

export interface ShellPermissionSettings {
  profile: RuntimePermissionProfileId;
  revision: number;
  globalRevision?: number;
}

export interface HostBashRunnerOptions {
  /** The Host permit authority shared with the execution gate. */
  permits: ExecutionPermitIssuer;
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
  /** Running-launch registry; a tightening mode change ends launches beyond the new boundary. */
  launches?: { beginLaunch(input: { rootSessionId: SessionId; profile: RuntimePermissionProfileId }): { signal: AbortSignal; end(): void } };
  resolveResourceDenials?: (request: BashRunRequest) => Promise<ToolResourceDenials | undefined> | ToolResourceDenials | undefined;
}

/**
 * The complete environment of a sandboxed command: the same small inherited
 * set as host launches (`process.ts` normalizeEnv), then the call's overrides.
 * Host credentials such as provider API keys are never inherited.
 */
export function sandboxCommandEnv(overrides: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["PATH", "HOME", "SHELL", "LANG", "LC_ALL", "TERM"] as const) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...overrides };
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
  backend: SandboxBackend; grant: ExecutionGrant; tempRoot?: string;
}): HelperProcessLauncher {
  return async (helper) => {
    const capabilities = await options.backend.probe(helper.options.signal ? { signal: helper.options.signal } : {});
    if (!capabilities.available) throw new Error(`The ${helper.command} helper is unavailable: no usable sandbox (${capabilities.disabledReason ?? "probe failed"}).`);
    const workspaceRoot = await realpath(options.grant.plan.action.workspaceRoot);
    const privateTmp = await realpath(await mkdtemp(join(options.tempRoot ?? tmpdir(), "chili-helper-")));
    try {
      const executionPolicy = options.grant.plan.authority.executionPolicy;
      const policy = await compileSandboxPolicy({
        approved: EMPTY_PERMISSION_TARGETS, workspaceRoot, privateTmp, readOnly: helper.purpose !== "git",
        ...(executionPolicy ? { executionPolicy } : {}),
      });
      const prepared = await options.backend.prepareLaunch({
        argv: [helper.command, ...helper.args], cwd: helper.options.cwd, workspaceRoot,
        env: sandboxCommandEnv(helper.options.env as Record<string, string> | undefined), policy,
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
      const launch = options.launches?.beginLaunch({ rootSessionId: registered.plan.identity.rootSessionId, profile: registered.profile });
      try {
        return await runPermitted(launch ? { ...input, signal: AbortSignal.any([input.signal, launch.signal]) } : input);
      } finally {
        launch?.end();
      }
    },
  };

  async function runPermitted(request: BashRunRequest): Promise<BashRunResult> {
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
          if (current.profile !== grant.profile || current.revision !== grant.settingsRevision
            || (grant.globalRevision !== undefined && current.globalRevision !== grant.globalRevision)) {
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
        if (isNarrowWriteDelegation(grant.plan.authority.delegation) || isNarrowWriteDelegation(executionPolicy) || hasDenials) {
          throw new Error("Full Access turns off Chili's sandbox, so general Bash cannot honor this Agent's delegated file scope or explicit file denies.");
        }
        if (options.launcher) {
          await authorize();
          return await options.launcher.run({ ...request, assertCurrentAuthorization: authorize });
        }
        return await hostRunner.run({ ...request, assertCurrentAuthorization: authorize });
      }

      const sandbox = backend();
      const capabilities = sandbox ? await sandbox.probe({ signal: request.signal }) : undefined;
      if (!sandbox || !capabilities?.available) {
        throw new Error(`Bash is unavailable: no usable shell sandbox on this machine${capabilities?.disabledReason ? ` (${capabilities.disabledReason})` : ""}. Switch this session to Full Access to run shell commands directly.`);
      }
      const workspaceRoot = await realpath(resolve(request.workspaceRoot));
      const privateTmp = await realpath(await mkdtemp(join(options.tempRoot ?? tmpdir(), "chili-sandbox-")));
      try {
        const executionPolicy = request.executionPolicy ?? grant.plan.authority.executionPolicy;
        const policy = await compileSandboxPolicy({
          approved: grant.approved, workspaceRoot, privateTmp, readOnly: request.readOnly === true,
          ...(executionPolicy ? { executionPolicy } : {}),
          ...(hasDenials ? { resourceDenials: denials } : {}),
        });
        let prepared: Awaited<ReturnType<SandboxBackend["prepareLaunch"]>>;
        try {
          prepared = await sandbox.prepareLaunch({
            argv: ["/bin/bash", ...bashArguments(request.command)],
            cwd: request.cwd, workspaceRoot, env: sandboxCommandEnv(request.env), policy, signal: request.signal,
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
        let stopWatch: (() => void) | undefined;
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
            }).catch((error: unknown) => {
              throw replaced ? new Error(`Stopped the sandboxed command: an approved object was replaced (${replaced.reason}).`) : error;
            });
            if (replaced) throw new Error(`Stopped the sandboxed command: an approved object was replaced (${replaced.reason}).`);
          }
        } finally {
          stopWatch?.();
          await prepared.cleanup();
        }
        const denial = result.denial ?? diagnoseSandboxDenial({
          exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, granted: grant.approved, command: request.command,
        });
        return {
          ...result,
          sandbox: prepared.backend,
          readOnly: request.readOnly === true,
          ...(prepared.grants.length ? { grants: prepared.grants } : {}),
          ...(denial ? { denial } : {}),
        };
      } finally {
        await rm(privateTmp, { recursive: true, force: true });
      }
  }
}
