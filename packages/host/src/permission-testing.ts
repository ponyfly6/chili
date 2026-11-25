import type { RuntimePermissionProfileId, SessionId, ToolCallId, TurnId } from "@chili/protocol";
import {
  createExecutionPlan,
  EMPTY_PERMISSION_TARGETS,
  shellEnvDigest,
  type ExecutionDelegation,
  type ExecutionPermit,
  type ExecutionPermitIssuer,
  type PermissionTargets,
  type SandboxBackend,
  type SandboxCapabilities,
  type ToolReviewSource,
} from "@chili/tools";

export interface TestPermitOptions {
  command: string;
  cwd: string;
  workspaceRoot?: string;
  profile?: RuntimePermissionProfileId;
  approved?: PermissionTargets;
  background?: boolean;
  env?: Record<string, string>;
  delegation?: ExecutionDelegation;
  source?: ToolReviewSource;
  humanScope?: "once" | "session" | "memory";
  sessionId?: SessionId;
  settingsRevision?: number;
}

/** Issues a genuine permit for a shell launch, as the module gate would after approval. */
export function issueTestPermit(issuer: ExecutionPermitIssuer, options: TestPermitOptions): ExecutionPermit {
  const sessionId = options.sessionId ?? "session_test" as SessionId;
  const approved = options.approved ?? EMPTY_PERMISSION_TARGETS;
  const plan = createExecutionPlan({
    identity: {
      rootSessionId: sessionId, rootTurnId: "turn_test" as TurnId, actorSessionId: sessionId, delegationChain: [sessionId],
      turnId: "turn_test" as TurnId, callId: `call_${crypto.randomUUID()}` as ToolCallId, attemptId: `attempt_${crypto.randomUUID()}`,
    },
    action: {
      toolName: "bash", builtin: true, invocation: "direct", input: { command: options.command },
      cwd: options.cwd, workspaceRoot: options.workspaceRoot ?? options.cwd,
      shell: { command: options.command, background: options.background === true, envDigest: shellEnvDigest(options.env), envKeys: Object.keys(options.env ?? {}).sort() },
    },
    authority: {
      sandbox: approved.network.length + approved.write.length ? "require_escalated" : "use_default",
      requested: approved,
      delegation: options.delegation ?? {},
    },
  });
  return issuer.issue({
    plan, profile: options.profile ?? "request-approval", source: options.source ?? "policy", approved,
    ...(options.humanScope ? { humanScope: options.humanScope } : {}),
    settingsRevision: options.settingsRevision ?? 0,
  });
}

export const AVAILABLE_TEST_CAPABILITIES: SandboxCapabilities = Object.freeze({
  backend: "macos-seatbelt", version: "test", available: true,
  features: {
    readAll: "supported", writeRoots: "supported", protectedObjects: "supported", hardlinkPrescan: "supported",
    runtimeHardlinkBlock: "supported", offlineByDefault: "supported", loopbackConnect: "supported", loopbackListen: "supported",
    unixSocketPath: "supported", lan: "unsupported", internetViaProxy: "unsupported", processTree: "supported",
  },
}) as SandboxCapabilities;

/**
 * A capability-reporting backend for platform-independent Host tests. Its
 * launch plan is never spawned: pair it with an injected `bashRunner` launcher.
 */
export function fakeSandboxBackend(capabilities: SandboxCapabilities = AVAILABLE_TEST_CAPABILITIES): SandboxBackend & { launches: number } {
  const backend = {
    id: capabilities.backend,
    launches: 0,
    async probe() { return capabilities; },
    async prepareLaunch(request: Parameters<SandboxBackend["prepareLaunch"]>[0]) {
      backend.launches++;
      return {
        backend: capabilities.backend, executable: "/nonexistent/fake-sandbox", args: [...request.argv], env: { ...request.env },
        cwd: request.cwd, grants: [], async cleanup() {},
      };
    },
  };
  return backend;
}
