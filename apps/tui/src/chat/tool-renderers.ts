import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import type { ChatToolDisplayStatus, ChatToolExecutionContext, ChatToolInputSummary, RuntimeToolOutputDelta } from "@chili/sdk";

const TRANSCRIPT_HINT = "Ctrl+T for transcript";
const MAX_COMPACT_LABEL_TARGET_LENGTH = 160;

export interface ToolActivityDetail {
  label: string;
  lines: string[];
  tone: "muted" | "error";
  lineTones?: ("muted" | "error")[];
  truncated: boolean;
  maxVisibleRows?: number;
}

export type ToolRenderMode = "inline" | "block";
export type ToolRenderBodyKind = "none" | "text" | "code" | "diff" | "error";

export interface ToolRenderCellModel {
  mode: ToolRenderMode;
  title: string;
  status: ChatToolDisplayStatus;
  summary?: string;
  bodyKind: ToolRenderBodyKind;
  bodyLines: string[];
  bodyTruncated: boolean;
}

export interface ToolRenderInput {
  id: string;
  callId: string;
  toolName: string;
  status: string;
  displayStatus: ChatToolDisplayStatus;
  inputSummary: ChatToolInputSummary;
  input?: unknown;
  output?: string;
  error?: string;
  executionContext?: ChatToolExecutionContext;
  liveOutput?: readonly RuntimeToolOutputDelta[];
  cwd?: string;
  showToolDetails: boolean;
  source: "row" | "fallback";
}

export interface ToolRenderer {
  name: string;
  match(toolName: string): boolean;
  label(input: ToolRenderInput): string;
  mode?(input: ToolRenderInput): ToolRenderMode;
  summary?(input: ToolRenderInput): string | undefined;
  bodyKind?(input: ToolRenderInput): Exclude<ToolRenderBodyKind, "none"> | undefined;
  details?(input: ToolRenderInput): ToolActivityDetail[];
  outputHint?(input: ToolRenderInput): string | undefined;
  compactErrorLines?(input: ToolRenderInput): string[] | undefined;
}

export interface ToolRenderOutput extends ToolRenderCellModel {
  label: string;
  details: ToolActivityDetail[];
  outputHint?: string;
  compactErrorLines?: string[];
}

export type ExplorationToolKind = "read" | "search" | "list";

export class ToolRendererRegistry {
  constructor(
    private readonly renderers: readonly ToolRenderer[] = defaultToolRenderers,
    private readonly fallbackRenderer: ToolRenderer = fallbackToolRenderer,
  ) {}

  rendererFor(toolName: string): ToolRenderer {
    return this.renderers.find((renderer) => renderer.match(toolName)) ?? this.fallbackRenderer;
  }

  render(input: ToolRenderInput): ToolRenderOutput {
    const renderer = this.rendererFor(input.toolName);
    const label = renderer.label(input);
    const details = input.showToolDetails
      ? renderer.details?.(input) ?? defaultToolDetails(input)
      : compactLiveOutputDetails(input);
    const hasDetails = details.length > 0;
    const outputHint = hasDetails
      ? undefined
      : renderer.outputHint?.(input) ?? defaultOutputHint(input);
    const compactErrorLines = input.showToolDetails
      ? undefined
      : renderer.compactErrorLines?.(input) ?? defaultCompactErrorLines(input);
    const body = bodyFromDetails(details, renderer.bodyKind?.(input));
    const summary = renderer.summary?.(input) ?? defaultSummary(input);

    return {
      label,
      mode: renderer.mode?.(input) ?? defaultToolMode(input),
      title: label,
      status: input.displayStatus,
      ...(summary === undefined ? {} : { summary }),
      bodyKind: body.kind,
      bodyLines: body.lines,
      bodyTruncated: body.truncated,
      details,
      ...(outputHint === undefined ? {} : { outputHint }),
      ...(compactErrorLines === undefined ? {} : { compactErrorLines }),
    };
  }
}

export function renderToolActivity(input: ToolRenderInput, registry = defaultToolRendererRegistry): ToolRenderOutput {
  return registry.render(input);
}

