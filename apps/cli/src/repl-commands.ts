import {
  bindBuiltinCommands,
  collectCommandNodes,
  createCommandRegistry,
  importRuntimeCommandCatalog,
  resolveCommand,
  type CommandRegistry,
  type ResolveCommandResult,
} from "@chili/commands";
import {
  DELEGATION_POLICIES,
  REASONING_LEVELS,
  SERVICE_TIERS,
  type DelegationPolicy,
  type ModelSelection,
  type ReasoningLevel,
  type RuntimeCommandCatalog,
  type ServiceTier,
  type SessionId,
} from "@chili/protocol";

export interface CliReplCommandContext {
  sessionId: SessionId;
  cwd: string;
  listSessions(): Promise<void>;
  setModel(sessionId: SessionId, selection: ModelSelection): Promise<void>;
  setReasoning(sessionId: SessionId, reasoningLevel: ReasoningLevel): Promise<void>;
  setServiceTier(sessionId: SessionId, serviceTier: ServiceTier): Promise<void>;
  compactSession(sessionId: SessionId, focus: string): Promise<void>;
  revertSession(sessionId: SessionId, snapshotId: string): Promise<void>;
  showDelegation(sessionId: SessionId, policy?: DelegationPolicy): Promise<void>;
  showAgents(sessionId: SessionId): Promise<void>;
  stopAgent(sessionId: SessionId, agentId: string): Promise<void>;
  resumeAgent(sessionId: SessionId, agentId: string): Promise<void>;
  showMemory(cwd: string, scope: string): Promise<void>;
  addMemory(cwd: string, input: string): Promise<void>;
  runPromptCommand(sessionId: SessionId, commandId: string, args: string): Promise<void>;
  /** Approve once an action the automatic reviewer denied; the latest one without a call id (design §6.2). */
  approveOnce(sessionId: SessionId, callId: string): Promise<void>;
  /** Session loopback of this root conversation (design §5, N4); `on` is confirmed first. */
  sessionLoopback(sessionId: SessionId, action: "on" | "off" | "status"): Promise<void>;
}

export interface CliReplDispatchResult {
  status: "handled" | "exit" | "not_command" | "error";
  output?: string;
}

type CliReplCommandAction =
  | { type: "help" }
  | { type: "exit" }
  | { type: "set_model"; selection: ModelSelection }
  | { type: "set_reasoning"; reasoningLevel: ReasoningLevel }
  | { type: "set_service_tier"; serviceTier: ServiceTier }
  | { type: "session_list" }
  | { type: "session_compact"; focus: string }
  | { type: "session_revert"; snapshotId: string }
  | { type: "session_delegation"; policy?: DelegationPolicy }
  | { type: "agents" }
  | { type: "agent_stop"; agentId: string }
  | { type: "agent_resume"; agentId: string }
  | { type: "memory_show"; scope: string }
  | { type: "memory_add"; input: string }
  | { type: "prompt"; commandId: string; args: string }
  | { type: "approve_once"; callId: string }
  | { type: "session_loopback"; action: "on" | "off" | "status" };

export type CliReplCommandRegistry = CommandRegistry<CliReplCommandContext, CliReplCommandAction>;

export function createCliReplCommandRegistry(runtimeCatalog?: RuntimeCommandCatalog): CliReplCommandRegistry {
  const builtins = bindBuiltinCommands<CliReplCommandContext, CliReplCommandAction>({
    help: { run: () => ({ type: "help" }) },
    "approve-once": { run: (_context, input) => ({ type: "approve_once", callId: input.raw.trim() }) },
    loopback: { run: (_context, input) => ({ type: "session_loopback", action: parseValue(input.raw.trim().toLowerCase() || "status", ["on", "off", "status"] as const, "loopback") }) },
    "model.select": { run: (_context, input) => ({ type: "set_model", selection: parseModelSelection(input.raw) }) },
    "model.service": { run: (_context, input) => ({
      type: "set_service_tier",
      serviceTier: parseValue(input.raw, SERVICE_TIERS, "service tier"),
    }) },
    "thinking.effort": { run: (_context, input) => ({
      type: "set_reasoning",
      reasoningLevel: parseValue(input.raw, REASONING_LEVELS, "reasoning level"),
    }) },
    session: { run: () => ({ type: "session_list" }) },
    "session.list": { run: () => ({ type: "session_list" }) },
    "session.compact": { run: (_context, input) => ({ type: "session_compact", focus: input.raw }) },
    "session.revert": { run: (_context, input) => ({ type: "session_revert", snapshotId: input.raw }) },
    "session.delegation": { run: (_context, input) => ({
      type: "session_delegation",
      ...delegationPolicyInput(input.raw),
    }) },
    agents: { run: () => ({ type: "agents" }) },
    "agents.list": { run: () => ({ type: "agents" }) },
    "agents.stop": { run: (_context, input) => ({ type: "agent_stop", agentId: input.raw }) },
    "agents.resume": { run: (_context, input) => ({ type: "agent_resume", agentId: input.raw }) },
    memory: { run: () => ({ type: "memory_show", scope: "" }) },
    "memory.show": { run: (_context, input) => ({ type: "memory_show", scope: input.raw }) },
    "memory.add": { run: (_context, input) => ({ type: "memory_add", input: input.raw }) },
    app: {},
    "app.exit": { run: () => ({ type: "exit" }) },
  });
  const prompts = runtimeCatalog
    ? importRuntimeCommandCatalog<CliReplCommandContext, CliReplCommandAction>(runtimeCatalog, (command, _context, input) => ({
        type: "prompt",
        commandId: command.id,
        args: input.raw,
      }))
    : [];
  return createCommandRegistry([...builtins, ...prompts]);
}

