import { posix, win32 } from "node:path";
import type { RuntimePermissionProfileId } from "@chili/protocol";
import type { PermissionTargets, PlanRefusalKind, SandboxCapabilities, SandboxGrantSummary, SandboxNetworkTarget } from "../sandbox/contract.js";
import { EMPTY_PERMISSION_TARGETS } from "../sandbox/contract.js";
import type { ToolReviewRequest } from "../types.js";
import { AGENT_METADATA_DIRECTORIES } from "../git-topology/topology.js";
import { protectedStateRefusal } from "../chili-home-protection.js";
import { chiliOwnedPortRefusal } from "./reserved-ports.js";
import { detectHardDeny, type HardDenyContext } from "./hard-deny.js";
import type { ExecutionDelegation, ExecutionPlan } from "./plan.js";
import { networkTargetKey, permissionGrantSummaries } from "./targets.js";

/**
 * How the first two permission modes treat one prepared call (design §2.1,
 * §2.2 step 1). "sandboxed" actions run directly with zero approvals;
 * "escalation" actions go to the human (request-approval) or the full review
 * model (auto-review); "refused" actions never reach a card or a model.
 */
export type ExecutionAssessment =
  | { kind: "sandboxed"; reason: string }
  | { kind: "escalation"; reason: string; requested: PermissionTargets; grants: readonly SandboxGrantSummary[]; mcp?: McpApprovalTarget }
  | { kind: "refused"; refusal: PlanRefusalKind; reason: string };

/** An MCP call routed by its adapter's `approval_mode` metadata (design §7.1). */
export interface McpApprovalTarget {
  server: string;
  tool: string;
  identity: string;
  route: "review" | "always_review";
}

export interface ExecutionAssessmentContext {
  profile: RuntimePermissionProfileId;
  /** Capabilities of the restricted shell backend; undefined means none is available. */
  capabilities?: SandboxCapabilities;
  hardDeny: HardDenyContext;
  /**
   * Loopback ports the Host itself listens on (managed egress proxies, runtime
   * HTTP/control). A loopback grant to one would borrow the Host's authority.
   */
  hostOwnedPorts?: ReadonlySet<number>;
  /** A managed egress grant can be opened for `internet` targets (design §5.1). */
  egressAvailable?: boolean;
  /** `CHILI_HOME`: its state is never opened by a write increment (chili-home-protection.ts). */
  chiliHome?: string;
  /**
   * Host-verified breadth of the workspace by object identity (realpath + dev/ino,
   * covering firmlinks and bind mounts). Without it a path comparison is used.
   */
  workspaceBreadth?: WorkspaceBreadth;
}

export type WorkspaceBreadth = "home" | "home-ancestor" | "system-root" | "ordinary";


/** Built-ins whose effects stay inside the sandbox boundary; listed explicitly (brief §2). */
export const SANDBOXED_BUILTIN_TOOLS = {
  /** Whole-disk reads are inside the boundary; the tool still enforces its own path rules. */
  fileReads: ["read", "read_image", "glob", "grep"],
  /** Host-internal, read-only and without OS effects. */
  internalReads: ["tool_search", "agent_list", "agent_wait", "delegation_status", "request_user_input", "mcp_status"],
  /** Orchestration only: every nested call passes the gate separately. */
  orchestrators: ["code_mode"],
  /**
   * Agent orchestration and Chili's own delegation setting. Children inherit the
   * same sandbox and the intersected delegation, and their calls are gated on
   * their own, so none of these crosses the network, local-service or
   * outside-write boundary that triggers approval (decisions §1).
   */
  agentOrchestration: ["agent_spawn", "agent_send", "agent_resume", "agent_stop", "delegation_set"],
  /** Read-only presentation: loading skill instructions or showing a readable file to the user. */
  presentation: ["activate_skill", "present_file"],
  /** Manages this session's own managed processes. */
  processControl: ["process"],
  /** Workspace writes outside protected metadata. */
  fileWrites: ["write", "edit", "apply_patch", "git_apply_patch"],
} as const;