const bashRenderer: ToolRenderer = {
  name: "bash",
  match: (toolName) => matchesTool(toolName, ["bash", "run_shell_command"]),
  mode: (input) => isBackgroundBash(input) && !input.showToolDetails && !isFailedDisplayStatus(input.displayStatus)
    ? "inline"
    : defaultToolMode(input),
  summary: (input) => isBackgroundBash(input) ? managedProcessSummary(input.output) : undefined,
  // Inline rows show the hint, not the summary: a started handle beats "output hidden".
  outputHint: (input) => isBackgroundBash(input) ? managedProcessSummary(input.output) : undefined,
  label: (input) => {
    const label = labelWithTarget(
      isBackgroundBash(input)
        ? statusVerb(input.displayStatus, "Started in background", "Starting in background")
        : statusVerb(input.displayStatus, "Ran", "Running"),
      input.inputSummary.command ?? input.inputSummary.detail ?? input.inputSummary.title,
    );
    const explicitCwd = stringFromInput(input.input, "cwd", "workingDirectory", "working_directory")
      ?? input.inputSummary.scope;
    return explicitCwd
      ? `${label} · in ${displayToolPath(explicitCwd, input.cwd)}`
      : label;
  },
  details: (input) => defaultToolDetails(input, { maxOutputLines: 5, maxLiveOutputLines: 16 }),
  compactErrorLines: (input) => bashCompactErrorLines(input),
};

const readRenderer: ToolRenderer = {
  name: "read",
  match: (toolName) => explorationToolKind(toolName) === "read",
  mode: () => "inline",
  label: (input) => labelWithTarget(statusVerb(input.displayStatus, "Read", "Reading"), displayPath(input.inputSummary.path ?? input.inputSummary.detail ?? input.inputSummary.scope ?? "file")),
  compactErrorLines: (input) => explorationCompactErrorLines(input, "Read"),
};

const searchRenderer: ToolRenderer = {
  name: "search",
  match: (toolName) => explorationToolKind(toolName) === "search",
  mode: () => "inline",
  label: (input) => {
    const target = input.inputSummary.pattern
      ? `${input.inputSummary.pattern}${input.inputSummary.scope ? ` in ${input.inputSummary.scope}` : ""}`
      : input.inputSummary.detail ?? input.inputSummary.scope ?? "pattern";
    return labelWithTarget(statusVerb(input.displayStatus, "Searched", "Searching"), target);
  },
  compactErrorLines: (input) => explorationCompactErrorLines(input, "Search"),
};

const listRenderer: ToolRenderer = {
  name: "list",
  match: (toolName) => explorationToolKind(toolName) === "list",
  mode: () => "inline",
  label: (input) => {
    const target = input.inputSummary.pattern
      ? `${input.inputSummary.pattern}${input.inputSummary.path ? ` under ${input.inputSummary.path}` : ""}`
      : input.inputSummary.path ?? input.inputSummary.detail ?? input.inputSummary.scope ?? "paths";
    return labelWithTarget(statusVerb(input.displayStatus, "Listed", "Listing"), target);
  },
  compactErrorLines: (input) => explorationCompactErrorLines(input, "List"),
};

const editRenderer: ToolRenderer = {
  name: "edit",
  match: (toolName) => matchesTool(toolName, ["edit", "replace"]),
  mode: () => "block",
  bodyKind: () => "text",
  label: (input) => labelWithTarget(statusVerb(input.displayStatus, "Edited", "Editing"), displayPath(input.inputSummary.path ?? input.inputSummary.detail ?? "file")),
};

const writeRenderer: ToolRenderer = {
  name: "write",
  match: (toolName) => matchesTool(toolName, ["write", "write_file"]),
  mode: () => "block",
  bodyKind: () => "text",
  label: (input) => labelWithTarget(statusVerb(input.displayStatus, "Wrote", "Writing"), displayPath(input.inputSummary.path ?? input.inputSummary.detail ?? "file")),
};

const applyPatchRenderer: ToolRenderer = {
  name: "apply_patch",
  match: (toolName) => matchesTool(toolName, ["apply_patch"]),
  mode: () => "block",
  bodyKind: () => "diff",
  label: (input) => labelWithTarget(statusVerb(input.displayStatus, "Patched", "Patching"), displayPath(input.inputSummary.path ?? input.inputSummary.detail ?? "files")),
};

