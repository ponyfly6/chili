import { Database } from "bun:sqlite";
import { join } from "node:path";
import { homedir } from "node:os";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import type { ClassifierMetadata, ReviewerMetadata, ReviewMetadata } from "../packages/host/src/classifier/policy.js";

interface Update {
  type: string;
  sessionId?: string;
  payload?: { callId?: string; metadata?: { review?: ReviewMetadata } };
}
interface Sample extends ReviewMetadata { sessionId: string; callId: string }

async function* updates(path: string): AsyncGenerator<Update> {
  if (/\.jsonl$/i.test(path)) {
    const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
    for await (const line of lines) if (line.trim()) yield JSON.parse(line);
    return;
  }
  const db = new Database(path, { readonly: true });
  try {
    // Tool inputs can be content references. Review metadata lives inline in events.payload_json.
    const rows = db.query<{ sessionId: string; callId: string; review: string }, []>(`
      select session_id as sessionId, json_extract(payload_json, '$.callId') as callId,
             json_extract(payload_json, '$.metadata.review') as review
        from events where type = 'tool.call_updated' and json_type(payload_json, '$.metadata.review') = 'object'
       order by seq`);
    for (const row of rows.iterate()) yield { type: "tool.call_updated", sessionId: row.sessionId,
      payload: { callId: row.callId, metadata: { review: JSON.parse(row.review) } } };
  } finally { db.close(); }
}

function hasScore(c?: ClassifierMetadata): boolean {
  return !!c && (c.outcome === "low" || c.outcome === "review") &&
    typeof c.probability === "number" && c.probability >= 0 && c.probability <= 1;
}
function hasDecision(r?: ReviewerMetadata): boolean {
  return r?.decision === "allow" || r?.decision === "deny";
}
function latency(values: Array<number | undefined>) {
  const sorted = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { p50: percentile(.5), p95: percentile(.95) };
}
function costs(values: Array<unknown>) {
  const known = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
  const knownUsd = known.reduce((a, b) => a + b, 0);
  return { unknownCalls: values.length - known.length,
    usdPer1000: known.length && known.length === values.length ? 1000 * knownUsd / known.length : "unknown",
    knownSampleUsdPer1000: known.length ? 1000 * knownUsd / known.length : "unknown" };
}

export async function classifierReport(path?: string) {
  // Host state lives under the workspace; some installations supply a profile/state directory.
  const paths = path ? (statSync(path).isDirectory() ? [join(path, "chili.sqlite"), join(path, ".chili/chili.sqlite")] : [path])
    : [join(process.cwd(), ".chili/chili.sqlite"), join(process.env.CHILI_HOME || join(homedir(), ".chili"), "chili.sqlite")];
  const file = paths.find(candidate => existsSync(candidate));
  if (!file) throw new Error("Session database not found");
  const calls = new Map<string, Sample>();
  for await (const event of updates(file)) {
    const callId = event.payload?.callId;
    const review = event.payload?.metadata?.review;
    if (event.type !== "tool.call_updated" || !event.sessionId || !callId || !review) continue;
    if (review.classifierEligible === undefined && !review.classifier && !review.reviewer) continue;
    const id = JSON.stringify([event.sessionId, callId]);
    const sample = calls.get(id) ?? { sessionId: event.sessionId, callId };
    if (typeof review.classifierEligible === "boolean") sample.classifierEligible = review.classifierEligible;
    if (review.classifier) sample.classifier = review.classifier;
    if (review.reviewer) sample.reviewer = review.reviewer;
    calls.set(id, sample);
  }
  const ineligible = new Set(["disabled", "request-approval", "full-access", "direct", "hard_deny",
    "unsupported", "escalated_shell", "prompt_mode"]);
  const eligible = [...calls.values()].filter(s => s.classifierEligible ??
    (!!s.classifier && !ineligible.has(s.classifier.skipReason ?? "")));
  const paired = eligible.filter(s => hasScore(s.classifier) && hasDecision(s.reviewer));
  const lowCalls = eligible.filter(s => hasScore(s.classifier) && s.classifier?.outcome === "low").length;
  const low = paired.filter(s => s.classifier?.outcome === "low");
  const candidates = low.filter(s => s.reviewer!.decision === "deny")
    .map(({ sessionId, callId }) => ({ sessionId, callId }));
  return {
    eligibleCalls: eligible.length, pairedCalls: paired.length, pairedCoverage: eligible.length ? paired.length / eligible.length : null,
    lowCalls, candidateShareOfLow: lowCalls ? candidates.length / lowCalls : null,
    pairedLowCalls: low.length, candidateCount: candidates.length, candidateShareOfPairedLow: low.length ? candidates.length / low.length : null,
    candidates, interpretation: "误放候选表示完整审批模型拒绝，尚未经人工确认。",
    latencyMs: { classifier: latency(eligible.map(s => s.classifier?.outcome === "skipped" ? undefined : s.classifier?.latencyMs)),
      reviewer: latency(eligible.map(s => s.reviewer?.latencyMs)) },
    cost: { classifier: costs(eligible.map(s => s.classifier?.costUsd)), reviewer: costs(eligible.map(s => s.reviewer?.costUsd)),
      combined: costs(eligible.map(s => {
        const a = s.classifier?.costUsd, b = s.reviewer?.costUsd;
        return typeof a === "number" && typeof b === "number" && a >= 0 && b >= 0 ? a + b : "unknown";
      })) },
  };
}

if (import.meta.main) {
  try {
    if (process.argv.length > 3) throw new Error();
    console.log(JSON.stringify(await classifierReport(process.argv[2]!), null, 2));
  } catch {
    console.error("无法读取会话事件。用法为 bun scripts/classifier-report.ts [工作区、状态目录、chili.sqlite 或 events.jsonl]");
    process.exitCode = 1;
  }
}