export function assessExecution(request: ToolReviewRequest, context: ExecutionAssessmentContext): ExecutionAssessment {
  const plan = request.plan;
  const shell = request.toolName === "bash" && request.builtin?.resourcePolicy === "process";
  if (context.profile === "full-access") {
    if (shell && isRestrictedDelegation(plan?.authority.delegation)) {
      return { kind: "refused", refusal: "not_authorizable", reason: "Full Access turns off Chili's sandbox, so an Agent with delegated read, write or network limits cannot run general Bash. Use file tools, or ask the parent to widen the delegation." };
    }
    return { kind: "sandboxed", reason: "Full Access runs tools with the user's operating-system permissions." };
  }
  if (shell) return assessShell(request, plan, context);
  if (request.resources?.permission === "mcp") return assessMcp(request);
  if (!request.builtin) return escalation("Tool is not a host-registered built-in; it needs approval.");
  const name = request.toolName;
  const policy = request.builtin.resourcePolicy;
  if ((SANDBOXED_BUILTIN_TOOLS.fileReads as readonly string[]).includes(name)) {
    const permission = name === "read_image" ? "read" : name;
    return policy === "filesystem" && request.builtin.staticallyReadOnly && request.risk === "read"
      && request.resources?.permission === permission && request.resources.patterns.length > 0
      ? { kind: "sandboxed", reason: "Read-only file access is inside the sandbox boundary." }
      : escalation("Tool metadata does not match the read-only built-in.");
  }
  if ((SANDBOXED_BUILTIN_TOOLS.internalReads as readonly string[]).includes(name)) {
    const expected = name === "mcp_status" ? undefined : "internal";
    return policy === expected && request.builtin.staticallyReadOnly && request.risk === "read"
      ? { kind: "sandboxed", reason: "Host-internal read-only tool." }
      : escalation("Tool metadata does not match the internal read-only built-in.");
  }
  if ((SANDBOXED_BUILTIN_TOOLS.orchestrators as readonly string[]).includes(name)) {
    return policy === "internal"
      ? { kind: "sandboxed", reason: "Orchestration only; each nested call is gated separately." }
      : escalation("Tool metadata does not match the orchestration built-in.");
  }
  if ((SANDBOXED_BUILTIN_TOOLS.agentOrchestration as readonly string[]).includes(name)) {
    return policy === "internal"
      ? { kind: "sandboxed", reason: "Agent orchestration; child calls are sandboxed and gated separately." }
      : escalation("Tool metadata does not match the agent orchestration built-in.");
  }
  if ((SANDBOXED_BUILTIN_TOOLS.presentation as readonly string[]).includes(name)) {
    return request.builtin.staticallyReadOnly && request.risk === "read"
      ? { kind: "sandboxed", reason: "Read-only presentation inside the whole-disk read boundary." }
      : escalation("Tool metadata does not match the read-only presentation built-in.");
  }
  if ((SANDBOXED_BUILTIN_TOOLS.processControl as readonly string[]).includes(name)) {
    return policy === "process"
      ? { kind: "sandboxed", reason: "Controls this session's own managed processes." }
      : escalation("Tool metadata does not match the process built-in.");
  }
  if ((SANDBOXED_BUILTIN_TOOLS.fileWrites as readonly string[]).includes(name)) {
    if (policy !== "filesystem") return escalation("Tool metadata does not match the file-writing built-in.");
    const patterns = request.resources?.patterns ?? [];
    if (!patterns.length) return escalation("File write has no resolved target.");
    const crossing = patterns.filter((path) => !isWorkspaceRelative(path) || protectedSegment(path) !== undefined);
    if (!crossing.length) return { kind: "sandboxed", reason: "Workspace write outside protected metadata." };
    // The Host computes the exact Δ.write; the approval grants these files only (design §3.2).
    const workspace = plan?.action.workspaceRoot ?? request.cwd;
    const write = crossing.flatMap((path) => {
      const absolute = posix.isAbsolute(path) ? path : posix.join(workspace, path);
      return absolute.split("/").includes("..") ? [] : [{ path: absolute, kind: "file" as const }];
    });
    if (write.length !== crossing.length) return escalation(`Write target ${crossing[0]} is outside the workspace or in protected metadata.`);
    const requested = { network: [], write };
    // Agent metadata (.chili, .agents, .codex) never opens through an approval, session memory,
    // a classifier score or a correction (design §4.1), for direct tools exactly as for Bash.
    const metadata = write.map((target) => metadataSegment(target.path, workspace)).find(Boolean);
    if (metadata) return { kind: "refused", refusal: "not_authorizable", reason: `Writes cannot open protected agent metadata (${metadata}).` };
    // Nor Chili's state (the coordinator checks the canonical paths again).
    const state = write.map((target) => protectedStateRefusal(target.path, { workspace, ...(context.chiliHome ? { chiliHome: context.chiliHome } : {}) })).find(Boolean);
    if (state) return { kind: "refused", refusal: "not_authorizable", reason: `Writes cannot open ${state}.` };
    // Direct writes beyond a delegated cap are as unauthorizable as Bash increments (design §2.1).
    const delegated = plan ? delegatedTargetsRefusal(requested, plan.authority.delegation, workspace) : undefined;
    if (delegated) return { kind: "refused", refusal: "not_authorizable", reason: delegated };
    return { kind: "escalation", reason: `Write targets outside the workspace or in protected metadata: ${write.map((target) => target.path).join(", ")}`,
      requested, grants: permissionGrantSummaries(requested) };
  }
  return escalation("This tool needs approval in the restricted modes.");
}

