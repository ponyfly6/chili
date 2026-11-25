import type { MessageId, MessageRole, RuntimeEvent, SessionId, UserInputQuestion } from "@chili/protocol";
import type { SqliteEventStore } from "@chili/store";
import { ClassifierEvidence, type EvidenceEvent, type EvidenceSource, type Json } from "./evidence.js";
import type { ClassifierCredential } from "./credentials.js";

const evidenceTypes = [
  "session.created", "session.input_queue_changed", "session.delegation_changed", "session.identity_bound",
  "session.permission_mode_changed", "session.model_changed", "session.archived",
  "message.created", "message.part_added", "message.part_committed", "message.part_delta",
  "user_input.requested", "user_input.resolved", "approval.requested", "approval.resolved",
  "tool.call_started", "tool.call_updated", "tool.call_finished",
] as const;

export class StoreEvidence {
  readonly journal: ClassifierEvidence;
  private afterSeq = 0;
  private readonly roles = new Map<MessageId, MessageRole>();
  private readonly textParts = new Set<string>();
  private readonly approvals = new Map<string, Extract<RuntimeEvent, { type: "approval.requested" }>["payload"]>();
  private readonly questions = new Map<string, UserInputQuestion[]>();
  private readonly pendingInput = new Map<SessionId, boolean>();
  private complete = true;
  humanVersion = 0;
  delegationVersion = 0;
  authorizationVersion = 0;

  constructor(private readonly store: SqliteEventStore, private readonly lineage: readonly SessionId[],
    instructions: string, credential: ClassifierCredential | undefined) {
    this.journal = new ClassifierEvidence(lineage[0]!, instructions, 200_000, credential, JSON.stringify(lineage));
  }

  get coverage() { return { complete: this.complete && ![...this.pendingInput.values()].includes(true) }; }

  /** SQLite's ordered iterator is a single read snapshot. No await can interleave cursor advances. */
  sync(): boolean {
    if (!this.complete) return false;
    // On cold start catch up incrementally so a long transcript cannot monopolize Host dispatch.
    let rows = 0;
    let bytes = 0;
    try {
      for (const { seq, event } of this.store.sequencedEvents(this.lineage, evidenceTypes, this.afterSeq, 200_000)) {
        bytes += Buffer.byteLength(JSON.stringify(event.payload));
        if (++rows > 512 || bytes > 1_000_000) return false;
        this.project(seq, event);
        this.afterSeq = seq;
        if (!this.complete) break;
      }
    } catch { this.complete = false; }
    return this.coverage.complete;
  }

  private project(seq: number, event: RuntimeEvent): void {
    const sessionId = event.sessionId!;
    const append = (source: EvidenceSource, body: unknown, ids?: Pick<EvidenceEvent, "messageId" | "partId" | "repositoryExpansion">) =>
      this.journal.append([{ seq, source, ...ids, content: { sessionId, body } as Json }]);
    switch (event.type) {
      case "session.created":
        if (event.payload.agent) {
          this.delegationVersion = seq;
          append("delegation", event.payload.agent);
        }
        return;
      case "session.delegation_changed":
        this.delegationVersion = seq;
        append("delegation", event.payload.policy);
        return;
      case "session.permission_mode_changed":
      case "session.model_changed":
      case "session.identity_bound":
      case "session.archived":
        this.authorizationVersion = seq;
        return;
      case "session.input_queue_changed":
        this.humanVersion = seq;
        this.pendingInput.set(sessionId, event.payload.items.some(item => !item.notice &&
          (item.state === "pending" || (item.state === "claimed" && !item.messageId))));
        return;
      case "message.created":
        this.roles.set(event.payload.messageId, event.payload.role);
        if (event.payload.role === "user") this.humanVersion = seq;
        return;
      case "message.part_delta":
        // Older streams store text deltas separately. Reasoning parts never enter evidence.
        if (event.payload.field === "text" && this.textParts.has(event.payload.partId)) {
          if (this.roles.get(event.payload.messageId) === "assistant") {
            append("assistant", { delta: event.payload.delta }, { messageId: event.payload.messageId, partId: event.payload.partId });
          } else this.complete = false;
        }
        return;
      case "user_input.requested":
        this.questions.set(JSON.stringify([sessionId, event.payload.inputId]), event.payload.questions);
        return;
      case "user_input.resolved": {
        this.humanVersion = seq;
        const id = JSON.stringify([sessionId, event.payload.inputId]);
        const questions = this.questions.get(id);
        if (!questions) { this.complete = false; return; }
        append("human_answer", { questions, answers: event.payload.answers });
        this.questions.delete(id);
        return;
      }
      case "approval.requested":
        this.approvals.set(event.payload.approvalId, event.payload);
        return;
      case "approval.resolved":
        this.authorizationVersion = seq;
        append("approval", { request: this.approvals.get(event.payload.approvalId) ?? null, resolution: event.payload });
        this.approvals.delete(event.payload.approvalId);
        return;
      case "tool.call_started":
        append("assistant", event.payload);
        return;
      case "tool.call_finished":
        append("tool", event.payload);
        return;
      case "tool.call_updated": {
        const review = event.payload.metadata?.review as { decision?: string; source?: string; reason?: string } | undefined;
        if (review?.decision === "allow" || review?.decision === "deny") {
          append("approval", { callId: event.payload.callId, review });
        }
        return;
      }
      case "message.part_added":
      case "message.part_committed": {
        const { messageId, part } = event.payload;
        const role = this.roles.get(messageId);
        if (!role || part.messageId !== messageId || part.sessionId !== sessionId) { this.complete = false; return; }
        if (role === "system" || part.type === "reasoning") return;
        const ids = { messageId, partId: part.id };
        if (part.type === "text") this.textParts.add(part.id);
        if (role === "user") this.humanVersion = seq;
        if (part.type === "image" || part.type === "artifact" || (part.type === "tool_result" &&
          (part.artifactIds?.length || part.content?.some(item => item.type === "image")))) {
          this.complete = false;
          return;
        }
        if (part.type === "text" && role === "user") {
          const source = this.store.sessionInputForMessage(sessionId, messageId)?.source;
          if (part.synthetic || source?.startsWith("notice:")) { append("repository", part.text, ids); return; }
          if (!source) { this.complete = false; return; }
          if (sessionId !== this.lineage[0] || source.startsWith("agent:")) {
            append("delegation", { source, text: part.text }, ids);
          } else {
            // A prompt command's expansion is repository content, not the user's words.
            append("human_user", part.displayText ?? part.text, { ...ids,
              ...(part.displayText !== undefined && part.displayText !== part.text && { repositoryExpansion: part.text }) });
          }
        } else append(part.type === "tool_result" || role === "tool" ? "tool" : "assistant", part, ids);
      }
    }
  }
}