const gitRenderer: ToolRenderer = {
  name: "git",
  match: (toolName) => normalizeToolName(toolName).startsWith("git_"),
  mode: (input) => normalizeToolName(input.toolName) === "git_diff" ? "block" : defaultToolMode(input),
  bodyKind: (input) => normalizeToolName(input.toolName) === "git_diff" ? "diff" : undefined,
  label: (input) => {
    const name = normalizeToolName(input.toolName);
    if (name === "git_status") return labelWithTarget(statusVerb(input.displayStatus, "Checked git status", "Checking git status"), pathListTarget(input) ?? input.inputSummary.detail);
    if (name === "git_diff") return labelWithTarget(statusVerb(input.displayStatus, "Read git diff", "Reading git diff"), gitDiffTarget(input));
    if (name === "git_stage") return labelWithTarget(statusVerb(input.displayStatus, "Staged", "Staging"), pathListTarget(input) ?? "changes");
    if (name === "git_commit") return labelWithTarget(statusVerb(input.displayStatus, "Committed", "Committing"), stringFromInput(input.input, "message") ?? input.inputSummary.detail);
    if (name === "git_branch") return labelWithTarget(statusVerb(input.displayStatus, "Updated git branch", "Updating git branch"), stringFromInput(input.input, "name", "action") ?? input.inputSummary.detail);
    return labelWithTarget(statusVerb(input.displayStatus, `Ran ${input.inputSummary.title}`, `Running ${input.inputSummary.title}`), input.inputSummary.detail ?? pathListTarget(input));
  },
};

const agentRenderer: ToolRenderer = {
  name: "agent",
  match: (toolName) => matchesTool(toolName, ["agent_spawn", "agent_send", "agent_wait", "agent_stop", "agent_resume", "agent_list"]),
  mode: (input) => input.showToolDetails || isFailedDisplayStatus(input.displayStatus) ? defaultToolMode(input) : "inline",
  summary: (input) => middleElideText(agentSummary(input) ?? "", MAX_COMPACT_LABEL_TARGET_LENGTH),
  label: (input) => {
    const name = normalizeToolName(input.toolName);
    const agentId = stringFromInput(input.input, "agentId");
    if (name === "agent_spawn") return labelWithTarget(statusVerb(input.displayStatus, "Started agent", "Starting agent"), stringFromInput(input.input, "name"));
    if (name === "agent_send") return labelWithTarget(statusVerb(input.displayStatus, "Sent input to agent", "Sending input to agent"), agentId);
    if (name === "agent_wait") return labelWithTarget(statusVerb(input.displayStatus, "Waited for input", "Waiting for input"), agentWaitTarget(input.input));
    if (name === "agent_stop") return labelWithTarget(statusVerb(input.displayStatus, "Stopped agent", "Stopping agent"), agentId);
    if (name === "agent_resume") return labelWithTarget(statusVerb(input.displayStatus, "Resumed agent", "Resuming agent"), agentId);
    return statusVerb(input.displayStatus, "Listed agents", "Listing agents");
  },
};

const processRenderer: ToolRenderer = {
  name: "process",
  match: (toolName) => matchesTool(toolName, ["process"]),
  mode: (input) => input.showToolDetails || isFailedDisplayStatus(input.displayStatus) ? defaultToolMode(input) : "inline",
  summary: (input) => processSummary(input),
  outputHint: (input) => processSummary(input),
  label: (input) => {
    const action = stringFromInput(input.input, "action");
    const processId = stringFromInput(input.input, "processId");
    if (action === "list") return statusVerb(input.displayStatus, "Listed background processes", "Listing background processes");
    if (action === "stop") return labelWithTarget(statusVerb(input.displayStatus, "Stopped process", "Stopping process"), processId);
    const waitMs = recordValue(input.input)?.waitMs;
    return typeof waitMs === "number" && waitMs > 0
      ? labelWithTarget(statusVerb(input.displayStatus, "Waited for process", "Waiting for process"), processId)
      : labelWithTarget(statusVerb(input.displayStatus, "Read process output", "Reading process output"), processId);
  },
};

const fallbackToolRenderer: ToolRenderer = {
  name: "fallback",
  match: () => true,
  mode: () => "inline",
  label: (input) => {
    const detail = input.inputSummary.command
      ?? input.inputSummary.detail
      ?? input.inputSummary.path
      ?? input.inputSummary.pattern
      ?? input.inputSummary.scope;
    return labelWithTarget(statusVerb(input.displayStatus, `Ran ${input.inputSummary.title}`, `Running ${input.inputSummary.title}`), detail);
  },
};

const defaultToolRenderers: readonly ToolRenderer[] = [
  bashRenderer,
  readRenderer,
  searchRenderer,
  listRenderer,
  editRenderer,
  writeRenderer,
  applyPatchRenderer,
  gitRenderer,
  agentRenderer,
  processRenderer,
];

export const defaultToolRendererRegistry = new ToolRendererRegistry();

