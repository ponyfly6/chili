import { type ProcessLeaseSummary, type SessionId, normalizePersistedError } from "@chili/protocol";
import type { ChiliToolDefinition, ChiliToolExecutionContext, ToolAccessPolicy, ToolResourceDenials, ToolShellDescription, ValidationResult } from "../types.js";
import type { BashDenial, PermissionTargets, SandboxGrantSummary, SandboxPolicy } from "../sandbox/contract.js";
import { EMPTY_PERMISSION_TARGETS } from "../sandbox/contract.js";
import type { ExecutionPermit } from "../execution-plan/permit.js";
import { normalizePermissionTargets, parseBashPermissionRequest } from "../execution-plan/targets.js";
import { withObjectIdentities } from "../execution-plan/identity.js";
import { canonicalAbsoluteResourcePath } from "../resource-policy.js";
import { ToolResourceError } from "../errors.js";
import { requireGitBash } from "../windows-shell.js";
import { realpath } from "node:fs/promises";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { formatOmission, utf8Head } from "../output-preview.js";
import { describePersistedOutput } from "../tool-output-storage.js";
import { bashArguments } from "../bash-invocation.js";
import { runProcess, type RunProcessOptions, type RunProcessResult } from "../process.js";
import { ProcessOutputAccumulator, type ProcessOutputSnapshot } from "../process-output-accumulator.js";
import type { ManagedProcessManager } from "../managed-process.js";
import { managedProcessToolResult } from "./process.js";
import { isReadOnlyShellCommand } from "../shell-safety.js";
import { assertExistingPathInsideWorkspace, resolveWorkspacePath, type WorkspacePath } from "../workspace-path.js";

export interface BashInput {
  command: string;
  background?: boolean;
  description?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  cwd?: string;
  env?: Record<string, string>;
  /** Omitted means `use_default`: run inside the sandbox with no increments. */
  sandbox_permissions?: BashSandboxPermissions;
  /** Explains intent only; never grants anything. */
  justification?: string;
  /** Requested increments; only meaningful with `require_escalated`. */
  permission_targets?: PermissionTargets;
}

export type BashSandboxPermissions = "use_default" | "require_escalated";

export interface BashRunRequest {
  sessionId?: SessionId;
  /** Trusted tool classification: enforcing backends must forbid workspace writes. */
  readOnly?: boolean;
  executionPolicy?: ToolAccessPolicy;
  resourceDenials?: ToolResourceDenials;
  assertCurrentAuthorization?: () => Promise<void>;
  command: string;
  workspaceRoot: string;
  cwd: string;
  env?: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  sandboxPermissions: BashSandboxPermissions;
  /** Requested increments; the runner grants only what the Host permit approved. */
  permissionTargets?: PermissionTargets;
  background?: boolean;
  /** Host-issued one-time permit. A runner may consume it, never widen or reuse it. */
  permit?: ExecutionPermit;
  /** Compiled authority handed to an injected launcher after Host checks (test seam). */
  sandboxPolicy?: SandboxPolicy;
  /** Lease identity for a managed launch (background processes show it in the process list). */
  leaseId?: string;
  /** Called once the launch is prepared, before spawn, with the authority the process tree holds (design §5.2). */
  onLease?: (lease: ProcessLeaseSummary) => void;
  signal: AbortSignal;
  onOutput: RunProcessOptions["onOutput"];
  onRawOutput?: RunProcessOptions["onRawOutput"];
}

export interface BashRunResult extends RunProcessResult {
  sandbox?: "macos-seatbelt" | "linux-bwrap" | "windows-helper" | "none";
  /** True only when this invocation's backend enforced no workspace writes. */
  readOnly?: boolean;
  /** Suspected or confirmed sandbox interception (design §6.1); never an authorization. */
  denial?: BashDenial;
  /** What the backend actually opened for this launch. */
  grants?: readonly SandboxGrantSummary[];
  /** Host warnings for the user and the model about what this launch changed (e.g. Git config keys). */
  notices?: readonly string[];
}

export interface BashRunner {
  /** Promises to enforce the supplied filesystem, network, and escalation limits. */
  supportsExecutionPolicy?: boolean;
  supportsResourceDenials?: boolean;
  run(request: BashRunRequest): Promise<BashRunResult>;
}

