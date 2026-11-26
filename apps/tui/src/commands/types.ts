import type { CommandDefinition, CommandSuggestion } from "@chili/commands";
import type { SkillSettingsScope, SkillSummary } from "@chili/skills";
import type {
  DelegationPolicy,
  RuntimeCommandDiagnostic,
  RuntimeMcpAddServerRequest,
  RuntimeMcpAuthRequest,
  RuntimeMcpServerDescriptor,
  ServiceTier,
  SessionId,
} from "@chili/protocol";
import type { ModelCandidate, ModelSelection, ReasoningLevel } from "../model-state.js";

export type TuiCommandResult =
  | { type: "open_view"; view: "help" | "agents" | "processes" | "status" | "mcp" }
  | { type: "open_permissions_picker" }
  | { type: "open_theme_picker" }
  | { type: "reload_commands" }
  | { type: "reload_skills" }
  | { type: "exit_app" }
  | { type: "close_view" }
  | { type: "new_session" }
  | { type: "open_resume_picker" }
  | { type: "resume_session"; target: string }
  | { type: "open_rename_prompt" }
  | { type: "rename_session"; title: string }
  | { type: "submit_command"; commandId: string; args: string }
  | { type: "insert_prompt"; text: string }
  | { type: "local_message"; level: "info" | "error"; text: string }
  | { type: "auth_action"; action: "login" | "logout" | "status"; provider: "openai-codex" }
  | { type: "open_model_picker"; query?: string }
  | { type: "set_model"; selection: ModelSelection; reasoningLevel?: ReasoningLevel }
  | { type: "open_reasoning_picker" }
  | { type: "set_reasoning"; level: ReasoningLevel }
  | { type: "set_service_tier"; serviceTier: ServiceTier }
  | { type: "set_thinking_details"; open: boolean }
  | { type: "delegation_action"; action: "status" | "set"; policy?: DelegationPolicy }
  | { type: "skills_action"; action: "enable" | "disable"; name: string; scope?: SkillSettingsScope }
  | McpTuiCommandResult
  | { type: "agent_action"; action: "stop" | "resume"; agentId: string }
  | { type: "process_stop"; target: string }
  | { type: "correct_denied_call"; callId: string }
  | { type: "session_loopback"; action: "on" | "off" | "status" }
  | { type: "confirm"; title: string; result: TuiCommandResult };

export type McpTuiCommandResult =
  | { type: "mcp_action"; action: "list" | "reload" }
  | { type: "mcp_action"; action: "status"; server?: string }
  | { type: "mcp_action"; action: "tools" | "remove" | "logout"; server: string }
  | { type: "mcp_action"; action: "auth"; server: string; request?: RuntimeMcpAuthRequest }
  | { type: "mcp_action"; action: "add"; input: RuntimeMcpAddServerRequest };

export interface TuiCommandContext {
  busy: boolean;
  cwd?: string;
  modelSelection?: ModelSelection;
  reasoningLevel?: ReasoningLevel;
  availableReasoningLevels?: readonly ReasoningLevel[];
  serviceTier?: ServiceTier;
  serviceTierConfigurable?: boolean;
  modelCandidates?: readonly ModelCandidate[];
  skills?: readonly SkillSummary[];
  allSkills?: readonly SkillSummary[];
  mcpServers?: readonly RuntimeMcpServerDescriptor[];
  commandDiagnostics?: readonly RuntimeCommandDiagnostic[];
  runningProcesses?: readonly { id: string; command: string; sessionId: SessionId }[];
  /** Calls the automatic reviewer denied that the user may approve once, oldest first (design §6.2). */
  correctableCalls?: readonly { id: string; toolName: string; summary: string }[];
}

export type TuiCommand = CommandDefinition<TuiCommandContext, TuiCommandResult>;
export type TuiCommandSuggestion = CommandSuggestion;