export function inputSummaryFromUnknown(toolName: string, input: unknown): ChatToolInputSummary {
  const title = toolName || "tool";
  const record = recordValue(input);
  const path = record ? firstString(record, ["filePath", "file_path", "path"]) : undefined;
  const pattern = record ? firstString(record, ["pattern", "query"]) : undefined;
  const command = record ? firstString(record, ["command", "cmd"]) : undefined;
  const paths = record ? firstStringArray(record, ["paths", "filePaths", "file_paths"]) : undefined;
  const scope = paths?.length ? paths.join(", ") : path;
  const detail = command ?? (pattern && scope ? `${pattern} in ${scope}` : undefined) ?? scope ?? previewUnknown(input, 120);
  return {
    title,
    ...(detail ? { detail } : {}),
    ...(command ? { command } : {}),
    ...(path ? { path } : {}),
    ...(scope ? { scope } : {}),
    ...(pattern ? { pattern } : {}),
  };
}

export function explorationToolKind(toolName: string): ExplorationToolKind | undefined {
  const name = normalizeToolName(toolName);
  if (name === "read" || name === "read_file" || name === "read_image" || name === "view_image" || name === "image_read") return "read";
  if (name === "grep" || name === "grep_search" || name === "search" || name === "rg") return "search";
  if (name === "glob" || name === "file_glob" || name === "list" || name === "list_files" || name === "ls") return "list";
  return undefined;
}

export function isExplorationTool(toolName: string): boolean {
  return explorationToolKind(toolName) !== undefined;
}

export function normalizeToolName(toolName: string): string {
  return toolName.toLowerCase().replace(/^tool\./, "");
}

function defaultToolDetails(input: ToolRenderInput, options: { maxOutputLines?: number; maxLiveOutputLines?: number } = {}): ToolActivityDetail[] {
  const details: ToolActivityDetail[] = [];
  if (input.input !== undefined) {
    const preview = previewTextLines(formatInput(input.input), { maxLines: 5, maxLineLength: 180, preserveTail: true });
    details.push({ label: "input", tone: "muted", lines: preview.lines, truncated: preview.truncated, maxVisibleRows: 5 });
  }
  const execution = executionContextDetail(input.executionContext);
  if (execution) details.push(execution);
  const liveOutput = liveOutputDetail(input, options.maxLiveOutputLines ?? 16);
  if (liveOutput) details.push(liveOutput);
  if (input.error) {
    const preview = previewTextLines(input.error, { maxLines: 5, maxLineLength: 180, preserveTail: true });
    details.push({ label: "error", tone: "error", lines: preview.lines, truncated: preview.truncated, maxVisibleRows: 5 });
  }
  if (input.output) {
    const maxOutputLines = options.maxOutputLines ?? 5;
    const preview = previewTextLines(input.output, {
      maxLines: maxOutputLines,
      maxLineLength: 180,
      preserveTail: true,
    });
    details.push({
      label: "output",
      tone: "muted",
      lines: preview.lines,
      truncated: preview.truncated,
      maxVisibleRows: maxOutputLines,
    });
  }
  return details;
}

function executionContextDetail(context: ChatToolExecutionContext | undefined): ToolActivityDetail | undefined {
  if (!context) return undefined;
  const lines: string[] = [];
  if (context.executionMode !== undefined) lines.push(`mode: ${context.executionMode}`);
  if (context.sandbox !== undefined) lines.push(`sandbox: ${context.sandbox}`);
  if (context.exitCode !== undefined) lines.push(`exit code: ${context.exitCode ?? "null"}`);
  if (context.timedOut !== undefined) lines.push(`timed out: ${String(context.timedOut)}`);
  if (context.aborted !== undefined) lines.push(`aborted: ${String(context.aborted)}`);
  if (context.signal !== undefined) lines.push(`signal: ${context.signal ?? "null"}`);
  if (lines.length === 0) return undefined;
  return { label: "execution", tone: "muted", lines, truncated: false };
}

function compactLiveOutputDetails(input: ToolRenderInput): ToolActivityDetail[] {
  if (isExplorationTool(input.toolName)) return [];
  const liveOutput = liveOutputDetail(input, 5);
  return liveOutput ? [liveOutput] : [];
}

function liveOutputDetail(input: ToolRenderInput, maxLines: number): ToolActivityDetail | undefined {
  if (!hasVisibleLiveOutput(input)) return undefined;
  const preview = liveOutputPreview(input.liveOutput ?? [], {
    maxLines,
    maxLineLength: 180,
    stderrTone: isFailedDisplayStatus(input.displayStatus) ? "error" : "muted",
  });
  if (preview.lines.length === 0) return undefined;
  return {
    label: "live output",
    tone: "muted",
    lines: preview.lines,
    lineTones: preview.lineTones,
    truncated: preview.truncated,
    maxVisibleRows: maxLines,
  };
}