export interface BashToolOptions {
  runner?: BashRunner;
  processes?: ManagedProcessManager;
}

const DEFAULT_BASH_RUNNER: BashRunner = {
  async run(request) {
    if (request.executionPolicy || request.resourceDenials?.readPaths.length || request.resourceDenials?.writePaths.length) {
      throw new Error("Scoped execution requires an enforcing shell sandbox; the unsandboxed runner is unavailable.");
    }
    const processOptions: RunProcessOptions = {
      ...(request.assertCurrentAuthorization ? { beforeSpawn: request.assertCurrentAuthorization } : {}),
      cwd: request.cwd,
      signal: request.signal,
      timeoutMs: request.timeoutMs,
      maxOutputBytes: request.maxOutputBytes,
    };
    if (request.env) processOptions.env = request.env;
    if (request.onOutput) processOptions.onOutput = request.onOutput;
    if (request.onRawOutput) processOptions.onRawOutput = request.onRawOutput;
    // Windows: only the trusted Git Bash, never a workspace bash.exe or WSL launcher.
    const executable = process.platform === "win32" ? (await requireGitBash({ workspaceRoots: [request.workspaceRoot] })).path : "/bin/bash";
    const result = await runProcess(executable, bashArguments(request.command), processOptions);
    return { ...result, sandbox: "none" };
  },
};

export function createUnsandboxedBashRunner(): BashRunner {
  return DEFAULT_BASH_RUNNER;
}

