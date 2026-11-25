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

export function agentNoticeSource(agentId: string, inputId: string): string {
  return `notice:agent:${agentId}:${inputId}`;
}

export function processNoticeSource(processId: string): string {
  return `notice:process:${processId}`;
}