function bodyFromDetails(
  details: readonly ToolActivityDetail[],
  requestedKind: Exclude<ToolRenderBodyKind, "none"> | undefined,
): { kind: ToolRenderBodyKind; lines: string[]; truncated: boolean } {
  const primary = primaryBodyDetail(details);
  if (!primary) return { kind: "none", lines: [], truncated: false };
  const kind = primary.label === "live output" ? "text" : primary.tone === "error" ? "error" : requestedKind ?? "text";
  return { kind, lines: primary.lines, truncated: primary.truncated };
}

function primaryBodyDetail(details: readonly ToolActivityDetail[]): ToolActivityDetail | undefined {
  return details.find((detail) => detail.label === "live output")
    ?? details.find((detail) => detail.tone === "error")
    ?? details.find((detail) => detail.label === "output")
    ?? details.find((detail) => detail.label === "input")
    ?? details[0];
}

function defaultToolMode(input: ToolRenderInput): ToolRenderMode {
  if (isFailedDisplayStatus(input.displayStatus) || input.error) return "block";
  if (hasVisibleLiveOutput(input)) return "block";
  if (input.output && isLargeOutput(input.output)) return "block";
  if (input.showToolDetails && (input.input !== undefined || input.output || input.error)) return "block";
  return "inline";
}

function defaultSummary(input: ToolRenderInput): string | undefined {
  return input.inputSummary.command
    ?? input.inputSummary.detail
    ?? input.inputSummary.path
    ?? input.inputSummary.pattern
    ?? input.inputSummary.scope;
}