export function createBashTool(options: BashToolOptions = {}): ChiliToolDefinition<BashInput> {
  const runner = options.runner ?? DEFAULT_BASH_RUNNER;
  return {
    name: "bash",
    codeMode: true,
    outputSchema: {
      oneOf: [
        {
          type: "object",
          required: ["background", "stdout", "stderr", "exitCode", "signal", "timedOut", "stdoutTruncated", "stderrTruncated", "stdoutBytes", "stderrBytes", "durationMs"],
          properties: {
            background: { const: false },
            stdout: { type: "string", description: "Captured standard output without display notices." },
            stderr: { type: "string", description: "Captured standard error without display notices." },
            exitCode: { type: ["integer", "null"] }, signal: { type: ["string", "null"] },
            timedOut: { type: "boolean" }, stdoutTruncated: { type: "boolean" }, stderrTruncated: { type: "boolean" },
            stdoutBytes: { type: "integer" }, stderrBytes: { type: "integer" }, durationMs: { type: "number" },
            outputPath: { type: "string", description: "Workspace-relative path to persisted output when available." },
            denial: {
              type: "object",
              description: "Present when the failure looks like a sandbox interception. A hint only: re-request explicitly, never retry blindly.",
              properties: { kind: { type: "string" }, hint: { type: "string" } },
            },
          },
        },
        {
          type: "object",
          required: ["background", "processId", "status", "outputTail", "truncated"],
          properties: {
            background: { const: true }, processId: { type: "string" },
            status: { type: "string", enum: ["running", "exited", "stopped", "failed"] },
            outputTail: { type: "string", description: "Bounded combined output preview. A running status does not imply readiness." },
            truncated: { type: "boolean" },
          },
        },
      ],
    },
    resourcePolicy: "process",
    consumesPermit: true,
    aliases: ["run_shell_command"],
    searchHint: options.processes
      ? "Run shell and Git commands or start managed background servers; inspect and stop them with process."
      : "Run shell and Git commands; read-only commands can be scheduled concurrently.",
    description: "Run a non-interactive Bash command without login or interactive profiles in the authoritative workspace. Relative cwd values resolve from that workspace root, and absolute cwd values must remain inside it."
      + " Except in Full Access, the command runs in Chili's OS sandbox: it can read files, write the workspace and a private temp dir, and has no network (including localhost and Unix sockets). Ordinary edits, tests and local git add/commit need no approval."
      + " If it needs more, set sandbox_permissions=\"require_escalated\" with a justification and permission_targets listing exactly the increments (network targets, extra write paths); the call then waits for approval. Never retry a sandbox failure automatically."
      + " Use Bash for ordinary Git operations. Use git --no-optional-locks status for inspection and disable external diff/textconv when reading diffs. Preserve repository hooks and signing settings; commit only when requested and do not add attribution automatically."
      + (options.processes
        ? " Set background=true for a dev server or long-running command. Run the program in the foreground, without nohup or a trailing &: Chili keeps it running and returns a processId for the process tool. A running handle does not imply the program is ready or successful. Background commands have no default timeout and survive replies and user interrupts. Process stop, agent stop, archive, deletion or host shutdown ends them. Completion arrives automatically as a notice. When only waiting remains, end the turn instead of polling or sleeping. Existing sandbox restrictions still apply."
        : ""),
    risk: "execute",
    isReadOnly: isReadOnlyBashInput,
    isConcurrencySafe: isReadOnlyBashInput,
    isDestructive: (input) => !isReadOnlyBashInput(input),
    maxResultOutputBytes: 64 * 1024,
    inputSchema: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string" },
        ...(options.processes ? { background: { type: "boolean", description: "Keep this command running across model turns and return a managed processId." } } : {}),
        description: { type: "string" },
        timeoutMs: { type: "number" },
        timeout: { type: "number" },
        maxOutputBytes: { type: "number" },
        cwd: {
          type: "string",
          description: "Working directory. Relative paths resolve from the authoritative workspace root; absolute paths must remain inside it.",
        },
        workingDirectory: {
          type: "string",
          description: "Alias for cwd. Relative paths resolve from the authoritative workspace root; absolute paths must remain inside it.",
        },
        working_directory: {
          type: "string",
          description: "Alias for cwd. Relative paths resolve from the authoritative workspace root; absolute paths must remain inside it.",
        },
        env: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Environment overrides. Non-empty overrides require execution scope for scoped workers and disable read-only concurrent scheduling.",
        },
        sandbox_permissions: {
          type: "string",
          enum: ["use_default", "require_escalated"],
          description: "Omit (use_default) to run inside the sandbox. require_escalated asks for the permission_targets increments and needs a justification.",
        },
        justification: {
          type: "string",
          description: "Why the increments are needed, shown to the approver. Required with require_escalated; it never grants anything by itself.",
        },
        permission_targets: {
          type: "object",
          description: "Exact increments for require_escalated. network: {kind:\"loopback\",protocol:\"tcp\",port,operation:\"connect\"|\"listen\"}, {kind:\"unix_socket\",path}, {kind:\"lan\",address,protocol,port,operation}, {kind:\"internet\",purpose,domains}. write: {path (absolute),kind:\"file\"|\"tree\"}.",
          properties: {
            network: { type: "array", items: { type: "object" } },
            write: { type: "array", items: { type: "object" } },
          },
          additionalProperties: false,
        },
      },
    },
    validate(input): ValidationResult<BashInput> {
      if (!isRecord(input)) return { ok: false, message: "expected an object" };
      const command = input.command;
      const background = input.background;
      const description = input.description;
      const timeoutMs = input.timeoutMs ?? input.timeout;
      const maxOutputBytes = input.maxOutputBytes;
      const cwd = parseCwdAliases(input);
      const env = parseEnv(input.env);

      if (typeof command !== "string" || command.trim().length === 0) {
        return { ok: false, message: "command must be a non-empty string" };
      }
      if (background !== undefined && typeof background !== "boolean") {
        return { ok: false, message: "background must be a boolean" };
      }
      if (background === true && !options.processes) {
        return { ok: false, message: "managed background commands are unavailable in this tool registry" };
      }
      if (description !== undefined && typeof description !== "string") {
        return { ok: false, message: "description must be a string" };
      }
      if (timeoutMs !== undefined && !isPositiveInteger(timeoutMs)) {
        return { ok: false, message: "timeoutMs must be a positive integer" };
      }
      if (maxOutputBytes !== undefined && !isPositiveInteger(maxOutputBytes)) {
        return { ok: false, message: "maxOutputBytes must be a positive integer" };
      }
      if (!cwd.ok) return cwd;
      if (!env.ok) return env;
      const permissions = parseBashPermissionRequest(input);
      if (!permissions.ok) return permissions;
      const value: BashInput = { command };
      if (background !== undefined) value.background = background;
      if (description !== undefined) value.description = description;
      if (timeoutMs !== undefined) value.timeoutMs = timeoutMs;
      if (maxOutputBytes !== undefined) value.maxOutputBytes = maxOutputBytes;
      if (cwd.value !== undefined) value.cwd = cwd.value;
      if (env.value !== undefined) value.env = env.value;
      if (permissions.value.sandbox === "require_escalated") {
        value.sandbox_permissions = "require_escalated";
        value.justification = permissions.value.justification!;
        value.permission_targets = permissions.value.targets;
      }
      return { ok: true, value };
    },
    async prepareInput(input) {
      // Canonical target identities: every later consumer reads this frozen value.
      if (!input.permission_targets) return input;
      const write = await Promise.all(input.permission_targets.write.map(async (target) => ({
        ...target, path: await canonicalAbsoluteResourcePath("/", target.path),
      })));
      const network = await Promise.all(input.permission_targets.network.map(async (target) => target.kind === "unix_socket"
        ? { ...target, path: await realpath(target.path).catch(() => target.path) }
        : target));
      const normalized = normalizePermissionTargets({ network, write: await withObjectIdentities(write) });
      if (!normalized.ok) throw new ToolResourceError(normalized.message);
      return { ...input, permission_targets: structuredClone(normalized.value) as PermissionTargets };
    },
    async describeShell(input, context): Promise<ToolShellDescription> {
      return {
        command: input.command,
        cwd: await bashWorkingDirectory(context.cwd, input.cwd),
        background: input.background === true,
        ...(input.env ? { env: input.env } : {}),
        sandbox: input.sandbox_permissions ?? "use_default",
        ...(input.justification !== undefined ? { justification: input.justification } : {}),
        targets: input.permission_targets ?? EMPTY_PERMISSION_TARGETS,
      };
    },
    resources(input) {
      const sandboxPermissions = input.sandbox_permissions ?? "use_default";
      return {
        permission: "bash",
        patterns: [input.command],
        metadata: {
          command: input.command,
          ...(input.background ? { background: true } : {}),
          readOnly: isReadOnlyBashInput(input),
          cwd: input.cwd,
          envKeys: input.env ? Object.keys(input.env).sort() : [],
          sandboxPermissions,
          ...(input.permission_targets ? { permissionTargets: input.permission_targets } : {}),
        },
      };
    },
    async execute(input, context) {
      if (context.executionPolicy && !runner.supportsExecutionPolicy) {
        throw new Error("This shell backend cannot enforce the current execution policy.");
      }
      const cwd = await bashWorkingDirectory(context.cwd, input.cwd);
      const sandboxPermissions = input.sandbox_permissions ?? "use_default";
      const permissionRequest = {
        ...(input.permission_targets ? { permissionTargets: input.permission_targets } : {}),
        ...(context.permit ? { permit: context.permit } : {}),
      };
      await context.metadata({
        metadata: {
          command: input.command,
          cwd,
          // Command names cannot rule out configured Git helpers or filters.
          // Report read-only effects only after the backend confirms enforcement.
          readOnly: false,
          sandboxPermissions,
        },
      });
      const authority = await prepareBashAuthority(context, runner);

      if (input.background) {
        const processes = options.processes;
        if (!processes) throw new Error("Managed background commands are unavailable");
        context.signal.throwIfAborted();
        const owner = { sessionId: context.sessionId, workspaceRoot: context.cwd };
        const processId = processes.start({
          owner,
          ...(context.callerToolPolicy ? { noticeToolPolicy: context.callerToolPolicy } : {}),
          runner,
          request: {
            ...authority,
            sessionId: context.sessionId,
            ...(context.executionPolicy ? { executionPolicy: context.executionPolicy } : {}),
            command: input.command,
            workspaceRoot: resolve(context.cwd),
            cwd,
            timeoutMs: input.timeoutMs ?? 0,
            maxOutputBytes: Math.min(input.maxOutputBytes ?? 64 * 1024, 64 * 1024),
            sandboxPermissions,
            background: true,
            ...permissionRequest,
            ...(input.env ? { env: input.env } : {}),
          },
          capture: new ProcessOutputAccumulator({
            cwd: context.cwd,
            callId: context.outputArtifactId,
            maxBytes: 16 * 1024,
            maxLines: 200,
            persistOutput: false,
          }),
        });
        const snapshot = await processes.read(owner, processId, { waitMs: 250, signal: context.signal });
        context.signal.throwIfAborted();
        try {
          await context.metadata({ metadata: { processId, background: true } });
        } catch (error) {
          // A failed audit write aborts the dispatch scope too. Roll back this
          // launch while preserving handles across ordinary turn cancellation.
          await processes.stop(owner, processId);
          throw error;
        }
        context.signal.throwIfAborted();
        await processes.observed(owner, snapshot);
        return {
          ...managedProcessToolResult(snapshot),
          structuredData: {
            background: true,
            processId,
            status: snapshot.status,
            outputTail: snapshot.output.preview,
            truncated: snapshot.output.truncated,
          },
        };
      }

      const timeoutMs = input.timeoutMs ?? 30_000;
      const maxOutputBytes = input.maxOutputBytes ?? 256_000;
      const outputAccumulator = new ProcessOutputAccumulator({
        cwd: context.cwd,
        callId: context.outputArtifactId,
        ...(context.persistedOutputLimits?.maxBytes !== undefined
          ? { maxPersistedBytes: context.persistedOutputLimits.maxBytes }
          : {}),
        ...(context.persistedOutputLimits?.maxDirectoryBytes !== undefined
          ? { maxDirectoryBytes: context.persistedOutputLimits.maxDirectoryBytes }
          : {}),
      });
      const runRequest: BashRunRequest = {
        sessionId: context.sessionId,
        ...authority,
        readOnly: isReadOnlyBashInput(input),
        ...(context.executionPolicy ? { executionPolicy: context.executionPolicy } : {}),
        command: input.command,
        workspaceRoot: resolve(context.cwd),
        cwd,
        signal: context.signal,
        timeoutMs,
        maxOutputBytes,
        sandboxPermissions,
        background: false,
        ...permissionRequest,
        onOutput: (chunk) => context.streamOutput(chunk),
        onRawOutput: (chunk) => outputAccumulator.append(chunk),
      };
      if (input.env) runRequest.env = input.env;
      let result: BashRunResult;
      try {
        await authority.assertCurrentAuthorization?.();
        result = await runner.run(runRequest);
      } catch (error) {
        await outputAccumulator.finish();
        throw error;
      }
      const outputSnapshot = await outputAccumulator.finish();
      if (outputSnapshot.persistedOutput) {
        try {
          await context.registerPersistedOutput(outputSnapshot.persistedOutput);
        } catch (error) {
          delete outputSnapshot.outputPath;
          delete outputSnapshot.persistedBytes;
          delete outputSnapshot.persistedTruncated;
          delete outputSnapshot.persistedOutput;
          outputSnapshot.persistenceError = normalizePersistedError(error).message;
        }
      }
      const sandbox = result.sandbox ?? "none";
      const executionMode = sandbox === "none" ? "unsandboxed" : "sandboxed";
      const readOnly = runRequest.readOnly === true && sandbox !== "none" && result.readOnly === true;
      const denial = result.denial && typeof result.denial.hint === "string" ? { kind: result.denial.kind, hint: result.denial.hint } : undefined;
      await context.metadata({ metadata: { sandbox, sandboxPermissions, executionMode, readOnly } });

      if (outputSnapshot.truncated) {
        const detail = outputSnapshot.persistedOutput ? describePersistedOutput(outputSnapshot.persistedOutput)
          : outputSnapshot.persistenceError ? `output could not be persisted: ${outputSnapshot.persistenceError}` : "";
        Object.assign(outputSnapshot, outputAccumulator.previewWithNotice(detail, maxOutputBytes));
      }
      const commandOutput = outputSnapshot.truncated
        ? formatTruncatedCommandOutput(outputSnapshot, result, timeoutMs)
        : formatCommandOutput(result, timeoutMs);
      const withDenial = denial ? `${commandOutput}${commandOutput ? "\n\n" : ""}[sandbox] ${denial.hint}` : commandOutput;
      const notices = (result.notices ?? []).filter((notice) => typeof notice === "string" && notice).slice(0, 4);
      const output = notices.length ? `${withDenial}${withDenial ? "\n\n" : ""}${notices.map((notice) => `[host] ${notice.slice(0, 2_000)}`).join("\n")}` : withDenial;

      return {
        title: result.timedOut ? `timed out after ${timeoutMs}ms` : `exit ${result.exitCode ?? "signal"}`,
        output,
        structuredData: {
          background: false,
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          signal: result.signal,
          timedOut: result.timedOut,
          stdoutTruncated: result.stdoutTruncated,
          stderrTruncated: result.stderrTruncated,
          stdoutBytes: result.stdoutBytes,
          stderrBytes: result.stderrBytes,
          durationMs: result.durationMs,
          ...(outputSnapshot.outputPath ? { outputPath: outputSnapshot.outputPath } : {}),
          ...(denial ? { denial } : {}),
        },
        metadata: {
          command: input.command,
          cwd,
          readOnly,
          envKeys: input.env ? Object.keys(input.env).sort() : [],
          sandboxPermissions,
          executionMode,
          sandbox,
          ...(denial ? { denial } : {}),
          ...(result.grants?.length ? { grants: result.grants.map((grant) => grant.label) } : {}),
          exitCode: result.exitCode,
          signal: result.signal,
          durationMs: result.durationMs,
          timedOut: result.timedOut,
          aborted: result.aborted,
          stdoutTruncated: result.stdoutTruncated,
          stderrTruncated: result.stderrTruncated,
          stdoutBytes: result.stdoutBytes,
          stderrBytes: result.stderrBytes,
          outputLimitBytes: result.outputLimitBytes,
          ...(result.stdoutOmittedBytes === undefined ? {} : { stdoutOmittedBytes: result.stdoutOmittedBytes }),
          ...(result.stderrOmittedBytes === undefined ? {} : { stderrOmittedBytes: result.stderrOmittedBytes }),
          ...(outputSnapshot.truncated
            ? {
                outputTruncated: true,
                outputBytes: outputSnapshot.totalBytes,
                outputLines: outputSnapshot.totalLines,
                outputPreviewBytes: outputSnapshot.previewBytes,
                outputOmittedBytes: outputSnapshot.omittedBytes,
                outputPreviewLines: outputSnapshot.previewLines,
                outputTruncatedBy: outputSnapshot.truncatedBy,
                ...(outputSnapshot.outputPath ? { outputPath: outputSnapshot.outputPath } : {}),
                ...(outputSnapshot.persistedBytes !== undefined
                  ? { outputPersistedBytes: outputSnapshot.persistedBytes }
                  : {}),
                ...(outputSnapshot.persistedTruncated !== undefined
                  ? { outputPersistedTruncated: outputSnapshot.persistedTruncated }
                  : {}),
                ...(outputSnapshot.persistenceError
                  ? { outputPersistenceError: outputSnapshot.persistenceError }
                  : {}),
              }
            : {}),
        },
      };
    },
  };
}

