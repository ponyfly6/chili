import { parseRuntimeEnum, RUNTIME_PERMISSION_PROFILE_IDS, type RuntimePermissionProfileId } from "@chili/protocol";
import { BUILTIN_PROVIDERS } from "@chili/providers";
import type { CliModelName, CliReasoningLevel } from "./model.js";

export interface CliArgs {
  command:
    | "run"
    | "serve"
    | "sessions"
    | "revert"
    | "agents"
    | "agent-stop"
    | "agent-resume"
    | "prompt-debug"
    | "skills-list"
    | "skills-enable"
    | "skills-disable"
    | "memory-show"
    | "memory-add"
    | "store-doctor"
    | "mcp"
    | "help"
    | "version";
  prompt?: string;
  cwd: string;
  chiliHome?: string;
  host: string;
  port: number;
  resume?: string;
  snapshotId?: string;
  agentId?: string;
  memoryScope?: "user" | "project" | "all";
  mcpAction?: "list" | "status" | "reload" | "add" | "remove" | "auth" | "logout";
  mcpServer?: string;
  mcpTransport?: "stdio" | "http" | "sse";
  mcpCommand?: string;
  mcpArgs?: string[];
  mcpEnv?: Record<string, string>;
  mcpUrl?: string;
  mcpDescription?: string;
  mcpEnabled?: boolean;
  mcpMode?: "eager" | "off";
  mcpCallbackUrl?: string;
  mcpScopes?: string[];
  skillName?: string;
  skillScope?: "user" | "project";
  provider?: string;
  model?: CliModelName;
  reasoningLevel?: CliReasoningLevel;
  yes: boolean;
  permissionMode?: RuntimePermissionProfileId;
  json: boolean;
  content: boolean;
  maxTurns: number;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args = [...argv];
  const result: CliArgs = {
    command: "run",
    cwd: process.cwd(),
    host: "127.0.0.1",
    port: 4777,
    yes: false,
    json: false,
    content: false,
    maxTurns: 128,
  };
  const prompt: string[] = [];

