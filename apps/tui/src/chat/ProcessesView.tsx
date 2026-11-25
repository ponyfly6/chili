import { runtimeSessionAgents, runtimeSessionProcesses, type ChiliRuntimeView } from "@chili/sdk";
import type { RuntimeSessionProcess, SessionId } from "@chili/protocol";
import type { TuiTheme } from "../theme/index.js";
import { formatActivityElapsed } from "./ActivityStatus.js";

export interface ProcessesViewModel {
  summary: string;
  runningProcesses: number;
  processes: ProcessDisplayRow[];
}

export interface ProcessDisplayRow {
  id: string;
  sessionId: SessionId;
  command: string;
  status: RuntimeSessionProcess["status"];
  statusText: string;
  owner: string;
  failed: boolean;
  /** The authority the process tree holds, e.g. "本次 · 可连接 localhost:3000" (design §5.2). */
  lease?: string;
}

/** Background processes of a session and its agents, running ones first. */
export function processesViewModel(input: { runtimeView: ChiliRuntimeView; sessionId?: SessionId; now?: number }): ProcessesViewModel {
  if (!input.sessionId) return { summary: "0 running, 0 total", runningProcesses: 0, processes: [] };
  const owners = new Map<SessionId, string>([[input.sessionId, "this session"]]);
  const pending = [input.sessionId];
  while (pending.length > 0) {
    for (const agent of runtimeSessionAgents(input.runtimeView, pending.shift()!)) {
      if (owners.has(agent.agentId) || agent.lifecycle === "archived") continue;
      owners.set(agent.agentId, `agent ${agent.path}`);
      pending.push(agent.agentId);
    }
  }
  const now = input.now ?? Date.now();
  const processes = [...owners].flatMap(([sessionId, owner]) => runtimeSessionProcesses(input.runtimeView, sessionId)
    .map((process): ProcessDisplayRow & { sortTime: number } => ({
      id: process.processId,
      sessionId,
      command: process.command.split(/[\r\n]/u, 1)[0]!,
      status: process.status,
      statusText: processStatusText(process, now),
      owner,
      failed: process.status === "failed" || (process.status === "exited" && process.exitCode !== undefined && process.exitCode !== 0),
      ...(process.leaseSummary?.label ? { lease: process.leaseSummary.label.replace(/[\u0000-\u001f\u007f]/gu, " ") } : {}),
      sortTime: process.status === "running" ? process.startedAt : process.finishedAt,
    })))
    .sort((left, right) => Number(right.status === "running") - Number(left.status === "running") || right.sortTime - left.sortTime)
    .map(({ sortTime: _sortTime, ...row }) => row);
  const runningProcesses = processes.filter((process) => process.status === "running").length;
  return { summary: `${runningProcesses} running, ${processes.length} total`, runningProcesses, processes };
}

export function processStatusText(process: RuntimeSessionProcess, now: number): string {
  if (process.status === "running") return `running ${formatActivityElapsed(now - process.startedAt)}`;
  const outcome = process.status === "exited"
    ? process.signal ? `exited on ${process.signal}` : process.exitCode !== undefined ? `exited ${process.exitCode}` : "exited"
    : process.status;
  return `${outcome} after ${formatActivityElapsed(process.finishedAt - process.startedAt)}`;
}

export function ProcessesView(props: { model: ProcessesViewModel; theme: TuiTheme }) {
  return (
    <box width="100%" height="100%" flexDirection="column">
      <text fg={props.theme.colors.text.primary} wrapMode="none" truncate>{`Background processes · ${props.model.summary}`}</text>
      <text fg={props.theme.colors.text.muted} wrapMode="none" truncate>{"/processes stop <process-id> · /processes stop all"}</text>
      <box height={1} />
      {props.model.processes.length === 0 ? (
        <text fg={props.theme.colors.text.muted} wrapMode="word">{"No background processes in this session. Chili starts them for dev servers and other long-running commands."}</text>
      ) : props.model.processes.map((process) => (
        <box key={process.id} flexDirection="column">
          <text fg={processColor(process, props.theme)} wrapMode="none" truncate>{`${process.command} · ${process.statusText}`}</text>
          <text fg={props.theme.colors.text.muted} wrapMode="none" truncate>{`${process.id} · ${process.owner}${process.lease ? ` · ${process.lease}` : ""}`}</text>
        </box>
      ))}
    </box>
  );
}

function processColor(process: ProcessDisplayRow, theme: TuiTheme): string {
  if (process.status === "running") return theme.colors.status.info;
  if (process.failed) return theme.colors.status.error;
  return theme.colors.text.primary;
}