async function prepareBashAuthority(
  context: ChiliToolExecutionContext,
  runner: BashRunner,
): Promise<Pick<BashRunRequest, "resourceDenials" | "assertCurrentAuthorization">> {
  const current = await context.currentResourceDenials?.();
  const resourceDenials = current && current.readPaths.length + current.writePaths.length > 0
    ? { readPaths: [...current.readPaths], writePaths: [...current.writePaths] }
    : undefined;
  if (resourceDenials && !runner.supportsResourceDenials) {
    throw new Error("This shell backend cannot enforce explicit file resource denies.");
  }
  const version = resourceDenialVersion(resourceDenials);
  const assertCurrentAuthorization = context.assertCurrentAuthorization || context.currentResourceDenials
    ? async (): Promise<void> => {
        await context.assertCurrentAuthorization?.();
        if (resourceDenialVersion(await context.currentResourceDenials?.()) !== version) {
          throw new Error("File resource policy changed during shell preparation; prepare the command again before executing.");
        }
      }
    : undefined;
  return {
    ...(resourceDenials ? { resourceDenials } : {}),
    ...(assertCurrentAuthorization ? { assertCurrentAuthorization } : {}),
  };
}

function resourceDenialVersion(denials?: ToolResourceDenials): string {
  return JSON.stringify([[...new Set(denials?.readPaths ?? [])].sort(), [...new Set(denials?.writePaths ?? [])].sort()]);
}