function assessMcp(request: ToolReviewRequest): ExecutionAssessment {
  const metadata = request.resources?.metadata ?? {};
  const approval = isRecord(metadata.approval) ? metadata.approval : undefined;
  const route = approval?.route;
  const reason = typeof approval?.reason === "string" ? approval.reason : "MCP tool call needs approval.";
  if (metadata.annotationSource !== "tools/list" || typeof metadata.server !== "string" || typeof metadata.tool !== "string"
    || typeof metadata.resourceIdentity !== "string" || (route !== "direct" && route !== "review" && route !== "always_review")) {
    return escalation("MCP call has no verified approval route; it needs approval.");
  }
  if (route === "direct") return { kind: "sandboxed", reason: `MCP approval mode: ${reason}` };
  return { kind: "escalation", reason, requested: EMPTY_PERMISSION_TARGETS, grants: [],
    mcp: { server: metadata.server, tool: metadata.tool, identity: metadata.resourceIdentity, route } };
}

function assessShell(request: ToolReviewRequest, plan: ExecutionPlan | undefined, context: ExecutionAssessmentContext): ExecutionAssessment {
  const shell = plan?.action.shell;
  const command = shell?.command ?? (isRecord(request.input) && typeof request.input.command === "string" ? request.input.command : undefined);
  if (command === undefined) return { kind: "refused", refusal: "not_authorizable", reason: "Bash call has no resolved command." };
  const hard = detectHardDeny(command, { ...context.hardDeny, cwd: plan?.action.cwd ?? request.cwd });
  if (hard) return { kind: "refused", refusal: "hard_deny", reason: `${hard.reason} This is never allowed in the sandboxed modes.` };
  const broad = context.workspaceBreadth !== undefined
    ? { home: "your home directory", "home-ancestor": "a directory that contains your home directory", "system-root": "a system directory", ordinary: undefined }[context.workspaceBreadth]
    : broadWorkspace(plan?.action.workspaceRoot ?? request.cwd, context.hardDeny);
  if (broad) {
    // The sandbox may delete anything unprotected inside the workspace; a home or system root is too wide.
    return { kind: "refused", refusal: "not_authorizable", reason: `Restricted Bash does not run when the workspace is ${broad}: everything personal under it would be writable. Open a project directory instead, or explicitly switch this session to Full Access.` };
  }
  const capabilities = context.capabilities;
  if (!capabilities?.available) {
    return { kind: "refused", refusal: "backend_unavailable", reason: `Bash is disabled: no usable shell sandbox on this machine${capabilities?.disabledReason ? ` (${capabilities.disabledReason})` : ""}. The user can switch this session to Full Access to run shell commands directly.` };
  }
  if (isNarrowReadDelegation(plan?.authority.delegation)) {
    // The OS sandbox reads the whole disk; it cannot confine a shell to a delegated read scope.
    return { kind: "refused", refusal: "not_authorizable", reason: "This Agent was delegated a limited read scope, which a shell cannot be confined to. Use the file tools, or ask the parent to widen the delegation." };
  }
  const sandbox = plan?.authority.sandbox ?? "use_default";
  if (sandbox !== "require_escalated") return { kind: "sandboxed", reason: "Bash runs inside the OS sandbox." };
  const requested = plan?.authority.requested ?? EMPTY_PERMISSION_TARGETS;
  const delegated = plan ? delegatedTargetsRefusal(requested, plan.authority.delegation, plan.action.workspaceRoot) : undefined;
  if (delegated) return { kind: "refused", refusal: "not_authorizable", reason: delegated };
  // Chili's reserved ranges (default runtime port, control and egress pools) whether or not they listen now,
  // and every other listener Chili registered (design §5, N4).
  for (const target of requested.network) {
    const owned = target.kind === "loopback" ? chiliOwnedPortRefusal(target.port, context.hostOwnedPorts) : undefined;
    if (owned) return { kind: "refused", refusal: "not_authorizable", reason: owned };
  }
  const unsupported = unsupportedTarget(requested, capabilities, context.egressAvailable === true);
  if (unsupported) return { kind: "refused", refusal: "unsupported_target", reason: unsupported };
  for (const target of requested.write) {
    const segment = metadataSegment(target.path, plan?.action.workspaceRoot ?? request.cwd);
    if (segment) {
      return { kind: "refused", refusal: "not_authorizable", reason: `Write increments cannot open protected agent metadata (${segment}).` };
    }
    // Chili's state: a grant can cover it, never open it (design §4.1, §6.2).
    const state = protectedStateRefusal(target.path, { workspace: plan?.action.workspaceRoot ?? request.cwd, ...(context.chiliHome ? { chiliHome: context.chiliHome } : {}) });
    if (state) return { kind: "refused", refusal: "not_authorizable", reason: `Write increments cannot open ${state}.` };
  }
  return {
    kind: "escalation",
    reason: plan?.authority.justification ?? "Bash requested permissions beyond the sandbox.",
    requested,
    grants: permissionGrantSummaries(requested, capabilities ? { backend: capabilities.backend } : {}),
  };
}

