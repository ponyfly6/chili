import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionId, ToolCallId, TurnId } from "@chili/protocol";
import {
  BuiltinToolCatalog, createGlobTool, createGrepTool, createReadFileTool, InMemoryToolRegistry, ToolExecutor,
  type ToolReviewRequest,
} from "@chili/tools";
import { createHostExecutionGate, DEFAULT_REVIEW_INSTRUCTIONS } from "./approval.js";

const workspaceRead: ToolReviewRequest = {
  sessionId: "s" as SessionId, turnId: "t" as TurnId, callId: "c" as ToolCallId,
  cwd: process.cwd(), toolName: "read", toolDescription: "Read file", risk: "read",
  builtin: { staticallyReadOnly: true, resourcePolicy: "filesystem" },
  input: { filePath: "AGENTS.md" }, resources: { permission: "read", patterns: ["AGENTS.md"], metadata: {} },
};

function fixture() {
  let revision = 0;
  let contextVersion = 0;
  let modelCalls = 0;
  let reviewInstructions = DEFAULT_REVIEW_INSTRUCTIONS;
  const gate = createHostExecutionGate({
    settings: () => ({ profile: "auto-review", reviewInstructions, revision }),
    contextForRequest: async () => {
      const version = contextVersion;
      return { evidence: [], assertCurrent: async () => {
        if (version !== contextVersion) throw new Error("Intent changed");
      } };
    },
    model: { async *stream() {
      modelCalls++;
      yield { type: "text_delta", text: '{"decision":"deny","reason":"Model reviewed this call."}' };
      yield { type: "finish", reason: "stop" };
    } },
  });
  return { gate, get modelCalls() { return modelCalls; }, changeContext() { contextVersion++; },
    changeInstructions() { reviewInstructions = "Never read private files."; revision++; } };
}

test("only allowlisted read-only built-ins with the expected canonical resources qualify", async () => {
  const review = fixture();
  const { resources: _resources, ...noResources } = workspaceRead;
  for (const toolName of ["tool_search", "mcp_status", "agent_list", "delegation_status"]) {
    const builtin = toolName === "mcp_status" ? { staticallyReadOnly: true }
      : { staticallyReadOnly: true, resourcePolicy: "internal" as const };
    expect(await review.gate.review({ ...noResources, toolName, builtin })).toMatchObject({ decision: "allow", source: "policy" });
  }
  for (const toolName of ["read", "read_image", "grep", "glob"]) {
    const permission = toolName === "read_image" ? "read" : toolName;
    expect(await review.gate.review({ ...workspaceRead, toolName, resources: { permission, patterns: ["src"], metadata: {} } }))
      .toMatchObject({ decision: "allow", source: "policy" });
  }
  expect(review.modelCalls).toBe(0);
  const { builtin: _builtin, ...untrusted } = workspaceRead;
  for (const request of [
    untrusted, noResources, { ...workspaceRead, risk: "write" as const },
    { ...workspaceRead, builtin: { staticallyReadOnly: false } },
    { ...workspaceRead, resources: { permission: "write", patterns: ["src"], metadata: {} } },
    { ...workspaceRead, resources: { permission: "read", patterns: ["src", "../sibling"], metadata: {} } },
    { ...workspaceRead, resources: { permission: "read", patterns: ["/outside"], metadata: {} } },
    { ...workspaceRead, toolName: "mcp_status" },
    ...["process", "activate_skill", "present_file", "mcp_resource_read", "future_builtin"].map((toolName) => ({ ...noResources, toolName })),
  ]) {
    expect(await review.gate.review(request)).toMatchObject({ decision: "deny", source: "model" });
  }
});

test("policy permits recheck intent and settings, and custom instructions go to the reviewer", async () => {
  const review = fixture();
  const first = await review.gate.review(workspaceRead);
  review.changeContext();
  await expect(first.assertCurrent!()).rejects.toThrow("Intent changed");
  const second = await review.gate.review(workspaceRead);
  review.changeInstructions();
  await expect(second.assertCurrent!()).rejects.toThrow("settings changed");
  expect(review.modelCalls).toBe(0);
  expect(await review.gate.review(workspaceRead)).toMatchObject({ decision: "deny", source: "model" });
});

test("a workspace read alias qualifies, while outside symlinks and same-name replacements cannot inherit its permit", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-fast-path-"));
  try {
    const cwd = join(root, "workspace");
    await mkdir(cwd);
    await writeFile(join(cwd, "local"), "local content");
    await writeFile(join(root, "private"), "outside content");
    await symlink(join(root, "private"), join(cwd, "link"));
    const builtinTools = new BuiltinToolCatalog();
    const registry = new InMemoryToolRegistry();
    builtinTools.register(registry, createReadFileTool());
    const review = fixture();
    const executor = new ToolExecutor({ registry, builtinTools, gate: review.gate, events: { publish: async () => {} } });
    const read = (filePath: string) => executor.execute({ ...workspaceRead, cwd, toolName: "read_file", input: { filePath } });
    expect(await read("local")).toMatchObject({ status: "completed", result: { output: "local content" } });
    // The outside target is readable by the tool, but it never inherits the workspace-read policy permit.
    expect(await read("link")).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Model reviewed") } });
    expect(review.modelCalls).toBe(1);

    const original = registry.get("read")!;
    const replacement = { ...original };
    registry.register(replacement, { replace: true, source: "builtin" });
    expect(await read("local")).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Model reviewed") } });
    registry.register(original, { replace: true });
    expect(await read("local")).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Model reviewed") } });
    registry.unregister("read");
    registry.replaceContextualSource("mcp", () => [{ ...replacement, inputSchemaSource: "external", isReadOnly: true }]);
    expect(await read("local")).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Model reviewed") } });
    expect(review.modelCalls).toBe(4);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("search roots are checked even when a wildcard descriptor alone would be insufficient", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-review-search-"));
  try {
    const cwd = join(root, "workspace");
    await mkdir(cwd);
    await mkdir(join(root, "outside"));
    await symlink(join(root, "outside"), join(cwd, "*"));
    const builtinTools = new BuiltinToolCatalog();
    const registry = new InMemoryToolRegistry();
    builtinTools.register(registry, createGrepTool());
    builtinTools.register(registry, createGlobTool());
    const review = fixture();
    const executor = new ToolExecutor({ registry, builtinTools, gate: review.gate, events: { publish: async () => {} } });
    for (const toolName of ["glob", "grep"]) {
      const result = await executor.execute({ ...workspaceRead, cwd, toolName, input: { path: "*", pattern: "*" } });
      expect(result).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Model reviewed") } });
    }
    expect(review.modelCalls).toBe(2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("built-in registration alone cannot override destructive or conditional tool metadata", async () => {
  for (const declarations of [{ isDestructive: true }, { isReadOnly: false }, { isReadOnly: () => true }]) {
    const builtinTools = new BuiltinToolCatalog();
    const registry = new InMemoryToolRegistry();
    builtinTools.register(registry, { ...createReadFileTool(), ...declarations });
    const review = fixture();
    const executor = new ToolExecutor({ registry, builtinTools, gate: review.gate, events: { publish: async () => {} } });
    expect(await executor.execute(workspaceRead)).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Model reviewed") } });
    expect(review.modelCalls).toBe(1);
  }
});
