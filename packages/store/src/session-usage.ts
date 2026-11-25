import type { Database } from "bun:sqlite";
import type { ModelMetadataPayload, ModelUsage, SessionUsageStats } from "@chili/protocol";

type CompletedStep = Pick<ModelMetadataPayload, "usage" | "contextWindowTokens" | "contextBreakdown" | "timing"> & { workId?: string };

/** Steps are in stream completion order, with cumulative metadata already collapsed by turnId. */
export function aggregateSessionUsage(steps: readonly CompletedStep[], toolTimeMs?: number): SessionUsageStats {
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
  const workIds = new Set<string>();
  let modelTimeMs: number | undefined;
  let firstTokenMs = 0;
  let firstTokenCount = 0;
  let decodeMs = 0;
  let decodedTokens = 0;
  let context: SessionUsageStats["context"];
  for (const step of steps) {
    if (step.workId) workIds.add(step.workId);
    const usage = step.usage ?? {};
    const cacheRead = count(usage.cacheReadInputTokens);
    const cacheWrite = count(usage.cacheCreationInputTokens);
    const output = count(usage.outputTokens);
    let input = count(usage.inputTokens);
    // Current adapters return exclusive input. For historical inclusive reports,
    // subtract only the overlap independently confirmed by the provider total.
    if (usage.totalTokens !== undefined && usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
      const overlap = input + cacheRead + cacheWrite + output - usage.totalTokens;
      const matchesCache = overlap === cacheRead || overlap === cacheWrite || overlap === cacheRead + cacheWrite;
      if (matchesCache && overlap > 0 && overlap <= input) input -= overlap;
    }
    const prompt = input + cacheRead + cacheWrite;
    tokens.input += input;
    tokens.cacheRead += cacheRead;
    tokens.cacheWrite += cacheWrite;
    tokens.output += output;

    context = undefined;
    const breakdown = step.contextBreakdown;
    const hasPrompt = usage.inputTokens !== undefined || usage.cacheReadInputTokens !== undefined || usage.cacheCreationInputTokens !== undefined;
    const usedTokens = hasPrompt ? prompt
      : breakdown ? breakdown.system + breakdown.tools + breakdown.messages : undefined;
    if (step.contextWindowTokens && usedTokens !== undefined) {
      context = { usedTokens, windowTokens: step.contextWindowTokens, ...(breakdown ? { breakdown } : {}) };
    }
    if (!step.timing) continue;
    const { requestStartedAt, firstTokenAt, streamEndedAt } = step.timing;
    modelTimeMs = (modelTimeMs ?? 0) + (streamEndedAt - requestStartedAt);
    if (firstTokenAt === undefined) continue;
    firstTokenMs += firstTokenAt - requestStartedAt;
    firstTokenCount++;
    if (usage.outputTokens !== undefined) {
      decodeMs += streamEndedAt - firstTokenAt;
      decodedTokens += output;
    }
  }
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  tokens.total = prompt + tokens.output;
  return {
    turns: workIds.size, steps: steps.length, tokens,
    ...(prompt > 0 ? { cacheHitRate: tokens.cacheRead / prompt } : {}),
    ...(modelTimeMs !== undefined ? { modelTimeMs } : {}),
    ...(firstTokenCount ? { averageFirstTokenMs: firstTokenMs / firstTokenCount } : {}),
    ...(decodeMs ? { outputTokensPerSecond: decodedTokens * 1000 / decodeMs } : {}),
    ...(toolTimeMs !== undefined ? { toolTimeMs } : {}),
    ...(context ? { context } : {}),
  };
}