function defaultOutputHint(input: ToolRenderInput): string | undefined {
  if (input.displayStatus === "succeeded" && isNoMatchOutput(input.output)) return "No matches";
  if (input.error || !input.output || !isLargeOutput(input.output)) return undefined;
  const lines = Math.max(1, input.output.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").length);
  return `output hidden (${lines} ${plural(lines, "line", "lines")}, details available)`;
}

export function isNoMatchOutput(value: string | undefined): boolean {
  return value?.trim() === "(no matches)";
}

function defaultCompactErrorLines(input: ToolRenderInput): string[] | undefined {
  const value = input.error ?? (input.displayStatus === "failed" ? input.output : undefined);
  if (!value) return undefined;
  return previewTextLines(value, { maxLines: 4, maxLineLength: 180, preserveTail: true }).lines;
}

function bashCompactErrorLines(input: ToolRenderInput): string[] | undefined {
  if (input.error) return defaultCompactErrorLines(input);
  const context = input.executionContext;
  if (context?.timedOut) return ["Command timed out"];
  if (context?.aborted) return ["Command was interrupted"];
  if (typeof context?.signal === "string" && context.signal) return [`Command stopped by ${context.signal}`];
  if (typeof context?.exitCode === "number" && context.exitCode !== 0) {
    return [`Command exited with code ${context.exitCode}`];
  }
  return defaultCompactErrorLines(input);
}

function explorationCompactErrorLines(input: ToolRenderInput, action: "Read" | "Search" | "List"): string[] | undefined {
  if (!isFailedDisplayStatus(input.displayStatus) && !input.error) return undefined;
  const target = displayToolPath(
    input.inputSummary.path
      ?? input.inputSummary.scope
      ?? input.inputSummary.pattern
      ?? input.inputSummary.detail
      ?? "target",
    input.cwd,
  );
  if (input.displayStatus === "rejected") return [`${action} rejected: ${target}`];
  if (input.displayStatus === "cancelled") return [`${action} cancelled: ${target}`];

  const error = input.error ?? input.output ?? "";
  if (/\bENOENT\b|no such file or directory/i.test(error)) return [`File not found: ${target}`];
  if (/\b(?:EACCES|EPERM)\b|permission denied/i.test(error)) return [`Permission denied: ${target}`];
  if (/timed?\s*out|timeout/i.test(error)) return [`${action} timed out: ${target}`];
  return [`${action} failed: ${target}`];
}

function previewTextLines(
  value: string,
  options: { maxLines: number; maxLineLength: number; preserveTail?: boolean },
): { lines: string[]; truncated: boolean } {
  const normalized = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd();
  const sourceLines = normalized.length > 0 ? normalized.split("\n") : [""];
  const selected = options.preserveTail === true
    ? headTailLines(sourceLines, options.maxLines)
    : sourceLines.slice(0, options.maxLines);
  let lines = selected.map((line) => shortenLine(line, options.maxLineLength));
  const sourceTruncated = sourceLines.length > options.maxLines;
  const shortened = lines.some((line, index) => line !== selected[index]);
  if (!sourceTruncated && shortened) {
    const hint = `… output truncated (${TRANSCRIPT_HINT})`;
    const budget = Math.max(1, Math.floor(options.maxLines));
    lines = budget === 1
      ? [hint]
      : [...lines.slice(0, budget - 1), hint];
  }
  const truncated = sourceTruncated || shortened;
  return { lines, truncated };
}

function headTailLines(sourceLines: readonly string[], maxLines: number): string[] {
  if (sourceLines.length <= maxLines) return [...sourceLines];
  if (maxLines <= 1) return [`… +${sourceLines.length} lines (${TRANSCRIPT_HINT})`];
  const headCount = Math.ceil((maxLines - 1) / 2);
  const tailCount = Math.max(0, maxLines - headCount - 1);
  const hiddenCount = sourceLines.length - headCount - tailCount;
  return [
    ...sourceLines.slice(0, headCount),
    `… +${hiddenCount} lines (${TRANSCRIPT_HINT})`,
    ...(tailCount > 0 ? sourceLines.slice(-tailCount) : []),
  ];
}

function isLargeOutput(value: string): boolean {
  return value.length > 180 || value.includes("\n") || /^diff --git/m.test(value);
}

function hasVisibleLiveOutput(input: ToolRenderInput): boolean {
  return input.displayStatus !== "succeeded"
    && input.liveOutput?.some((delta) => delta.delta.length > 0 || delta.gapBefore) === true;
}

function liveOutputPreview(
  deltas: readonly RuntimeToolOutputDelta[],
  options: { maxLines: number; maxLineLength: number; stderrTone: LiveOutputTone },
): { lines: string[]; lineTones: ("muted" | "error")[]; truncated: boolean } {
  const entries = liveOutputLineEntries(deltas, options.maxLineLength, options.stderrTone);
  const sourceTruncated = deltas.some((delta) => delta.truncated === true);
  const hasGap = deltas.some((delta) => delta.gapBefore === true);
  const shortened = entries.some((entry) => entry.shortened);
  const budget = Number.isFinite(options.maxLines)
    ? Math.max(1, Math.floor(options.maxLines))
    : Math.max(1, entries.length);
  const overflow = entries.length > budget;
  const truncated = hasGap || sourceTruncated || shortened || overflow;
  let visible = entries.slice(-budget);
  if (truncated) {
    const contentBudget = Math.max(0, budget - 1);
    const retained = contentBudget === 0 ? [] : entries.slice(-contentBudget);
    const omission = hasGap
      ? "… live output interrupted; missing preview cannot be replayed"
      : overflow && !sourceTruncated && !shortened
        ? `… +${entries.length - retained.length} lines (${TRANSCRIPT_HINT})`
        : `… output truncated (${TRANSCRIPT_HINT})`;
    visible = [
      { line: omission, tone: "muted", shortened: false },
      ...retained,
    ];
  }
  return {
    lines: visible.map((entry) => entry.line),
    lineTones: visible.map((entry) => entry.tone),
    truncated,
  };
}

type LiveOutputTone = "muted" | "error";

interface LiveOutputLineEntry {
  line: string;
  tone: LiveOutputTone;
  shortened: boolean;
}

interface LiveOutputStreamState {
  pending: string;
  lastSeen: number;
}

function liveOutputLineEntries(
  deltas: readonly RuntimeToolOutputDelta[],
  maxLineLength: number,
  stderrTone: LiveOutputTone,
): LiveOutputLineEntry[] {
  const entries: LiveOutputLineEntry[] = [];
  const states: Record<"stdout" | "stderr", LiveOutputStreamState> = {
    stdout: { pending: "", lastSeen: -1 },
    stderr: { pending: "", lastSeen: -1 },
  };

  for (const [deltaIndex, delta] of deltas.entries()) {
    if (delta.gapBefore) {
      // Missing output may contain a line boundary on either stream. Preserve
      // known partial text, but never join it to text received after the gap.
      for (const stream of ["stdout", "stderr"] as const) {
        if (states[stream].pending) {
          entries.push(liveOutputLineEntry(states[stream].pending, liveOutputTone(stream, stderrTone), maxLineLength));
          states[stream].pending = "";
        }
      }
    }
    const state = states[delta.stream];
    const tone = liveOutputTone(delta.stream, stderrTone);
    state.lastSeen = deltaIndex;
    if (delta.truncated) state.pending = "";
    state.pending += delta.delta.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

    const parts = state.pending.split("\n");
    state.pending = parts.pop() ?? "";
    for (const part of parts) {
      entries.push(liveOutputLineEntry(part, tone, maxLineLength));
    }
  }

  const pending = Object.entries(states)
    .filter((entry): entry is ["stdout" | "stderr", LiveOutputStreamState] => entry[1].pending.length > 0)
    .sort((left, right) => left[1].lastSeen - right[1].lastSeen);
  for (const [stream, state] of pending) {
    entries.push(liveOutputLineEntry(state.pending, liveOutputTone(stream, stderrTone), maxLineLength));
  }

  return entries;
}

function liveOutputLineEntry(line: string, tone: LiveOutputTone, maxLineLength: number): LiveOutputLineEntry {
  const shortened = shortenLine(line, maxLineLength);
  return {
    line: shortened,
    tone,
    shortened: shortened !== line,
  };
}

function liveOutputTone(stream: "stdout" | "stderr", stderrTone: LiveOutputTone): LiveOutputTone {
  return stream === "stderr" ? stderrTone : "muted";
}

function isFailedDisplayStatus(status: ChatToolDisplayStatus): boolean {
  return status === "failed" || status === "rejected" || status === "cancelled";
}

function statusVerb(status: ChatToolDisplayStatus, succeeded: string, active: string): string {
  if (status === "succeeded") return succeeded;
  if (status === "running") return active;
  if (status === "queued") return "Queued";
  if (status === "checking") return "Checking";
  if (status === "waiting_permission") return "Waiting approval for";
  if (status === "failed") return "Failed";
  if (status === "rejected") return "Rejected";
  return "Cancelled";
}

function labelWithTarget(verb: string, target: string | undefined): string {
  const trimmed = target?.replace(/\s+/g, " ").trim();
  return trimmed ? `${verb} ${middleElideText(trimmed, MAX_COMPACT_LABEL_TARGET_LENGTH)}` : verb;
}

function gitDiffTarget(input: ToolRenderInput): string | undefined {
  const parts: string[] = [];
  if (booleanFromInput(input.input, "staged")) parts.push("staged");
  if (booleanFromInput(input.input, "stat")) parts.push("stat");
  const base = stringFromInput(input.input, "base");
  if (base) parts.push(base);
  const paths = pathListTarget(input);
  if (paths) parts.push(paths);
  return parts.length > 0 ? parts.join(" ") : input.inputSummary.detail;
}

function pathListTarget(input: ToolRenderInput): string | undefined {
  const paths = stringArrayFromInput(input.input, "paths", "filePaths", "file_paths");
  if (paths?.length) return paths.join(", ");
  if (booleanFromInput(input.input, "all")) return "all changes";
  return input.inputSummary.scope ?? input.inputSummary.path;
}

function agentWaitTarget(input: unknown): string | undefined {
  const inputId = stringFromInput(input, "inputId");
  const agentId = stringFromInput(input, "agentId");
  return inputId && agentId ? `${inputId} · agent ${agentId}` : inputId ?? agentId;
}

function agentSummary(input: ToolRenderInput): string | undefined {
  const output = parseJsonObject(input.output);
  if (!output) return undefined;
  const name = normalizeToolName(input.toolName);
  if (name === "agent_wait") {
    const receipt = recordValue(output.input);
    const state = receipt ? firstString(receipt, ["outcome", "state"]) : undefined;
    return [state, output.timedOut === true ? "wait timed out" : undefined].filter(Boolean).join(" · ") || undefined;
  }
  if (name === "agent_list") {
    if (!Array.isArray(output.agents)) return undefined;
    const agents = output.agents.map(recordValue).filter((agent) => agent !== undefined)
      .filter((agent) => typeof agent.parentAgentId === "string" && agent.parentAgentId.length > 0);
    const counts = ["running", "paused", "idle"].map((state) => {
      const count = agents.filter((agent) => agent.state === state).length;
      return count > 0 ? `${count} ${state}` : undefined;
    }).filter(Boolean);
    return [`${agents.length} ${plural(agents.length, "agent", "agents")}`, ...counts].join(" · ");
  }
  const inputId = firstString(output, ["inputId"]);
  const agentId = firstString(output, ["agentId"]);
  return [name === "agent_spawn" && agentId ? `agent ${agentId}` : undefined, inputId ? `input ${inputId}` : undefined]
    .filter(Boolean).join(" · ") || undefined;
}

function processSummary(input: ToolRenderInput): string | undefined {
  return stringFromInput(input.input, "action") === "list"
    ? managedProcessListSummary(input.output)
    : managedProcessSummary(input.output);
}

function isBackgroundBash(input: ToolRenderInput): boolean {
  return booleanFromInput(input.input, "background");
}

/** Status of a managed process from the bash/process tool text result. */
function managedProcessSummary(output: string | undefined): string | undefined {
  const lines = output?.split("\n") ?? [];
  const header = /^Process (\S+): (running|exited|stopped|failed)$/u.exec(lines[0] ?? "");
  if (!header) return undefined;
  const exitCode = lines.map((line) => /^Exit code: (.+)$/u.exec(line)?.[1]).find((value) => value !== undefined);
  const status = header[2] !== "exited" || exitCode === undefined ? header[2]!
    : exitCode === "signal" ? "exited by signal" : `exited ${exitCode}`;
  return middleElideText(`${header[1]} · ${status}`, MAX_COMPACT_LABEL_TARGET_LENGTH);
}

function managedProcessListSummary(output: string | undefined): string | undefined {
  if (!output) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const running = parsed.filter((item) => recordValue(item)?.status === "running").length;
  return [`${parsed.length} ${plural(parsed.length, "process", "processes")}`, running > 0 ? `${running} running` : undefined]
    .filter(Boolean).join(" · ");
}

function matchesTool(toolName: string, names: readonly string[]): boolean {
  const normalized = normalizeToolName(toolName);
  return names.includes(normalized);
}

function displayPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  return parts.at(-1) ?? path;
}

