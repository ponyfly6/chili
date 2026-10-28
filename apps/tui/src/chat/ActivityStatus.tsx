import { useEffect, useRef, useState } from "react";
import type { ChatSessionView, ChatTranscriptItem } from "@chili/sdk";
import type { ChatRuntimeState } from "../useChatRuntime.js";
import type { TuiTheme } from "../theme/index.js";
import { renderToolActivity } from "./tool-renderers.js";

export function ActivityStatus(props: { runtime: ChatRuntimeState; theme: TuiTheme; width: number; detailsOpen: boolean }) {
  const { chatView, runtimeView } = props.runtime;
  const sessionId = props.runtime.activeSessionId ?? chatView.sessionId;
  const turnId = sessionId ? runtimeView.sessions[sessionId]?.currentTurnId : undefined;
  const startedAt = turnId ? runtimeView.turnStartedAt[turnId] : undefined;
  const latestUser = chatView.items.findLast((item) => item.kind === "message" && item.role === "user");
  const identity = `${sessionId ?? ""}:${turnId ?? latestUser?.id ?? ""}`;
  const active = activityInProgress(chatView);
  const fallbackStart = useRef({ identity, active, time: Date.now() });
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (identity !== fallbackStart.current.identity || (active && !fallbackStart.current.active)) {
      fallbackStart.current.time = Date.now();
    }
    fallbackStart.current.identity = identity;
    fallbackStart.current.active = active;
    setNow(Date.now());
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active, identity]);

  const currentItems = turnId
    ? chatView.items.filter((item) => item.kind !== "message" || runtimeView.messages[item.id]?.turnId === turnId)
    : itemsSinceLastPrompt(chatView.items);
  let label = activityStatusLabel(chatView, currentItems);
  if (active && props.runtime.connection.status !== "streaming") {
    label = props.runtime.connection.status === "reconnecting" ? "Reconnecting" : "Waiting for connection";
  }
  const elapsed = active ? formatActivityElapsed(now - (startedAt ?? fallbackStart.current.time)) : undefined;
  const suffix = [
    elapsed,
    props.detailsOpen ? "Ctrl+T/Esc back" : active ? "Esc stop · Ctrl+T details" : "Ctrl+T thinking details",
  ].filter(Boolean).join(" · ");
  return (
    <box height={1} minHeight={1} flexShrink={0} width="100%" paddingX={3} flexDirection="row">
      <box flexGrow={1} flexShrink={1} minWidth={1} overflow="hidden">
        <text fg={active ? props.theme.colors.text.muted : props.theme.colors.text.disabled} wrapMode="none" truncate>{label}</text>
      </box>
      <box flexShrink={0}>
        <text fg={props.theme.colors.text.disabled} wrapMode="none" truncate>{props.width >= 60 ? ` ${suffix}` : props.detailsOpen ? " Ctrl+T back" : " Ctrl+T"}</text>
      </box>
    </box>
  );
}

export function activityInProgress(chatView: ChatSessionView): boolean {
  return chatView.status === "running" || chatView.status === "cancelling" || chatView.status === "waiting_for_approval";
}

export function activityStatusLabel(chatView: ChatSessionView, currentItems = itemsSinceLastPrompt(chatView.items)): string {
  if (chatView.status === "cancelling") return "Stopping…";
  if (chatView.status === "waiting_for_approval") return "Waiting for approval";
  if (chatView.status === "failed") return "Failed";
  if (chatView.status === "cancelled") return "Stopped";
  if (chatView.status !== "running") return "";
  if (chatView.retry) return `Retrying request · attempt ${chatView.retry.attempt} · ${Math.max(1, Math.ceil(chatView.retry.delayMs / 1_000))}s delay`;
  const tool = chatView.activeTools.reduce<ChatSessionView["activeTools"][number] | undefined>(
    (latest, item) => !latest || item.updatedAt >= latest.updatedAt ? item : latest, undefined,
  );
  if (tool) {
    const label = renderToolActivity({ ...tool, callId: tool.id, showToolDetails: false, source: "row", ...(chatView.cwd ? { cwd: chatView.cwd } : {}) }).label;
    return `${singleLine(label)}${chatView.activeTools.length > 1 ? ` · +${chatView.activeTools.length - 1} tools` : ""}`;
  }
  const message = currentItems.findLast((item) => item.kind === "message" && item.role === "assistant");
  if (message?.kind === "message") {
    for (const part of [...message.parts].reverse()) {
      if (part.type === "text" && part.text.trim() && part.phase !== "commentary") return "Responding";
      if (part.type !== "reasoning" || part.redacted) continue;
      const subject = thinkingSubject(part.text);
      if (subject) return subject;
    }
  }
  return "Thinking…";
}

/** Use an explicit heading, never an arbitrary paragraph from the reasoning body. */
export function thinkingSubject(text: string): string | undefined {
  for (const line of text.split(/\r?\n/).reverse()) {
    const match = /^\s*(?:#{1,6}\s+(.+?)\s*#*|\*\*([^*]+)\*\*)\s*$/.exec(line);
    if (!match) continue;
    const subject = singleLine(match[1] ?? match[2] ?? "");
    if (subject) return subject;
  }
  return undefined;
}

export function formatActivityElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function itemsSinceLastPrompt(items: readonly ChatTranscriptItem[]): ChatTranscriptItem[] {
  const index = items.findLastIndex((item) => item.kind === "message" && item.role === "user");
  return items.slice(index < 0 ? 0 : index + 1);
}

function singleLine(text: string): string {
  return [...text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim()].slice(0, 120).join("");
}