function count(n: number | undefined): number {
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/** Keep the last active session's result across debounced history reads. Check the
 * durable cursor inside the same transaction so commits by other hosts invalidate it.
 */
export class SessionUsageReader {
  private last?: { sessionId: string; seq: number; stats: SessionUsageStats };

  constructor(private readonly db: Database) {}

  read(sessionId: string): SessionUsageStats {
    return this.db.transaction(() => {
      const tip = this.db.query<{ seq: number }, [string]>(
        "select seq from events where session_id = ? order by seq desc limit 1",
      ).get(sessionId)?.seq ?? 0;
      if (this.last?.sessionId !== sessionId || this.last.seq !== tip) {
        this.last = { sessionId, seq: tip, stats: readSessionUsage(this.db, sessionId) };
      }
      return structuredClone(this.last.stats);
    })();
  }
}

/** Read only model metadata, terminal facts and materialized task/tool indexes. */
function readSessionUsage(db: Database, sessionId: string): SessionUsageStats {
  const anchors = db.query<{ seq: number; work_id: string | null }, [string]>(`
    select m.created_event_seq as seq,
      case when coalesce(parent.source, i.source, '') not like 'agent:%' and coalesce(parent.source, i.source, '') not like 'notice:%'
        then coalesce(i.parent_input_id, i.input_id, m.id) end as work_id
    from messages m left join session_inputs i on i.session_id = m.session_id and i.message_id = m.id
    left join session_inputs parent on parent.session_id = i.session_id and parent.input_id = i.parent_input_id
    where m.session_id = ? and m.role = 'user' and not exists
      (select 1 from message_parts p where p.message_id = m.id and p.type = 'compaction')
    order by m.created_event_seq, m.created_at, m.id`).all(sessionId);
  const events = db.query<{
    seq: number; turn_id: string; type: string; usage: string | null; window_tokens: number | null;
    timing: string | null; breakdown: string | null; has_assistant: number;
  }, [string]>(`
    select seq, type, json_extract(payload_json, '$.turnId') as turn_id,
      json_remove(json_extract(payload_json, '$.usage'), '$.raw') as usage,
      json_extract(payload_json, '$.contextWindowTokens') as window_tokens,
      json_extract(payload_json, '$.timing') as timing, json_extract(payload_json, '$.contextBreakdown') as breakdown,
      case when type = 'turn.completed' then exists(select 1 from messages m indexed by messages_turn_idx where m.session_id = events.session_id
        and m.turn_id = json_extract(events.payload_json, '$.turnId') and m.role = 'assistant') end as has_assistant
    from events indexed by events_session_type_seq_idx where session_id = ? and type in ('turn.model_metadata', 'turn.completed')
      and (type = 'turn.model_metadata' or json_extract(payload_json, '$.status') = 'completed')
    order by seq`).all(sessionId);
  const pending = new Map<string, CompletedStep>();
  const completed = new Map<string, CompletedStep>();
  let anchor = 0;
  for (const event of events) {
    while (anchor < anchors.length && anchors[anchor]!.seq <= event.seq) anchor++;
    if (completed.has(event.turn_id)) continue;
    let step = pending.get(event.turn_id) ?? {};
    if (event.type === "turn.model_metadata") {
      // A timed record describes exactly one successful attempt. Earlier retry
      // metadata belongs to a different request, even if the turnId is shared.
      if (event.timing) step = { timing: JSON.parse(event.timing) };
      if (event.window_tokens) step.contextWindowTokens = event.window_tokens;
      if (event.usage) step.usage = { ...step.usage, ...JSON.parse(event.usage) as ModelUsage };
      if (event.breakdown) step.contextBreakdown = JSON.parse(event.breakdown);
      if (!event.timing) {
        pending.set(event.turn_id, step);
        continue;
      }
    } else if (!pending.has(event.turn_id) && !event.has_assistant) {
      continue; // Standalone compaction can complete a turn without a conversation model step.
    }
    const workId = anchors[anchor - 1]?.work_id;
    if (workId) step.workId = workId;
    completed.set(event.turn_id, step);
    pending.delete(event.turn_id);
  }
  const tools = db.query<{ ms: number | null }, [string]>(`select sum(max(0, updated_at - started_at)) as ms
    from tool_calls where session_id = ? and parent_call_id is null and status in ('completed','failed','cancelled','rejected')`).get(sessionId);
  return aggregateSessionUsage([...completed.values()], tools?.ms ?? undefined);
}