function displayToolPath(value: string, cwd: string | undefined, maxLength = 96): string {
  const normalized = value.replace(/\\/g, "/");
  let display = normalized;
  if (isAbsolute(value)) {
    const absolute = resolve(value);
    const workspaceRelative = relative(resolve(cwd ?? process.cwd()), absolute);
    if (workspaceRelative === "") {
      display = ".";
    } else if (isContainedRelativePath(workspaceRelative)) {
      display = workspaceRelative.replace(/\\/g, "/");
    } else {
      const homeRelative = relative(resolve(homedir()), absolute);
      display = isContainedRelativePath(homeRelative)
        ? `~/${homeRelative.replace(/\\/g, "/")}`
        : normalized;
    }
  }
  return middleElidePath(display, maxLength);
}

function isContainedRelativePath(value: string): boolean {
  return value !== ".." && !value.startsWith("../") && !value.startsWith("..\\") && !isAbsolute(value);
}

function middleElidePath(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const slash = value.lastIndexOf("/");
  if (slash > 0) {
    const suffix = value.slice(slash);
    const headLength = maxLength - suffix.length - 1;
    if (headLength >= 8) return `${value.slice(0, headLength).replace(/\/+$/, "")}…${suffix}`;
  }
  const headLength = Math.max(1, Math.floor((maxLength - 1) / 2));
  const tailLength = Math.max(1, maxLength - headLength - 1);
  return `${value.slice(0, headLength)}…${value.slice(-tailLength)}`;
}