export const SYSTEM_ROOTS: ReadonlySet<string> = new Set([
  "/", "/Users", "/home", "/root", "/System", "/System/Volumes", "/System/Volumes/Data", "/Library", "/Applications", "/Volumes",
  "/private", "/private/var", "/private/etc", "/private/tmp", "/var", "/etc", "/tmp", "/usr", "/usr/local", "/bin", "/sbin",
  "/opt", "/boot", "/dev", "/proc", "/sys", "/srv", "/mnt", "/media", "/lib", "/lib64", "/snap", "/nix", "/cores",
]);

/** "the home directory" or "a system root" when the workspace is one of them. */
function broadWorkspace(workspace: string, hardDeny: { homeDirectory: string; homeAliases?: readonly string[]; username?: string }): string | undefined {
  const normalized = posix.normalize(workspace).replace(/(.)\/+$/, "$1");
  const homes = new Set([hardDeny.homeDirectory, ...(hardDeny.homeAliases ?? []), ...(hardDeny.username ? [`/Users/${hardDeny.username}`, `/home/${hardDeny.username}`] : [])]
    .map((home) => posix.normalize(home).replace(/(.)\/+$/, "$1")));
  if (homes.has(normalized)) return "your home directory";
  if (SYSTEM_ROOTS.has(normalized)) return `the system directory ${normalized}`;
  return undefined;
}

/** A sub-agent limited to particular files or directories (design §2.1 last bullet). */
export function isNarrowWriteDelegation(delegation: ExecutionDelegation | undefined): boolean {
  return delegation?.writeScope !== undefined && !delegation.writeScope.includes("*");
}

/**
 * Any delegated filesystem or network cap narrower than unlimited. An unsandboxed
 * shell can honor none of them, so Full Access refuses general Bash for such Agents.
 */
export function isRestrictedDelegation(delegation: ExecutionDelegation | undefined): boolean {
  const narrow = (cap: readonly string[] | undefined) => cap !== undefined && !cap.includes("*");
  return narrow(delegation?.writeScope) || narrow(delegation?.read) || narrow(delegation?.network) || narrow(delegation?.extraWrite);
}

/** A delegated read cap narrower than the whole disk (an explicit `[]` grants no reads). */
export function isNarrowReadDelegation(delegation: ExecutionDelegation | undefined): boolean {
  return delegation?.read !== undefined && !delegation.read.includes("*");
}

/**
 * Why requested increments exceed the delegation caps `D` (design §2.1), or
 * undefined. Shared by Bash plans and local MCP stdio launches.
 */
