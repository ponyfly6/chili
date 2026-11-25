import type { RuntimeInputOutcome } from "./session-input.js";

export type RuntimeInputNotice =
  | { kind: "process"; processId: string; status: "exited" | "failed" }
  | { kind: "agent"; agentId: string; inputId: string; outcome: RuntimeInputOutcome };

/** Only the runtime can submit these sources. Identity always comes from the source. */
export function runtimeInputNotice(source: string, text: string): RuntimeInputNotice | undefined {
  if (!source.startsWith("notice:")) return undefined;
  const header = text.split("\n", 1)[0]!;
  if (source.startsWith("notice:process:")) {
    const processId = source.slice("notice:process:".length);
    if (!processId || !header.startsWith(`Background process ${processId} (`)) return undefined;
    const match = /\) (exited|failed)(?: with code -?\d+| on signal [A-Z0-9]+)? after \d+ ms\.$/u.exec(header);
    if (match) return { kind: "process", processId, status: match[1] as "exited" | "failed" };
  }
  if (source.startsWith("notice:agent:")) {
    const match = /^notice:agent:([^:]+):([^:]+)$/u.exec(source);
    const outcome = / \((completed|failed|cancelled|interrupted)\)\.$/u.exec(header);
    if (match && outcome && header.endsWith(` finished input ${match[2]} (${outcome[1]}).`)) {
      return { kind: "agent", agentId: match[1]!, inputId: match[2]!, outcome: outcome[1] as RuntimeInputOutcome };
    }
  }
  return undefined;
}

export type RuntimeNoticeSummary =
  | { kind: "process"; processId: string; status: "exited" | "failed"; command?: string; exitCode?: number; signal?: string; durationMs?: number; output?: string; body: string }
  | { kind: "agent"; agentId: string; inputId: string; outcome: RuntimeInputOutcome; agentPath?: string; finalResponse?: string; body: string };

/** Display fields of a runtime-generated notice; the text after its header is the model's context. */
export function runtimeNoticeSummary(notice: RuntimeInputNotice, text: string): RuntimeNoticeSummary {
  const [header = "", ...rest] = text.split("\n");
  const body = rest.join("\n").trim();
  if (notice.kind === "process") {
    const match = /^Background process \S+ \((.*)\) (?:exited|failed)(?: with code (-?\d+)| on signal ([A-Z0-9]+))? after (\d+) ms\.$/u.exec(header);
    const output = body.startsWith("Unread output:\n") ? body.slice("Unread output:\n".length) : undefined;
    return { ...notice, body,
      ...(output ? { output } : {}),
      ...(match?.[1] ? { command: match[1] } : {}),
      ...(match?.[2] !== undefined ? { exitCode: Number(match[2]) } : {}),
      ...(match?.[3] ? { signal: match[3] } : {}),
      ...(match?.[4] !== undefined ? { durationMs: Number(match[4]) } : {}) };
  }
  const path = /^Agent (\S+) finished input /u.exec(header)?.[1];
  const finalResponse = body.startsWith("Final response:\n") ? body.slice("Final response:\n".length).trim() : undefined;
  return { ...notice, body, ...(path ? { agentPath: path } : {}), ...(finalResponse ? { finalResponse } : {}) };
}

export function agentNoticeSource(agentId: string, inputId: string): string {
  return `notice:agent:${agentId}:${inputId}`;
}

export function processNoticeSource(processId: string): string {
  return `notice:process:${processId}`;
}
