import { markdownPreviewText } from "@chili/markdown";
import type { ConversationOutline, HistoryMessage } from "@chili/protocol";
import type { ConversationTask } from "./conversation-timeline-model.js";

/** One person's request and the reply it got, as the rail shows it. */
export interface RailTurn {
  id: string;
  messageId: string;
  createdAt: number;
  prompt: string;
  reply?: string | undefined;
}

export const RAIL_PROMPT_CHARS = 80;
export const RAIL_REPLY_CHARS = 140;
/** Fewer turns than this read fine without a rail. */
export const RAIL_MIN_TURNS = 3;

function partsText(message: HistoryMessage | undefined): string {
  return message?.parts.filter((part) => part.type === "text" && !part.callId).map((part) => part.text).join("\n") ?? "";
}

/** Turns from the loaded history, used before (or without) the runtime's outline. */
export function railTurnsFromTasks(tasks: readonly ConversationTask[]): RailTurn[] {
  return tasks.flatMap((task) => {
    const request = task.messages.find((message) => message.role === "user" && !message.notice && !message.senderAgentPath);
    if (!request) return [];
    const reply = [...task.messages].reverse().find((message) => message.role === "assistant" && partsText(message).trim());
    const replyText = reply ? markdownPreviewText(partsText(reply), RAIL_REPLY_CHARS) : "";
    return [{ id: task.id, messageId: request.id, createdAt: request.createdAt,
      prompt: markdownPreviewText(partsText(request), RAIL_PROMPT_CHARS) || "（图片或附件）",
      ...(replyText ? { reply: replyText } : {}) }];
  });
}

/**
 * The outline covers turns not loaded yet; loaded turns fill in what it cannot
 * know yet (the newest request, a reply still streaming).
 */
export function mergeRailTurns(outline: ConversationOutline | undefined, loaded: readonly RailTurn[]): RailTurn[] {
  if (!outline) return [...loaded];
  const loadedById = new Map(loaded.map((turn) => [turn.id, turn]));
  const turns: RailTurn[] = outline.turns.map((turn) => {
    const local = loadedById.get(turn.id);
    const prompt = markdownPreviewText(turn.prompt, RAIL_PROMPT_CHARS) || local?.prompt || "（图片或附件）";
    const reply = local?.reply ?? (turn.reply ? markdownPreviewText(turn.reply, RAIL_REPLY_CHARS) : undefined);
    return { id: turn.id, messageId: turn.messageId, createdAt: turn.createdAt, prompt, ...(reply ? { reply } : {}) };
  });
  const known = new Set(turns.map((turn) => turn.id));
  const newest = turns.at(-1)?.createdAt ?? Number.NEGATIVE_INFINITY;
  for (const turn of loaded) if (!known.has(turn.id) && turn.createdAt >= newest) turns.push(turn);
  return turns;
}

export interface RailLayout { spacing: number; top: number; length: number }

/** Ticks are evenly spaced, 6–18px apart, and centred in the available height. */
export function railLayout(count: number, height: number): RailLayout {
  if (count <= 0 || height <= 0) return { spacing: 0, top: 0, length: 0 };
  const spacing = count === 1 ? 0 : Math.min(18, Math.max(3, (height - 24) / (count - 1)));
  const length = spacing * (count - 1);
  return { spacing, top: Math.max(12, (height - length) / 2), length };
}

export function tickY(index: number, layout: RailLayout): number {
  return layout.top + index * layout.spacing;
}

/** The turn under a pointer at `y`, so moving along the rail scrubs through turns. */
export function turnAt(y: number, count: number, layout: RailLayout): number {
  if (count <= 1 || layout.spacing === 0) return 0;
  return Math.min(count - 1, Math.max(0, Math.round((y - layout.top) / layout.spacing)));
}

/** Dock-style lengths: the hovered tick and its neighbours grow; the current turn stays marked. */
export function tickLength(index: number, hovered: number | undefined, current: number | undefined): number {
  if (hovered !== undefined) {
    const distance = Math.abs(index - hovered);
    if (distance === 0) return 26;
    if (distance === 1) return 19;
    if (distance === 2) return 14;
  }
  return index === current ? 20 : 10;
}

/** The turn whose section starts closest above `probe` (the reading position), in document order. */
export function currentTurnIndex(tops: readonly number[], probe: number): number | undefined {
  let current: number | undefined;
  for (let index = 0; index < tops.length; index += 1) {
    if (tops[index]! <= probe) current = index;
    else break;
  }
  return current ?? (tops.length ? 0 : undefined);
}
