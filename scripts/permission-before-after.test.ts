import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ModelStreamEvent, ModelStreamInput } from "../packages/core/src/index.js";
import type { SessionId, TurnId } from "../packages/protocol/src/index.js";
import { scriptedModel, toolFailure } from "./permission-before-after.js";

async function collect(stream: AsyncIterable<ModelStreamEvent>) {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

test("review adds one timed allow decision without consuming a scripted task step", async () => {
  const metrics = { modelReviews: 0, approvalMs: 0 };
  const model = scriptedModel([{ tool: "read", label: "read", input: { filePath: "note.txt" } }], metrics);
  const input: ModelStreamInput = {
    sessionId: "session_compare" as SessionId, turnId: "turn_compare" as TurnId, messages: [], tools: [], system: [],
  };
  const review = await collect(model.stream({ ...input, purpose: "review" }));
  expect(review).toEqual([
    { type: "text_delta", text: JSON.stringify({ decision: "allow", reason: "compare" }) },
    { type: "finish", reason: "stop" },
  ]);
  expect(metrics.modelReviews).toBe(1);
  expect(metrics.approvalMs).toBeGreaterThanOrEqual(295);
  expect(await collect(model.stream(input))).toEqual([
    { type: "tool_call", name: "read", input: { filePath: "note.txt" } },
    { type: "finish", reason: "tool_use" },
  ]);
  expect(metrics.modelReviews).toBe(1);
});

test("a successful tool envelope preserves command failure and sandbox evidence", () => {
  expect(toolFailure({ output: "", structuredData: { exitCode: 1, stderr: "operation not permitted",
    denial: { kind: "filesystem", hint: "read-only target" } } })).toBe("filesystem: read-only target\nexit 1\noperation not permitted");
  expect(toolFailure({ output: "", executionContext: { timedOut: true, signal: "SIGTERM", exitCode: null } }))
    .toContain("timed out\nsignal SIGTERM");
  expect(toolFailure({ output: "", error: "approval denied" })).toBe("approval denied");
  expect(toolFailure({ output: "ok", structuredData: { exitCode: 0 } })).toBeUndefined();
});

test("the CLI counts actual calls and their final outcomes in distinct Host sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chili-compare-test-"));
  try {
    const output = join(dir, "report.json");
    const repo = resolve(import.meta.dirname, "..");
    const proc = Bun.spawn([process.execPath, "run", join(repo, "scripts/permission-before-after.ts"),
      "--repo", repo, "--json", output], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const [code, table, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, stderr).toBe(0);
    const { tasks } = await Bun.file(output).json() as { tasks: {
      profile: string; category: string; sessionId: string; toolCalls: number; modelReviews: number; humanApprovals: number;
      steps: { status: string; reason?: string }[];
    }[] };
    expect(new Set(tasks.map(t => t.sessionId)).size).toBe(12);
    for (const profile of ["auto-review", "request-approval"]) {
      const rows = tasks.filter(t => t.profile === profile);
      expect(rows.map(t => t.category)).toEqual(["read", "edit", "git", "offline", "network", "mcp"]);
      const edit = rows.find(t => t.category === "edit")!;
      expect(edit.steps.map(s => s.status)).toEqual(["ok", "ok", "ok"]);
      expect(table).toContain(`| ${profile} | edit | 3 | 0 | 0 |`);
      for (const row of rows) {
        expect(row.toolCalls).toBe(row.steps.filter(s => s.status !== "not_run").length);
        for (const step of row.steps.filter(s => s.status !== "ok")) expect(step.reason).toBeTruthy();
      }
      const network = rows.find(t => t.category === "network")!;
      if (network.steps[0]?.status === "ok") {
        expect(network.modelReviews).toBe(profile === "auto-review" ? 1 : 0);
        expect(network.humanApprovals).toBe(profile === "request-approval" ? 1 : 0);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
