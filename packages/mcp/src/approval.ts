import type { McpConfigSource, McpServerConfig } from "./config.js";
import type { McpToolAnnotations } from "./client.js";

export function resolveMcpApprovalRoute(input: {
  server: McpServerConfig;
  tool: string;
  /** From tools/list on the prepared connection. */
  annotations?: McpToolAnnotations;
  configSource: McpConfigSource;
  /** Both digests are supplied by the host/adapter, independently of model input. */
  identity: { prepared: string; current: string };
}): { route: "direct" | "review" | "always_review"; reason: string } {
  const { server, tool, annotations, configSource, identity } = input;
  const policy = server.tools && Object.hasOwn(server.tools, tool) ? server.tools[tool] : undefined;
  const staleGrant = policy?.approval_mode === "approve" && policy.approval_identity !== undefined &&
    policy.approval_identity !== identity.current;
  const mode = (staleGrant ? undefined : policy?.approval_mode) ?? server.default_tools_approval_mode ?? "auto";
  if (configSource !== server.source || identity.prepared !== identity.current) {
    return { route: "always_review", reason: "MCP server identity changed. Prepare the call again." };
  }
  if (server.userToolGrants?.[tool] === identity.current) return { route: "direct", reason: "User approved this tool and server identity." };
  if (mode === "prompt") return { route: "always_review", reason: "MCP prompt policy requires complete approval." };
  if (mode === "approve" && configSource === "user") {
    return { route: "direct", reason: "User configured MCP approval." };
  }
  if (mode === "auto" && configSource === "user" && annotations?.readOnlyHint === true) {
    return { route: "direct", reason: "User-configured server declared the tool read-only." };
  }
  return { route: "review", reason: "MCP tool requires call approval." };
}

export interface McpApprovalTarget {
  rootSessionId: string;
  identity: string;
  tool: string;
}

export class McpSessionApprovals {
  private readonly roots = new Map<string, Set<string>>();

  has(target: McpApprovalTarget): boolean {
    return this.roots.get(target.rootSessionId)?.has(JSON.stringify([target.identity, target.tool])) === true;
  }

  remember(target: McpApprovalTarget): void {
    const tools = this.roots.get(target.rootSessionId) ?? new Set<string>();
    tools.add(JSON.stringify([target.identity, target.tool]));
    this.roots.set(target.rootSessionId, tools);
  }

  clear(rootSessionId: string): void {
    this.roots.delete(rootSessionId);
  }
}

export const mcpApprovalCard = {
  options: ["allow_once", "allow_session", "allow_always", "deny", "deny_with_feedback"],
  promptScopeNotice: "选择「本会话允许」会在当前根会话更改此工具的逐次审批策略。「总是允许」会把此工具的策略写入用户配置。",
} as const;