function middleElideText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const headLength = Math.max(1, Math.ceil((maxLength - 1) / 2));
  const tailLength = Math.max(1, maxLength - headLength - 1);
  return `${value.slice(0, headLength)}…${value.slice(-tailLength)}`;
}

function formatInput(input: unknown): string {
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

function previewUnknown(value: unknown, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  return shortenLine(formatInput(value).replace(/\s+/g, " ").trim(), maxLength);
}

function parseJsonObject(value: string | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    return recordValue(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function stringFromInput(input: unknown, ...keys: string[]): string | undefined {
  const record = recordValue(input);
  return record ? firstString(record, keys) : undefined;
}

function booleanFromInput(input: unknown, key: string): boolean {
  const record = recordValue(input);
  return record?.[key] === true;
}

function firstStringArray(record: Record<string, unknown>, keys: readonly string[]): string[] | undefined {
  for (const key of keys) {
    const value = record[key];
    if (!Array.isArray(value)) continue;
    const items = value.filter((item): item is string => typeof item === "string" && item.length > 0);
    if (items.length > 0) return items;
  }
  return undefined;
}

function stringArrayFromInput(input: unknown, ...keys: string[]): string[] | undefined {
  const record = recordValue(input);
  return record ? firstStringArray(record, keys) : undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function shortenLine(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1))}~`;
}

function plural(count: number, singular: string, pluralValue: string): string {
  return count === 1 ? singular : pluralValue;
}