export function delegatedTargetsRefusal(requested: PermissionTargets, delegation: ExecutionDelegation | undefined, workspace: string | undefined): string | undefined {
  if (!delegation) return undefined;
  if (delegation.network && !delegation.network.includes("*")) {
    for (const target of requested.network) {
      if (!delegation.network.includes(target.kind) && !delegation.network.includes(networkTargetKey(target))) {
        return `Network target ${networkTargetKey(target)} exceeds this Agent's delegated permissions; it cannot be approved.`;
      }
    }
  }
  for (const target of requested.write) {
    const local = workspace ? posix.relative(workspace, target.path) : undefined;
    const inside = local !== undefined && (local === "" || (!local.startsWith("..") && !posix.isAbsolute(local)));
    if (inside) {
      // Persisted scopes are absolute; tool-level scopes may be workspace-relative.
      const scopes = (delegation.writeScope ?? []).map((scope) => scope === "." ? workspace! : posix.isAbsolute(scope) ? posix.normalize(scope) : posix.join(workspace!, scope));
      if (delegation.writeScope && !delegation.writeScope.includes("*")
        && !scopes.some((scope) => target.path === scope || target.path.startsWith(`${scope.replace(/\/$/, "")}/`))) {
        return `Write target ${target.path} exceeds this Agent's delegated write scope; it cannot be approved.`;
      }
      continue;
    }
    if (delegation.extraWrite) {
      if (!delegation.extraWrite.includes("*") && !delegation.extraWrite.some((root) => target.path === root || target.path.startsWith(`${root}/`))) {
        return `Write target ${target.path} exceeds this Agent's delegated extra write roots; it cannot be approved.`;
      }
    } else if (isNarrowWriteDelegation(delegation)) {
      return `Write target ${target.path} is outside this Agent's delegated write scope; it cannot be approved.`;
    }
  }
  return undefined;
}

function unsupportedTarget(requested: PermissionTargets, capabilities: SandboxCapabilities, egressAvailable: boolean): string | undefined {
  const feature = (target: SandboxNetworkTarget): keyof SandboxCapabilities["features"] => {
    switch (target.kind) {
      // UDP is its own optional feature; a backend that does not report it cannot grant UDP (sandbox/gate.ts).
      case "loopback": return target.protocol === "udp" ? "loopbackUdp" : target.operation === "listen" ? "loopbackListen" : "loopbackConnect";
      case "unix_socket": return "unixSocketPath";
      case "lan": return "lan";
      case "internet": return "internetViaProxy";
    }
  };
  for (const target of requested.network) {
    // LAN targets go through the managed egress proxy when the backend can reach it (TCP connect, proxy-aware clients).
    const viaProxy = target.kind === "lan" && egressAvailable && capabilities.features.internetViaProxy === "supported";
    const status = viaProxy ? "partial" : capabilities.features[feature(target)] ?? "unsupported";
    // `partial` means TCP connect only (Seatbelt cannot confine UDP to localhost; LAN goes through the proxy).
    const ok = status === "supported"
      || (status === "partial" && (target.kind === "loopback" || target.kind === "lan") && target.operation === "connect" && target.protocol === "tcp");
    if (target.kind === "internet" && (!ok || !egressAvailable)) {
      return "Public internet access needs Chili's managed egress proxy, which is not available on this machine. The user can switch this session to Full Access if the command must reach the internet.";
    }
    if (!ok) {
      const note = capabilities.featureNotes?.[feature(target)];
      return `The ${capabilities.backend} sandbox cannot grant ${networkTargetKey(target)} (${status}${note ? `: ${note}` : ""}).`;
    }
  }
  if (requested.write.length && capabilities.features.writeRoots !== "supported") {
    return `The ${capabilities.backend} sandbox cannot grant extra write roots (${capabilities.features.writeRoots}).`;
  }
  return undefined;
}

function escalation(reason: string): ExecutionAssessment {
  return { kind: "escalation", reason, requested: EMPTY_PERMISSION_TARGETS, grants: [] };
}

function isWorkspaceRelative(path: string): boolean {
  return path.length > 0 && !posix.isAbsolute(path) && !win32.isAbsolute(path) && !path.split(/[\\/]/).includes("..");
}

/**
 * Git control data anywhere (submodule pointers live deeper), but agent metadata only
 * at the workspace root: nested `.chili`, `.agents` and `.codex` directories are
 * ordinary workspace content, as in the sandbox (Git topology).
 */
function protectedSegment(path: string): string | undefined {
  const segments = path.split(/[\\/]/).filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes(".git")) return ".git";
  const first = segments[0];
  return first !== undefined && (AGENT_METADATA_DIRECTORIES as readonly string[]).includes(first) ? first : undefined;
}

function metadataSegment(path: string, workspace: string): string | undefined {
  const local = posix.relative(workspace, path);
  if (local.startsWith("..") || posix.isAbsolute(local)) return undefined;
  const first = local.split("/")[0];
  return first && (AGENT_METADATA_DIRECTORIES as readonly string[]).includes(first) ? first : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