export async function dispatchCliReplCommand(
  registry: CliReplCommandRegistry,
  context: CliReplCommandContext,
  input: string,
): Promise<CliReplDispatchResult> {
  const resolved = resolveCommand(registry, context, input);
  if (resolved.status === "not_command") return { status: "not_command" };
  if (resolved.status !== "matched") return { status: "error", output: resolutionMessage(resolved) };
  if (!resolved.command.run) return { status: "error", output: `${resolved.path} cannot be executed.` };
  try {
    const action = await resolved.command.run(context, resolved.args);
    return await executeAction(registry, context, action);
  } catch (error) {
    return { status: "error", output: error instanceof Error ? error.message : String(error) };
  }
}

function resolutionMessage(
  result: Exclude<ResolveCommandResult<CliReplCommandContext, CliReplCommandAction>, { status: "matched" | "not_command" }>,
): string {
  if (result.status === "disabled") return `${result.path} is unavailable: ${result.reason}`;
  if (result.status === "incomplete") {
    const children = result.children.length > 0 ? ` Available: ${result.children.join(", ")}.` : "";
    return `Incomplete command. Usage: ${result.usage}.${children}`;
  }
  const suggestions = result.suggestions.length > 0 ? ` Did you mean ${result.suggestions.join(" or ")}?` : "";
  return `Unknown command token: ${result.token || result.input}.${suggestions}`;
}

async function executeAction(
  registry: CliReplCommandRegistry,
  context: CliReplCommandContext,
  action: CliReplCommandAction,
): Promise<CliReplDispatchResult> {
  switch (action.type) {
    case "help":
      return { status: "handled", output: commandHelp(registry) };
    case "exit":
      return { status: "exit" };
    case "set_model":
      await context.setModel(context.sessionId, action.selection);
      break;
    case "set_reasoning":
      await context.setReasoning(context.sessionId, action.reasoningLevel);
      break;
    case "set_service_tier":
      await context.setServiceTier(context.sessionId, action.serviceTier);
      break;
    case "session_list":
      await context.listSessions();
      break;
    case "session_compact":
      await context.compactSession(context.sessionId, action.focus);
      break;
    case "session_revert":
      await context.revertSession(context.sessionId, action.snapshotId);
      break;
    case "session_delegation":
      await context.showDelegation(context.sessionId, action.policy);
      break;
    case "agents":
      await context.showAgents(context.sessionId);
      break;
    case "agent_stop":
      await context.stopAgent(context.sessionId, action.agentId);
      break;
    case "agent_resume":
      await context.resumeAgent(context.sessionId, action.agentId);
      break;
    case "memory_show":
      await context.showMemory(context.cwd, action.scope);
      break;
    case "memory_add":
      await context.addMemory(context.cwd, action.input);
      break;
    case "prompt":
      await context.runPromptCommand(context.sessionId, action.commandId, action.args);
      break;
    case "approve_once":
      await context.approveOnce(context.sessionId, action.callId);
      break;
    case "session_loopback":
      await context.sessionLoopback(context.sessionId, action.action);
      break;
  }
  return { status: "handled" };
}

function commandHelp(registry: CliReplCommandRegistry): string {
  return collectCommandNodes(registry.roots())
    .filter((command) => !command.hidden)
    .map((command) => `${`${command.path}${command.argumentHint ? ` ${command.argumentHint}` : ""}`.padEnd(42)} ${command.description}`)
    .join("\n");
}

function parseModelSelection(input: string): ModelSelection {
  const value = input.trim();
  const separator = value.indexOf("/");
  const provider = separator > 0 ? value.slice(0, separator).trim() : "";
  const model = separator > 0 ? value.slice(separator + 1).trim() : "";
  if (!provider || !model) throw new Error("model selection must be <provider/model>");
  return { provider, model };
}

function parseValue<const TValue extends string>(
  input: string,
  values: readonly TValue[],
  label: string,
): TValue {
  const value = input.trim();
  if (!values.includes(value as TValue)) {
    throw new Error(`${label} must be one of: ${values.join(", ")}`);
  }
  return value as TValue;
}

function delegationPolicyInput(input: string): { policy?: DelegationPolicy } {
  const value = input.trim();
  if (!value || value === "status") return {};
  return { policy: parseValue(value, DELEGATION_POLICIES, "delegation policy") };
}
