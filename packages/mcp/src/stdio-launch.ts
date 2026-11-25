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

export interface McpSandboxServices {
  backend: SandboxBackend;
  /** Compile the baseline and only these deltas, intersecting actor delegation.
   * The host planner owns canonicalization, protected objects and egress leases. */
  compilePolicy(session: McpSessionAuthority, targets: PermissionTargets, cwd: string, signal: AbortSignal): Promise<SandboxPolicy>;
}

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
  const capabilities = await sandbox?.backend.probe({ signal });
  signal.throwIfAborted();
  if (!sandbox || !capabilities?.available) {
    throw new Error(`MCP stdio sandbox unavailable: ${capabilities?.disabledReason ?? "no verified backend"}. Switch to full-access to run on the host.`);
  }
  const policy = await sandbox.compilePolicy(session, server.permissions ?? EMPTY_PERMISSION_TARGETS, workspace, signal);
  signal.throwIfAborted();
  return sandbox.backend.prepareLaunch({ argv: [server.command, ...server.args], cwd, env, policy, signal });
}

export function detectMissingMcpNetworkPermission(server: McpServerConfig, session: McpSessionAuthority): boolean {
  return server.type === "stdio" && server.source === "user" && !server.permissions?.network.length &&
    (session.profile !== "full-access" || session.restrictedDelegation === true);
}

export function mcpNetworkPermissionHint(server: McpServerConfig, error: string, session: McpSessionAuthority) {
  if (!detectMissingMcpNetworkPermission(server, session) || !/ENETUNREACH|EAI_AGAIN|ENOTFOUND|network (?:is unreachable|access denied)|connect[^\n]{0,80}(?:EPERM|operation not permitted)/i.test(error)) return;
  return { severity: "warning", code: "mcp_network_permission_missing", path: `servers.${server.name}.permissions.network`,
    source: server.source, message: "Local MCP starts offline. If this service needs network access, declare its network targets in permissions.network." } as const;
}
