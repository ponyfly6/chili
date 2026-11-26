import { resolve } from "node:path";
import { EMPTY_PERMISSION_TARGETS, type PermissionTargets, type SandboxBackend, type SandboxPolicy } from "@chili/tools";
import type { RuntimePermissionProfileId } from "@chili/protocol";
import type { McpServerConfig } from "./config.js";

export interface McpSessionAuthority {
  rootSessionId: string;
  actorSessionId?: string;
  profile: RuntimePermissionProfileId;
  /** Changes when effective delegation, settings, or authority changes. */
  revision: string;
  /** Full-access root, with a narrower delegated actor. */
  restrictedDelegation?: boolean;
}

/**
 * A compiled server launch that holds resources for the server's lifetime,
 * e.g. a managed egress lease for declared `internet`/`lan` targets: `env`
 * replaces inherited proxy settings, `release` runs after the process tree ends.
 */
export interface McpSandboxPlan {
  policy: SandboxPolicy;
  env?: Readonly<Record<string, string>>;
  release?: () => Promise<void>;
  /**
   * Cuts the plan's forwarding at once but keeps its resources (the lease port)
   * reserved: used when the server's tree has not confirmed its end, so nothing
   * it may still reach is handed to another lease. `release` follows once it has.
   */
  sever?: () => void;
}

export interface McpSandboxServices {
  backend: SandboxBackend;
  /** Compile the baseline and only these deltas, intersecting actor delegation.
   * The host planner owns canonicalization, protected objects and egress leases. */
  compilePolicy(session: McpSessionAuthority, targets: PermissionTargets, cwd: string, signal: AbortSignal): Promise<SandboxPolicy | McpSandboxPlan>;
}

const PROXY_ENV_KEYS = new Set(["http_proxy", "https_proxy", "all_proxy", "no_proxy", "ftp_proxy", "git_ssh_command"]);

export async function prepareMcpStdioLaunch(
  server: Extract<McpServerConfig, { type: "stdio" }>,
  session: McpSessionAuthority,
  workspace: string,
  signal: AbortSignal,
  sandbox?: McpSandboxServices,
) {
  signal.throwIfAborted();
  if (process.platform === "win32") throw new Error("Managed MCP stdio is unavailable on Windows");
  const cwd = resolve(workspace, server.cwd ?? ".");
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["PATH", "HOME", "SHELL", "LANG", "LC_ALL", "TERM"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key]!;
  }
  Object.assign(env, server.env);
  if (session.profile === "full-access" && !session.restrictedDelegation) {
    return { executable: server.command, args: server.args, env, cwd, cleanup: async () => {} };
  }
  const capabilities = await sandbox?.backend.probe({ signal, workspaceRoot: workspace });
  signal.throwIfAborted();
  if (!sandbox || !capabilities?.available) {
    throw new Error(`MCP stdio sandbox unavailable: ${capabilities?.disabledReason ?? "no verified backend"}. Switch to full-access to run on the host.`);
  }
  const compiled = await sandbox.compilePolicy(session, server.permissions ?? EMPTY_PERMISSION_TARGETS, workspace, signal);
  const plan: McpSandboxPlan = "policy" in compiled ? compiled : { policy: compiled };
  try {
    signal.throwIfAborted();
    // Only the lease's proxy settings reach the server; configured or inherited ones never provide an exit.
    for (const key of Object.keys(env)) if (PROXY_ENV_KEYS.has(key.toLowerCase())) delete env[key];
    Object.assign(env, plan.env);
    const prepared = await sandbox.backend.prepareLaunch({ argv: [server.command, ...server.args], cwd, env, policy: plan.policy, signal });
    const sever = plan.sever ? { sever: plan.sever } : {};
    if (!plan.release) return { ...prepared, ...sever };
    const release = plan.release;
    return { ...prepared, ...sever, cleanup: async () => { try { await prepared.cleanup(); } finally { await release(); } } };
  } catch (error) {
    await plan.release?.().catch(() => undefined);
    throw error;
  }
}

export function detectMissingMcpNetworkPermission(server: McpServerConfig, session: McpSessionAuthority): boolean {
  return server.type === "stdio" && server.source === "user" && !server.permissions?.network.length &&
    (session.profile !== "full-access" || session.restrictedDelegation === true);
}

export function mcpNetworkPermissionHint(server: McpServerConfig, error: string, session: McpSessionAuthority) {
  if (!detectMissingMcpNetworkPermission(server, session) || !/ENETUNREACH|EAI_AGAIN|ENOTFOUND|network (?:is unreachable|access denied)|connect[^\n]{0,80}(?:EPERM|operation not permitted)/i.test(error)) return;
  return { severity: "warning", code: "mcp_network_permission_missing", path: `servers.${server.name}.permissions.network`,
    source: server.source, message: "Local MCP starts offline. If this service needs network access, declare it in permissions.network: loopback or unix_socket targets, lan targets, or internet. LAN and internet go through Chili's proxy, so the server must honor HTTP(S)_PROXY/ALL_PROXY." } as const;
}
