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
  type BashRunner,
  type BashRunRequest,
  type BashRunResult,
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
  resolveResourceDenials?: (request: BashRunRequest) => Promise<ToolResourceDenials | undefined> | ToolResourceDenials | undefined;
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
    async run(request): Promise<BashRunResult> {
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
            cwd: request.cwd, workspaceRoot, env: request.env ?? {}, policy, signal: request.signal,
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
        try {
          if (options.launcher) {
            await authorize();
            result = await options.launcher.run({ ...request, sandboxPolicy: policy, assertCurrentAuthorization: authorize });
          } else {
            result = await runProcess(prepared.executable, prepared.args, {
              beforeSpawn: authorize,
              cwd: prepared.cwd,
              env: { ...prepared.env },
              signal: request.signal,
              timeoutMs: request.timeoutMs,
              maxOutputBytes: request.maxOutputBytes,
              ...(request.onOutput ? { onOutput: request.onOutput } : {}),
              ...(request.onRawOutput ? { onRawOutput: request.onRawOutput } : {}),
            });
          }
        } finally {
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
    },
  };
}