function isReadOnlyBashInput(input: BashInput): boolean {
  // The same command can invoke different executables or startup code under
  // custom BASH_ENV, PATH, HOME, or other tool-specific environment settings.
  return !input.background && input.sandbox_permissions !== "require_escalated"
    && Object.keys(input.env ?? {}).length === 0 && isReadOnlyShellCommand(input.command);
}

/** The one cwd computation shared by the plan, the permit binding and the launch. */
async function bashWorkingDirectory(workspace: string, cwd: string | undefined): Promise<string> {
  return cwd ? (await resolveWorkspaceDirectory(workspace, cwd)).absolutePath : resolve(workspace);
}

function formatTruncatedCommandOutput(
  snapshot: ProcessOutputSnapshot,
  result: RunProcessResult,
  timeoutMs: number,
): string {
  const sections = [snapshot.preview];
  if (result.timedOut) {
    sections.push(`[process timed out after ${timeoutMs}ms and was terminated]`);
  }
  return sections.join("\n\n");
}

function formatCommandOutput(result: RunProcessResult, timeoutMs: number): string {
  const sections: string[] = [];
  function streamText(text: string, total: number, truncated: boolean, preview?: string): string {
    if (!truncated || preview !== undefined) return preview ?? text;
    // Older injected runners may provide just the captured prefix.
    const bytes = Buffer.from(text);
    const { head, marker } = formatOmission(total, result.outputLimitBytes,
      (budget) => ({ head: utf8Head(bytes, budget), tail: "" }));
    return head + marker;
  }
  const stdout = streamText(result.stdout, result.stdoutBytes, result.stdoutTruncated, result.stdoutPreview);
  const stderr = streamText(result.stderr, result.stderrBytes, result.stderrTruncated, result.stderrPreview);
  if (stdout) sections.push(stdout);
  if (stderr) sections.push(`[stderr]\n${stderr}`);
  if (result.timedOut) {
    sections.push(`[process timed out after ${timeoutMs}ms and was terminated]`);
  }
  return sections.join("\n\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parseCwdAliases(record: Record<string, unknown>): ValidationResult<string | undefined> {
  const entries = (["cwd", "workingDirectory", "working_directory"] as const)
    .map((key) => ({ key, value: record[key] }))
    .filter((entry) => entry.value !== undefined);

  for (const entry of entries) {
    if (typeof entry.value !== "string" || entry.value.trim().length === 0) {
      return { ok: false, message: `${entry.key} must be a non-empty string` };
    }
  }

  const first = entries[0]?.value as string | undefined;
  if (entries.some((entry) => entry.value !== first)) {
    return {
      ok: false,
      message: "cwd, workingDirectory, and working_directory must match when multiple aliases are provided",
    };
  }
  return { ok: true, value: first };
}

function parseEnv(value: unknown): ValidationResult<Record<string, string> | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isRecord(value) || Array.isArray(value)) return { ok: false, message: "env must be an object" };

  const env: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!isValidEnvName(key)) return { ok: false, message: `env key is invalid: ${key}` };
    if (typeof item !== "string") return { ok: false, message: `env.${key} must be a string` };
    env[key] = item;
  }
  return { ok: true, value: env };
}

function isValidEnvName(key: string): boolean {
  return key.length > 0 && !key.includes("=") && !key.includes("\0");
}

async function resolveWorkspaceDirectory(workspaceInput: string, path: string): Promise<WorkspacePath> {
  const workspace = resolve(workspaceInput);
  try {
    const target = resolveWorkspacePath(workspace, path, { allowWorkspaceRoot: true });
    await assertExistingPathInsideWorkspace(workspace, target, path);
    const info = await stat(target.absolutePath);
    if (!info.isDirectory()) {
      throw new Error("resolved path is not a directory");
    }
    return target;
  } catch (error) {
    if (error instanceof Error && error.message.includes("inside the workspace")) {
      throw new Error(`cwd must stay inside the authoritative workspace ${workspace}: ${path}`);
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`cwd must resolve to an existing directory inside the authoritative workspace ${workspace}: ${path} (${reason})`);
  }
}
