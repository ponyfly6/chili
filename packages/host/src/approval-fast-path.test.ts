import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimePermissionProfileId, SessionId, ToolCallId, TurnId } from "@chili/protocol";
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

function fixture(profile: RuntimePermissionProfileId = "auto-review") {
  let revision = 0;
  let contextVersion = 0;
  let contexts = 0;
  let modelCalls = 0;
  let reviewInstructions = DEFAULT_REVIEW_INSTRUCTIONS;
  const gate = createHostExecutionGate({
    settings: () => ({ profile, reviewInstructions, revision }),
    contextForRequest: async () => {
      contexts++;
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
  return { gate, get modelCalls() { return modelCalls; }, get contexts() { return contexts; }, changeContext() { contextVersion++; },
    changeInstructions() { reviewInstructions = "Never read private files."; revision++; } };
}

const sandboxedRequests = (): ToolReviewRequest[] => {
  const { resources: _resources, ...noResources } = workspaceRead;
  return [
    ...["tool_search", "agent_list", "agent_wait", "delegation_status", "request_user_input"].map((toolName) => ({
      ...noResources, toolName, builtin: { staticallyReadOnly: true, resourcePolicy: "internal" as const } })),
    { ...noResources, toolName: "mcp_status", builtin: { staticallyReadOnly: true } },
    { ...noResources, toolName: "code_mode", builtin: { staticallyReadOnly: false, resourcePolicy: "internal" as const } },
    // Agent orchestration stays inside the boundary: children are sandboxed and gated on their own.
    ...["agent_spawn", "agent_send", "agent_resume", "agent_stop", "delegation_set"].map((toolName) => ({
      ...noResources, toolName, risk: "write" as const, builtin: { staticallyReadOnly: false, resourcePolicy: "internal" as const } })),
    ...["activate_skill", "present_file"].map((toolName) => ({ ...noResources, toolName })),
    { ...noResources, toolName: "process", risk: "execute" as const, builtin: { staticallyReadOnly: false, resourcePolicy: "process" as const } },
    // Whole-disk reads are inside the boundary (decision §2); the tool keeps its own path rules.
    ...["read", "read_image", "grep", "glob"].flatMap((toolName) => ["src", "/outside", "../sibling"].map((pattern) => ({
      ...workspaceRead, toolName, resources: { permission: toolName === "read_image" ? "read" : toolName, patterns: [pattern], metadata: {} } }))),
    ...["write", "edit", "apply_patch", "git_apply_patch"].map((toolName) => ({
      ...workspaceRead, toolName, risk: "write" as const, builtin: { staticallyReadOnly: false, resourcePolicy: "filesystem" as const },
      resources: { permission: "edit", patterns: ["src/a.ts", "docs/b.md"], metadata: {} } })),
  ];
};

const escalatingRequests = (): ToolReviewRequest[] => {
  const { resources: _resources, ...noResources } = workspaceRead;
  const { builtin: _builtin, ...untrusted } = workspaceRead;
  const write = { ...workspaceRead, toolName: "write", risk: "write" as const, builtin: { staticallyReadOnly: false, resourcePolicy: "filesystem" as const } };
  return [
    untrusted, noResources, { ...workspaceRead, risk: "write" as const },
    { ...workspaceRead, builtin: { staticallyReadOnly: false } },
    { ...workspaceRead, resources: { permission: "write", patterns: ["src"], metadata: {} } },
    { ...workspaceRead, toolName: "mcp_status" },
    // Wrong metadata for the name, or a built-in not listed as sandboxed, still needs approval.
    ...["mcp_resource_read", "agent_spawn", "delegation_set", "future_builtin"].map((toolName) => ({ ...noResources, toolName })),
    ...["activate_skill", "present_file"].map((toolName) => ({ ...noResources, toolName, risk: "write" as const, builtin: { staticallyReadOnly: false } })),
    // Writes outside the workspace or into Git control files need approval.
    ...[["/outside/file"], ["../sibling"], [".git/config"]].map((patterns) => ({
      ...write, resources: { permission: "write", patterns, metadata: {} } })),
  ];
};

for (const profile of ["auto-review", "request-approval"] as const) {
  test(`${profile}: listed sandboxed built-ins are allowed by policy before any review context or model`, async () => {
    const review = fixture(profile);
    for (const request of sandboxedRequests()) {
      expect({ tool: request.toolName, ...(await review.gate.review(request)) }).toMatchObject({ tool: request.toolName, decision: "allow", source: "policy" });
    }
    expect(review.contexts).toBe(0);
    expect(review.modelCalls).toBe(0);
    for (const request of escalatingRequests()) {
      const result = await review.gate.review(request);
      expect({ tool: request.toolName, ...result }).toMatchObject(profile === "auto-review"
        ? { tool: request.toolName, decision: "deny", source: "model" }
        : { tool: request.toolName, decision: "deny", source: "policy", reason: expect.stringContaining("needs the user's approval") });
    }
    expect(review.modelCalls).toBe(profile === "auto-review" ? escalatingRequests().length : 0);
    // Agent metadata is refused outright: no card, no model.
    const calls = review.modelCalls;
    const write = { ...workspaceRead, toolName: "write", risk: "write" as const, builtin: { staticallyReadOnly: false, resourcePolicy: "filesystem" as const } };
    expect(await review.gate.review({ ...write, resources: { permission: "write", patterns: [".agents/skill.md"], metadata: {} } }))
      .toMatchObject({ decision: "deny", source: "policy", reason: expect.stringContaining("agent metadata") });
    // A nested directory of the same name is ordinary workspace content: written in the sandbox directly, like Bash (round 5 §5).
    expect(await review.gate.review({ ...write, resources: { permission: "write", patterns: ["packages/app/.codex/config"], metadata: {} } }))
      .toMatchObject({ decision: "allow", source: "policy" });
    expect(review.modelCalls).toBe(calls);
  });
}

test("policy permits recheck intent-independent settings, and custom instructions only judge escalations", async () => {
  const review = fixture();
  const first = await review.gate.review(workspaceRead);
  review.changeInstructions();
  await expect(first.assertCurrent!()).rejects.toThrow("settings changed");
  // Custom review instructions no longer send in-sandbox actions to the model (decision §1).
  expect(await review.gate.review(workspaceRead)).toMatchObject({ decision: "allow", source: "policy" });
  expect(review.modelCalls).toBe(0);
  const { builtin: _builtin, ...untrusted } = workspaceRead;
  expect(await review.gate.review(untrusted)).toMatchObject({ decision: "deny", source: "model" });
  expect(review.modelCalls).toBe(1);
});

test("Full Access allows without assessment, context or model", async () => {
  const review = fixture("full-access");
  for (const request of [...sandboxedRequests(), ...escalatingRequests()]) {
    expect(await review.gate.review(request)).toMatchObject({ decision: "allow" });
  }
  expect(review.contexts + review.modelCalls).toBe(0);
});

test("a workspace read is policy while look-alike registrations cannot inherit the built-in classification", async () => {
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
    expect(review.modelCalls).toBe(0);
    // Whole-disk reads are inside the sandbox boundary (decision §2): the outside target is read by policy.
    expect(await read("link")).toMatchObject({ status: "completed", result: { output: "outside content" } });
    expect(review.modelCalls).toBe(0);

    const original = registry.get("read")!;
    const replacement = { ...original };
    registry.register(replacement, { replace: true, source: "builtin" });
    expect(await read("local")).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Model reviewed") } });
    registry.register(original, { replace: true });
    expect(await read("local")).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Model reviewed") } });
    registry.unregister("read");
    registry.replaceContextualSource("mcp", () => [{ ...replacement, inputSchemaSource: "external", isReadOnly: true }]);
    expect(await read("local")).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Model reviewed") } });
    expect(review.modelCalls).toBe(3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("search tools are policy-allowed even when their root is a symlink named like a wildcard", async () => {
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
      await executor.execute({ ...workspaceRead, cwd, toolName, input: { path: "*", pattern: "*" } });
    }
    expect(review.modelCalls).toBe(0);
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
