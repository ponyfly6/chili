import type { ChatMessagePart, ChatTranscriptItem } from "@chili/sdk";
import { publicSyntheticAssistantText } from "./public-error.js";
import type { TranscriptSourceLine } from "./transcript.js";

/** The detail view keeps full content, without protocol IDs or duplicate tool results. */
export function buildReadableTranscriptLines(items: readonly ChatTranscriptItem[]): TranscriptSourceLine[] {
  const toolIds = new Set(items.flatMap((item) => item.kind === "tool" ? [item.id] : []));
  return items.flatMap((item): TranscriptSourceLine[] => {
    if (item.kind === "message") {
      return item.parts.flatMap((part): TranscriptSourceLine[] => {
        const key = `${item.id}:${part.id}`;
        if (part.type === "reasoning") {
          return part.text.trim() ? block(key, `Thinking${completionLabel(part)}`, part.text, "muted", true) : [];
        }
        if (part.type === "text") {
          if (item.notice) return block(key, "Notice", part.text, "muted");
          const label = item.role === "user" ? "You" : part.phase === "commentary" ? "Progress" : "Assistant";
          return block(key, `${label}${completionLabel(part)}`, publicSyntheticAssistantText(part.text, part.synthetic), "text", true);
        }
        if (part.type === "image") return block(key, "Image", part.displayText ?? part.sourcePath ?? part.filename ?? part.mimeType);
        if (part.type === "summary") return block(key, "Summary", part.text, "muted", true);
        if (toolIds.has(part.callId)) return [];
        if (part.type === "tool_call") return block(key, `Tool · ${part.toolName} · ${part.displayStatus ?? part.status}`, formatInput(part.input));
        return [
          ...block(key, "Tool output", part.output),
          ...(part.error ? block(`${key}:error`, "Tool error", part.error, "error") : []),
        ];
      });
    }
    if (item.kind === "tool") {
      return [
        ...block(item.id, `Tool · ${item.toolName} · ${item.displayStatus}`, formatInput(item.input) || item.inputSummary.detail || item.inputSummary.title),
        ...(item.output === undefined ? [] : block(`${item.id}:output`, "Output", item.output)),
        ...(item.error ? block(`${item.id}:error`, "Error", item.error, "error") : []),
      ];
    }
    return block(item.id, `Approval · ${item.toolName ?? item.permission} · ${item.status}`, [
      item.inputSummary.detail ?? item.patterns.join(", "),
      item.decision,
      item.feedback,
    ].filter(Boolean).join("\n"));
  });
}

export function buildReadableTranscriptText(items: readonly ChatTranscriptItem[]): string {
  return buildReadableTranscriptLines(items).map((line) => line.text).join("\n");
}

function block(key: string, label: string, text: string, tone: TranscriptSourceLine["tone"] = "text", markdown = false): TranscriptSourceLine[] {
  return [
    { key: `${key}:heading`, text: label, tone: "heading" },
    { key: `${key}:body`, text: text || "(no output)", tone, markdown },
    { key: `${key}:spacer`, text: "", tone: "muted" },
  ];
}

function completionLabel(part: Extract<ChatMessagePart, { type: "text" | "reasoning" }>): string {
  if (part.completion === "failed") return " · Failed (incomplete)";
  if (part.completion === "cancelled") return " · Stopped (incomplete)";
  return "";
}

function formatInput(input: unknown): string {
  return input === undefined ? "" : JSON.stringify(input, null, 2) ?? "";
}