  while (args.length > 0) {
    const arg = args.shift();
    if (!arg) continue;

    if (arg === "--version" || arg === "-v") {
      result.command = "version";
      continue;
    }

    if (arg === "sessions" || arg === "ls") {
      result.command = "sessions";
      continue;
    }
    if (arg === "agents" || arg === "tree") {
      result.command = "agents";
      continue;
    }
    if (arg === "agent-stop" || arg === "agent-resume") {
      result.command = arg;
      result.agentId = requireValue(arg, args);
      continue;
    }
    if (arg === "skills") {
      parseSkillsCommand(result, args);
      continue;
    }
    if (arg === "memory") {
      parseMemoryCommand(result, args, prompt);
      continue;
    }
    if (arg === "store") {
      const action = requireValue(arg, args);
      if (action !== "doctor") throw new Error(`Unknown store command: ${action}`);
      result.command = "store-doctor";
      continue;
    }
    if (arg === "mcp") {
      parseMcpCommand(result, args);
      continue;
    }
    if (arg === "prompt-debug") {
      result.command = "prompt-debug";
      continue;
    }
    if (arg === "serve") {
      result.command = "serve";
      continue;
    }
    if (arg === "revert") {
      result.command = "revert";
      const snapshotId = args.shift();
      if (!snapshotId || snapshotId.startsWith("-")) throw new Error("revert requires a snapshot id");
      result.snapshotId = snapshotId;
      continue;
    }
    if (arg === "help" || arg === "--help" || arg === "-h") {
      result.command = "help";
      continue;
    }
    if (parseLocationFlag(result, arg, args)) continue;
    if (arg === "--host") {
      result.host = requireValue(arg, args);
      continue;
    }
    if (arg === "--port") {
      result.port = Number.parseInt(requireValue(arg, args), 10);
      if (!Number.isInteger(result.port) || result.port <= 0) throw new Error("--port must be a positive integer");
      continue;
    }
    if (arg === "--resume" || arg === "-r") {
      result.resume = requireValue(arg, args);
      continue;
    }
    if (arg === "--provider") {
      result.provider = requireValue(arg, args);
      continue;
    }
    if (arg === "--model") {
      const parsed = parseModelValue(requireValue(arg, args));
      result.model = parsed.model;
      if (parsed.reasoningLevel) result.reasoningLevel = parsed.reasoningLevel;
      continue;
    }
    if (arg === "--thinking" || arg === "--reasoning") {
      result.reasoningLevel = parseReasoningLevel(requireValue(arg, args), arg);
      continue;
    }
    if (arg === "--permission-mode") {
      result.permissionMode = parseRuntimeEnum(requireValue(arg, args), RUNTIME_PERMISSION_PROFILE_IDS, arg);
      continue;
    }
    if (arg === "--yes" || arg === "-y") {
      result.yes = true;
      continue;
    }
    if (arg === "--json") {
      result.json = true;
      continue;
    }
    if (arg === "--mcp") {
      result.mcpMode = "eager";
      continue;
    }
    if (arg === "--no-mcp") {
      result.mcpMode = "off";
      continue;
    }
    if (arg === "--content") {
      result.content = true;
      continue;
    }
    if (arg === "--text") {
      prompt.push(requireValue(arg, args));
      continue;
    }
    if (arg === "--max-turns") {
      result.maxTurns = Number.parseInt(requireValue(arg, args), 10);
      if (!Number.isInteger(result.maxTurns) || result.maxTurns <= 0) throw new Error("--max-turns must be a positive integer");
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    prompt.push(arg, ...args.splice(0));
  }

  if (prompt.length > 0) result.prompt = prompt.join(" ");
  if (result.yes && result.permissionMode && result.permissionMode !== "full-access") throw new Error("--yes conflicts with --permission-mode");
  return result;
}

export function usage(): string {
  return [
    "Chili CLI",
    "",
    "Usage:",
    "  chili --version",
    "  chili \"fix the failing test\"",
    "  chili --resume <session-id> \"continue\"",
    "  chili sessions",
    "  chili agents --resume <session-id>",
    "  chili agent-stop <agent-id> --resume <session-id>",
    "  chili agent-resume <agent-id> --resume <session-id>",
    "  chili skills [list|enable|disable] [--user|--project] [skill-name]",
    "  chili memory show [--user|--project|--all]",
    "  chili memory add [--user|--project] \"remember this\"",
    "  chili store doctor [--json]",
    "  chili mcp list [--json]",
    "  chili mcp status [server-name] [--json]",
    "  chili mcp reload [--json]",
    "  chili mcp add <server-name> --command <cmd> [--arg <arg>] [--env KEY=VALUE]",
    "  chili mcp remove <server-name>",
    "  chili mcp auth <server-name>",
    "  chili mcp logout <server-name>",
    "  chili prompt-debug [--resume <session-id>] [--text <prompt>] [--content] [--json]",
    "  chili serve --port 4777",
    "  chili revert <snapshot-id> --resume <session-id>",
    "  chili --model fake \"hello\"",
    "  chili --model deepseek \"hello\"",
    "  chili --model kimi \"hello\"",
    "  chili --model alibaba \"hello\"",
    "  chili --model doubao \"hello\"",
    "  chili --model anthropic \"hello\"",
    "  chili --provider openai \"hello\"",
    "  chili --model glm-5.3 \"hello\"",
    "  chili --model grok \"hello\"",
    "  chili --model xai/grok-4.7:high \"hello\"",
    "  chili --model codex \"hello\"",
    "  chili --model codex-api/gpt-6.2-sol \"hello\"",
    "  chili --provider openai-codex --model gpt-6.2-sol \"hello\"",
    "  chili --model openai-codex/gpt-6.2-astra \"hello\"",
    "  chili --model gpt-6-luna --thinking high \"hello\"",
    "",
    "Options:",
    "  --version, -v       Print the installed CLI version",
    "  --cwd <path>        Workspace directory, default current directory",
    "  --chili-home <path> Profile directory, default CHILI_HOME or ~/.chili",
    "  --host <host>       Runtime server host, default 127.0.0.1",
    "  --port <port>       Runtime server port for serve, default 4777",
    "  --resume, -r <id>   Resume a session",
    `  --provider <name>   Provider name: ${Object.keys(BUILTIN_PROVIDERS).join(" | ")}`,
    `                      Aliases: ${Object.entries(BUILTIN_PROVIDERS).flatMap(([provider, definition]) => definition.aliases.map((alias) => `${alias}=${provider}`)).join(", ")}`,
    "  --model <pattern>   Provider alias, provider/model, or bare model id; default last selected model, then minimax",
    "  --thinking <level>  Thinking level: off | minimal | low | medium | high | xhigh | max | ultra",
    "  --reasoning <level> Alias for --thinking",
    "  --permission-mode <request-approval|auto-review|full-access>  Set this root session’s mode",
    "  --yes, -y           Full Access: execute tools without automatic review",
    "  --mcp               Connect configured MCP servers for this CLI run",
    "  --no-mcp            Do not connect configured MCP servers",
    "  --json              Task JSONL events and result, or JSON for supported read commands",
    "  --user              Use user scope for memory or skills commands",
    "  --project           Use project scope for memory or skills commands",
    "  --text <prompt>     Assemble prompt-debug as if this current-turn text were submitted",
    "  --content           Include prompt fragment content for prompt-debug",
    "  --max-turns <n>     Max automatic tool-use continuation turns before final answer, default 128",
  ].join("\n");
}

function parseMcpCommand(result: CliArgs, args: string[]): void {
  const action = args[0] && !args[0].startsWith("-") ? args.shift() : "list";
  if (
    action !== "list" &&
    action !== "status" &&
    action !== "reload" &&
    action !== "add" &&
    action !== "remove" &&
    action !== "auth" &&
    action !== "logout"
  ) {
    throw new Error(`Unknown mcp command: ${action}`);
  }
  result.command = "mcp";
  result.mcpAction = action;

  if (action === "add") {
    result.mcpServer = requireValue("mcp add", args);
    parseMcpAddFlags(result, args);
    return;
  }

  if (action === "remove" || action === "auth" || action === "logout") {
    result.mcpServer = requireValue(`mcp ${action}`, args);
    parseMcpFlags(result, args);
    return;
  }

  if (action === "status") {
    const server = args[0];
    if (server && !server.startsWith("-")) {
      result.mcpServer = server;
      args.shift();
    }
  }
  parseMcpFlags(result, args);
}

function parseMcpAddFlags(result: CliArgs, args: string[]): void {
  while (args.length > 0) {
    const arg = args.shift();
    if (!arg) continue;
    if (parseLocationFlag(result, arg, args)) continue;
    if (arg === "--json") {
      result.json = true;
      continue;
    }
    if (arg === "--transport") {
      result.mcpTransport = parseMcpTransport(requireValue(arg, args));
      continue;
    }
    if (arg === "--command") {
      result.mcpCommand = requireValue(arg, args);
      continue;
    }
    if (arg === "--arg") {
      result.mcpArgs = [...(result.mcpArgs ?? []), requireAnyValue(arg, args)];
      continue;
    }
    if (arg === "--env") {
      const env = parseKeyValue(requireValue(arg, args), arg);
      result.mcpEnv = { ...(result.mcpEnv ?? {}), [env.key]: env.value };
      continue;
    }
    if (arg === "--url") {
      result.mcpUrl = requireValue(arg, args);
      continue;
    }
    if (arg === "--description") {
      result.mcpDescription = requireValue(arg, args);
      continue;
    }
    if (arg === "--enable" || arg === "--enabled") {
      result.mcpEnabled = true;
      continue;
    }
    if (arg === "--disable" || arg === "--disabled") {
      result.mcpEnabled = false;
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unknown mcp add option: ${arg}`);
    throw new Error(`Unexpected mcp add argument: ${arg}`);
  }
}

function parseMcpFlags(result: CliArgs, args: string[]): void {
  while (args.length > 0) {
    const arg = args.shift();
    if (!arg) continue;
    if (parseLocationFlag(result, arg, args)) continue;
    if (arg === "--json") {
      result.json = true;
      continue;
    }
    if (arg === "--callback-url") {
      result.mcpCallbackUrl = requireValue(arg, args);
      continue;
    }
    if (arg === "--scope") {
      result.mcpScopes = [...(result.mcpScopes ?? []), requireValue(arg, args)];
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unknown mcp option: ${arg}`);
    throw new Error(`Unexpected mcp argument: ${arg}`);
  }
}

function parseMcpTransport(value: string): "stdio" | "http" | "sse" {
  if (value === "stdio" || value === "http" || value === "sse") return value;
  throw new Error("--transport must be stdio, http, or sse");
}

function parseKeyValue(value: string, flag: string): { key: string; value: string } {
  const separator = value.indexOf("=");
  if (separator <= 0) throw new Error(`${flag} must use KEY=VALUE`);
  const key = value.slice(0, separator).trim();
  if (!key) throw new Error(`${flag} must include a non-empty key`);
  return { key, value: value.slice(separator + 1) };
}

function parseSkillsCommand(result: CliArgs, args: string[]): void {
  const action = args[0] && !args[0].startsWith("-") ? args.shift() : "list";
  if (action === "list" || action === "show") {
    result.command = "skills-list";
    parseSkillFlags(result, args, false);
    return;
  }
  if (action === "enable") {
    result.command = "skills-enable";
    parseSkillFlags(result, args, true);
    if (!result.skillName) throw new Error("skills enable requires a skill name");
    return;
  }
  if (action === "disable") {
    result.command = "skills-disable";
    parseSkillFlags(result, args, true);
    if (!result.skillName) throw new Error("skills disable requires a skill name");
    return;
  }
  throw new Error(`Unknown skills command: ${action}`);
}

function parseSkillFlags(result: CliArgs, args: string[], nameAllowed: boolean): void {
  while (args.length > 0) {
    const arg = args.shift();
    if (!arg) continue;
    if (parseLocationFlag(result, arg, args)) continue;
    if (arg === "--user") {
      result.skillScope = "user";
      continue;
    }
    if (arg === "--project") {
      result.skillScope = "project";
      continue;
    }
    if (arg === "--json") {
      result.json = true;
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unknown skills option: ${arg}`);
    if (!nameAllowed) throw new Error(`Unexpected skills argument: ${arg}`);
    if (result.skillName) throw new Error("skills command accepts one skill name");
    result.skillName = arg;
  }
}

function parseModelValue(value: string): { model: CliModelName; reasoningLevel?: CliReasoningLevel } {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("--model requires a value");
  const colonIndex = trimmed.lastIndexOf(":");
  if (colonIndex === -1) return { model: trimmed };
  const suffix = trimmed.slice(colonIndex + 1);
  if (!isReasoningLevel(suffix)) return { model: trimmed };
  const model = trimmed.slice(0, colonIndex);
  if (!model) throw new Error("--model requires a model before the thinking suffix");
  return { model, reasoningLevel: suffix };
}

function parseLocationFlag(result: CliArgs, arg: string, args: string[]): boolean {
  if (arg === "--cwd") result.cwd = requireValue(arg, args);
  else if (arg === "--chili-home") result.chiliHome = requireValue(arg, args);
  else return false;
  return true;
}

function parseReasoningLevel(value: string, flag: string): CliReasoningLevel {
  if (isReasoningLevel(value)) return value;
  throw new Error(`${flag} must be off, minimal, low, medium, high, xhigh, max, or ultra`);
}

function isReasoningLevel(value: string): value is CliReasoningLevel {
  return value === "off"
    || value === "minimal"
    || value === "low"
    || value === "medium"
    || value === "high"
    || value === "xhigh"
    || value === "max"
    || value === "ultra";
}

function parseMemoryCommand(result: CliArgs, args: string[], prompt: string[]): void {
  const action = args[0] && !args[0].startsWith("-") ? args.shift() : "show";
  if (action === "show" || action === "list") {
    result.command = "memory-show";
    parseMemoryFlags(result, args, false);
    return;
  }
  if (action === "add") {
    result.command = "memory-add";
    const text: string[] = [];
    parseMemoryFlags(result, args, true, text);
    if (result.memoryScope === "all") throw new Error("memory add scope must be user or project");
    prompt.push(...text);
    return;
  }
  throw new Error(`Unknown memory command: ${action}`);
}

function parseMemoryFlags(
  result: CliArgs,
  args: string[],
  textAllowed: boolean,
  text: string[] = [],
): void {
  while (args.length > 0) {
    const arg = args.shift();
    if (!arg) continue;
    if (parseLocationFlag(result, arg, args)) continue;
    if (arg === "--user") {
      result.memoryScope = "user";
      continue;
    }
    if (arg === "--project") {
      result.memoryScope = "project";
      continue;
    }
    if (arg === "--all") {
      result.memoryScope = "all";
      continue;
    }
    if (arg === "--scope") {
      result.memoryScope = parseMemoryScope(requireValue(arg, args));
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unknown memory option: ${arg}`);
    if (!textAllowed) throw new Error(`Unexpected memory argument: ${arg}`);
    text.push(arg);
  }
}

function parseMemoryScope(value: string): "user" | "project" | "all" {
  if (value === "user" || value === "project" || value === "all") return value;
  throw new Error("--scope must be user, project, or all");
}

function requireValue(flag: string, args: string[]): string {
  const value = args.shift();
  if (!value || value.startsWith("-")) throw new Error(`${flag} requires a value`);
  return value;
}

function requireAnyValue(flag: string, args: string[]): string {
  const value = args.shift();
  if (!value) throw new Error(`${flag} requires a value`);
  return value;
}
