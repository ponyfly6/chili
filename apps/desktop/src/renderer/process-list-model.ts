import { escapeApprovalDisplayText, type RuntimeAgentRecord, type RuntimeSessionProcess, type SessionId } from "@chili/protocol";
import { runtimeSessionProcesses, type ChiliRuntimeView } from "@chili/sdk";

/**
 * Background processes of a root conversation and its agents (design §5.2).
 * Each row shows the command, status, start time and — when the runtime
 * reports it — the grant the process tree holds, e.g. 「本次 · 可连接 localhost:3000」.
 */

export interface DesktopProcessRow {
  id: string;
  sessionId: string;
  /** First line of the command, with control and bidi characters escaped. */
  command: string;
  fullCommand: string;
  status: RuntimeSessionProcess["status"];
  statusText: string;
  startedAt: number;
  startedLabel: string;
  owner: string;
  /** Grant summary held by the process tree; absent when the runtime does not report leases. */
  lease?: string;
  failed: boolean;
  running: boolean;
}

export interface DesktopProcessList {
  rows: DesktopProcessRow[];
  running: number;
}

const LEASE_SCOPE_LABELS: Record<string, string> = {
  once: "本次",
  allow_once: "本次",
  session: "本会话",
  allow_session: "本会话",
  user: "人工批准",
  model: "模型批准",
  classifier: "分类器放行",
  policy: "策略放行",
  correction: "纠正放行",
};

export function processList(input: {
  runtime: ChiliRuntimeView;
  rootSessionId: string;
  agents?: readonly Pick<RuntimeAgentRecord, "agentId" | "path" | "name">[];
  now?: number;
}): DesktopProcessList {
  const owners = new Map<string, string>([[input.rootSessionId, "当前会话"]]);
  for (const agent of input.agents ?? []) {
    if (!owners.has(agent.agentId)) owners.set(agent.agentId, `子 Agent ${escapeApprovalDisplayText(agent.name || agent.path)}`);
  }
  const now = input.now ?? Date.now();
  const rows = [...owners].flatMap(([sessionId, owner]) => runtimeSessionProcesses(input.runtime, sessionId as SessionId)
    .map((process): DesktopProcessRow => {
      const fullCommand = escapeApprovalDisplayText(process.command);
      const lease = processLeaseSummary(process);
      return {
        id: process.processId,
        sessionId,
        command: fullCommand.split("\n", 1)[0] ?? fullCommand,
        fullCommand,
        status: process.status,
        statusText: processStatusText(process, now),
        startedAt: process.startedAt,
        startedLabel: formatClock(process.startedAt),
        owner,
        ...(lease ? { lease } : {}),
        failed: process.status === "failed" || (process.status === "exited" && process.exitCode !== undefined && process.exitCode !== 0),
        running: process.status === "running",
      };
    }))
    .sort((left, right) => Number(right.running) - Number(left.running) || right.startedAt - left.startedAt);
  return { rows, running: rows.filter((row) => row.running).length };
}

export function processStatusText(process: RuntimeSessionProcess, now: number): string {
  if (process.status === "running") return `运行中 · ${formatDuration(now - process.startedAt)}`;
  const elapsed = formatDuration(process.finishedAt - process.startedAt);
  if (process.status === "stopped") return `已停止 · 运行了 ${elapsed}`;
  if (process.status === "failed") return `启动失败 · ${elapsed}`;
  if (process.signal) return `已退出（信号 ${process.signal}）· 运行了 ${elapsed}`;
  if (process.exitCode !== undefined && process.exitCode !== 0) return `已退出（代码 ${process.exitCode}）· 运行了 ${elapsed}`;
  return `已完成 · 运行了 ${elapsed}`;
}

/**
 * The lease summary is added to process events by the runtime (design §5.2);
 * accept a ready-made label or a `{ scope, grants }` record and ignore anything else.
 */
export function processLeaseSummary(process: object): string | undefined {
  const summary = (process as { leaseSummary?: unknown }).leaseSummary;
  if (typeof summary === "string") return summary.trim() ? escapeApprovalDisplayText(summary.trim()) : undefined;
  if (!summary || typeof summary !== "object") return undefined;
  const record = summary as { label?: unknown; scope?: unknown; source?: unknown; grants?: unknown };
  if (typeof record.label === "string" && record.label.trim()) return escapeApprovalDisplayText(record.label.trim());
  const scopeKey = typeof record.scope === "string" ? record.scope : typeof record.source === "string" ? record.source : undefined;
  const scope = scopeKey ? LEASE_SCOPE_LABELS[scopeKey] ?? scopeKey : undefined;
  const grants = Array.isArray(record.grants)
    ? record.grants.flatMap((grant) => typeof grant === "string" ? [grant]
      : grant && typeof grant === "object" && typeof (grant as { label?: unknown }).label === "string" ? [(grant as { label: string }).label] : [])
    : [];
  const parts = [scope, grants.length ? grants.join("、") : undefined].filter((part): part is string => Boolean(part));
  return parts.length ? escapeApprovalDisplayText(parts.join(" · ")) : undefined;
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export function formatClock(ms: number): string {
  const date = new Date(ms);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
}
