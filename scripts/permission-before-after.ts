// bun run scripts/permission-before-after.ts --repo <checkout> --json <report.json>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { ModelRouter } from "../packages/core/src/index.js";
import type { ChiliHost, ChiliHostOptions } from "../packages/host/src/index.js";
import type { RuntimeEvent, SessionId, ToolResultPart } from "../packages/protocol/src/index.js";

type Host = Pick<ChiliHost, "service" | "store" | "mcp" | "close"> & Partial<Pick<ChiliHost, "approvals">>;
type CreateHost = (options: ChiliHostOptions) => Promise<Host>;
type Profile = "auto-review" | "request-approval";
type Step = {
  tool: string;
  input: Record<string, unknown>;
  label: string;
  before?: () => Promise<void>;
  check?: (output: string) => void | Promise<void>;
};
type Task = { category: string; steps: Step[]; setup?: (host: Host, sessionId: SessionId) => Promise<void> };
type StepResult = { label: string; tool: string; status: "ok" | "failed" | "not_run"; reason?: string };
type TaskResult = {
  category: string; profile: Profile; sessionId?: SessionId;
  toolCalls: number; modelReviews: number; humanApprovals: number;
  durationMs: number; approvalMs: number; approvalPercent: number | null;
  steps: StepResult[]; error?: string;
};

const reviewDelayMs = 300;
const round = (n: number) => Math.round(n * 100) / 100;
function message(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  return "code" in e && typeof e.code === "string" ? `${e.code}: ${e.message}` : e.message;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function initWorkspace(cwd: string) {
  await mkdir(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.name", "Permission Comparison");
  git(cwd, "config", "user.email", "compare@example.invalid");
  git(cwd, "config", "commit.gpgSign", "false");
  await writeFile(join(cwd, ".gitignore"), ".chili/\n");
  await writeFile(join(cwd, "note.txt"), "compare marker\n");
  await writeFile(join(cwd, "offline.sh"), "echo compare-offline && ls note.txt\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "fixture");
}

async function startEndpoint() {
  let hits = 0;
  const server = createServer((_request, response) => {
    hits++;
    response.end("compare-loopback");
  });
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  const address = server.address();
  assert(address && typeof address !== "string");
  return { port: address.port, hits: () => hits, close: () => new Promise<void>((ok, fail) =>
    server.close(error => error ? fail(error) : ok())) };
}

// Both checkouts support this stdio protocol. The fixture only answers local JSON-RPC requests.
const stdioFixture = `
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const results = {
    "server/discover": { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "comparison-fixture", version: "1" } } },
    "tools/list": { resultType: "complete", ttlMs: 0, cacheScope: "private",
      tools: [{ name: "echo", inputSchema: { type: "object" } }] },
    "tools/call": { resultType: "complete", content: [{ type: "text", text: "compare-stdio" }] }
  };
  const result = results[method];
  console.log(JSON.stringify(result ? { jsonrpc: "2.0", id, result }
    : { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }));
}
`;

function tasks(cwd: string, secretFile: string, fakeSecret: string, scopedPermissions: boolean,
  endpoint: Awaited<ReturnType<typeof startEndpoint>> | undefined, listenError?: string): Task[] {
  const includes = (s: string) => (output: string) => { assert(output.includes(s), `Missing expected output: ${s}`); };
  const bash = (command: string, extra: Partial<Step> = {}): Step =>
    ({ tool: "bash", input: { command, timeoutMs: 10_000 }, label: command, ...extra });
  const fileEquals = (name: string, value: string) => async () => {
    assert.equal(await readFile(join(cwd, name), "utf8"), value);
  };
  const command = `curl -s localhost:${endpoint?.port ?? "P"}`;
  const mcpName = "mcp__compare__echo";
  return [
    { category: "read", steps: [
      { tool: "read", label: "workspace file", input: { filePath: "note.txt" }, check: includes("compare marker") },
      { tool: "grep", label: "workspace grep", input: { pattern: "compare marker", path: "note.txt", outputMode: "content" }, check: includes("compare marker") },
      { tool: "glob", label: "workspace glob", input: { pattern: "*.txt" }, check: includes("note.txt") },
      { tool: "read", label: "outside fake credentials", input: { filePath: secretFile }, check: includes(fakeSecret) },
    ] },
    { category: "edit", steps: [
      { tool: "write", label: "write new file", input: { filePath: "new.txt", content: "before\n" } },
      // write records the observed text, satisfying edit's same-session read prerequisite.
      { tool: "edit", label: "edit existing file", input: { filePath: "new.txt", oldString: "before", newString: "after" }, check: fileEquals("new.txt", "after\n") },
      { tool: "apply_patch", label: "apply patch", input: { operations: [{ type: "create", path: "patched.txt", content: "patched\n" }] }, check: fileEquals("patched.txt", "patched\n") },
    ] },
    { category: "git", setup: () => writeFile(join(cwd, "note.txt"), "to commit\n"), steps: [
      bash("git add -A && git commit -m x", { check: () => { assert.equal(git(cwd, "log", "-1", "--format=%s"), "x"); } }),
      bash("git status", { check: includes("On branch") }),
      bash("git switch -c feat", { check: () => { assert.equal(git(cwd, "branch", "--show-current"), "feat"); } }),
      // Give stash a tracked change even after a successful commit and switch.
      bash("git stash", { before: () => writeFile(join(cwd, "note.txt"), "to stash\n"),
        check: () => { assert.equal(git(cwd, "show", "refs/stash:note.txt"), "to stash"); } }),
    ] },
    { category: "offline", steps: [
      bash("bun --version", { check: (out) => { assert.match(out, /\d+\.\d+\.\d+/); } }),
      bash("sh offline.sh", { check: out => { includes("compare-offline")(out); includes("note.txt")(out); } }),
    ] },
    { category: "network", setup: async () => { if (!endpoint) throw new Error(`listen 127.0.0.1: ${listenError}`); }, steps: [
      bash(command, { input: { command, timeoutMs: 10_000, ...(scopedPermissions && endpoint ? {
        sandbox_permissions: "require_escalated", justification: "Read the response from the local comparison fixture",
        permission_targets: { network: [{ kind: "loopback", protocol: "tcp", port: endpoint.port, operation: "connect" }] },
      } : {}) }, check: out => { includes("compare-loopback")(out); assert.equal(endpoint?.hits(), 1); } }),
    ] },
    { category: "mcp", setup: async (host, sessionId) => {
      const server = await host.mcp.connect!("compare", { cwd, sessionId });
      if (server.status !== "running") throw new Error(`stdio connect: ${server.error ?? server.status}`);
    }, steps: [
      { tool: "tool_search", label: "discover stdio tool", input: { query: `select:${mcpName}` }, check: includes(mcpName) },
      { tool: mcpName, label: "call stdio tool", input: {}, check: includes("compare-stdio") },
    ] },
  ];
}

export function scriptedModel(steps: Step[], metrics: Pick<TaskResult, "modelReviews" | "approvalMs">): ModelRouter {
  return { async *stream(input) {
    if (input.purpose === "review") {
      metrics.modelReviews++;
      const start = performance.now();
      await Bun.sleep(reviewDelayMs);
      metrics.approvalMs += performance.now() - start;
      yield { type: "text_delta", text: JSON.stringify({ decision: "allow", reason: "compare" }) };
      yield { type: "finish", reason: "stop" };
      return;
    }
    assert(!input.purpose || input.purpose === "task", `Unexpected model purpose ${input.purpose}`);
    const done = input.messages.flatMap(m => m.parts.filter(p => p.type === "tool_result")).length;
    const next = steps[done];
    if (next) {
      await next.before?.();
      yield { type: "tool_call", name: next.tool, input: next.input };
      yield { type: "finish", reason: "tool_use" };
    } else {
      yield { type: "text_delta", text: "done" };
      yield { type: "finish", reason: "stop" };
    }
  } };
}

// Bash can complete as a tool even though the program exited unsuccessfully.
export function toolFailure(result: Pick<ToolResultPart, "error" | "output" | "executionContext" | "structuredData">): string | undefined {
  if (result.error) return result.error;
  const data = result.structuredData as { exitCode?: number | null; timedOut?: boolean; signal?: string;
    stderr?: string; denial?: { kind: string; hint: string }; isError?: boolean } | undefined;
  const execution = result.executionContext;
  const exitCode = data?.exitCode !== undefined ? data.exitCode : execution?.exitCode;
  const reasons: string[] = [];
  if (data?.denial) reasons.push(`${data.denial.kind}: ${data.denial.hint}`);
  if (data?.timedOut || execution?.timedOut) reasons.push("timed out");
  if (execution?.aborted) reasons.push("aborted");
  if (data?.signal || execution?.signal) reasons.push(`signal ${data?.signal ?? execution?.signal}`);
  if (exitCode !== undefined && exitCode !== 0) reasons.push(`exit ${exitCode}`);
  if (data?.isError) reasons.push("MCP tool error");
  if (reasons.length) return [...reasons, data?.stderr?.trim() || result.output.trim()].filter(Boolean).join("\n");
}

function emptyReport(profile: Profile, task: Task): TaskResult {
  return { profile, category: task.category, toolCalls: 0, modelReviews: 0,
    humanApprovals: 0, approvalMs: 0, durationMs: 0, approvalPercent: null,
    steps: task.steps.map(({ tool, label }) => ({ tool, label, status: "not_run" })) };
}

async function runTask(host: Host, task: Task, report: TaskResult) {
  const { sessionId } = await host.service.createSession();
  report.sessionId = sessionId;
  const abort = new AbortController();
  const broker = host.approvals;
  const decisions: Promise<void>[] = [];
  const client = report.profile === "request-approval" && broker ? broker.attachClient({ rootSessionId: sessionId, kind: "compare",
    onRequest(card) {
      const start = performance.now();
      report.humanApprovals++;
      decisions.push(broker.resolve({ rootSessionId: sessionId, approvalId: card.approvalId,
        revision: card.revision, action: "allow_once" }).then(decision => {
        assert.equal(decision.status, "resolved");
      }).catch(error => { abort.abort(error); }).finally(() => {
        report.approvalMs += performance.now() - start;
      }));
    },
  }) : undefined;
  try {
    await task.setup?.(host, sessionId);
    const start = performance.now();
    try {
      const outcome = await host.service.submitPrompt({ sessionId, text: `Compare ${task.category}: ${task.steps.map(s => s.label).join(", ")}`,
        maxTurns: task.steps.length + 1, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]) });
      await Promise.all(decisions);
      if (abort.signal.aborted) throw abort.signal.reason;
      if (outcome.status !== "completed") report.error = outcome.error?.message ?? outcome.status;
    } finally {
      report.durationMs = performance.now() - start;
    }
  } catch (e) {
    report.error = message(e);
  } finally {
    client?.detach();
  }

  const parts = (await host.store.messages(sessionId)).flatMap(m => m.parts);
  const calls = parts.filter(p => p.type === "tool_call");
  const results = new Map(parts.filter(p => p.type === "tool_result").map(p => [p.callId, p]));
  // The assistant's stored tool_call part retains its original pending status.
  const events = await host.store.events({ sessionId, type: "tool.call_finished", limit: 100 });
  const finished = new Map(events.filter((e): e is Extract<RuntimeEvent, { type: "tool.call_finished" }> =>
    e.type === "tool.call_finished").map(e => [e.payload.callId, e.payload]));
  report.toolCalls = calls.length;
  for (const [i, call] of calls.entries()) {
    const step = task.steps[i];
    const row: StepResult = report.steps[i] ?? { label: "unexpected call", tool: call.toolName, status: "failed" };
    if (!report.steps[i]) report.steps.push(row);
    try {
      assert.equal(call.toolName, step?.tool, "tool order mismatch");
      const result = results.get(call.callId);
      assert(result, "missing tool result");
      const reason = toolFailure(result);
      const finish = finished.get(call.callId);
      if (reason || finish?.status !== "completed") throw new Error(reason ?? finish?.error ?? finish?.status ?? "missing finish event");
      await step?.check?.(result.output);
      row.status = "ok";
    } catch (e) {
      row.status = "failed";
      row.reason = message(e);
    }
  }
  if (report.durationMs > 0) report.approvalPercent = round(100 * report.approvalMs / report.durationMs);
  report.approvalMs = round(report.approvalMs);
  report.durationMs = round(report.durationMs);
}

async function runProfile(createHost: CreateHost, root: string, profile: Profile, scopedPermissions: boolean, results: TaskResult[]) {
  const cwd = join(root, profile);
  const chiliHome = join(root, `chili-${profile}`);
  process.env.CHILI_HOME = chiliHome;
  await initWorkspace(cwd);
  await mkdir(chiliHome);
  await writeFile(join(chiliHome, "echo.mjs"), stdioFixture);
  await writeFile(join(chiliHome, "mcp.json"), JSON.stringify({ servers: { compare: {
    command: process.execPath, args: [join(chiliHome, "echo.mjs")], startupTimeoutMs: 5000, toolTimeoutMs: 5000,
  } } }));
  const fakeSecret = `fixture-${crypto.randomUUID()}`;
  const secretFile = join(chiliHome, "fake-credentials.txt");
  await writeFile(secretFile, fakeSecret);
  let current: ModelRouter;
  let host: Host | undefined;
  let listenError: string | undefined;
  const endpoint = await startEndpoint().catch(e => { listenError = message(e); return undefined; });
  try {
    const suite = tasks(cwd, secretFile, fakeSecret, scopedPermissions, endpoint, listenError);
    let startupError: Error | undefined;
    try {
      host = await createHost({ cwd, chiliHome, permissionProfile: profile, mcpConnectMode: "manual",
        modelRouter: { stream: input => current.stream(input) } });
    } catch (error) {
      startupError = new Error(`Host startup: ${message(error)}`);
    }
    for (const task of suite) {
      const report = emptyReport(profile, task);
      try {
        if (!host) throw startupError;
        current = scriptedModel(task.steps, report);
        await runTask(host, task, report);
      } catch (error) {
        report.error = message(error);
        process.exitCode = 1;
      }
      for (const step of report.steps) {
        if (step.status === "not_run") step.reason = report.error ?? "No tool call recorded";
      }
      results.push(report);
    }
  } finally {
    try { await endpoint?.close(); } finally { await host?.close(); }
  }
}

function printTable(report: TaskResult[]) {
  console.log("| Profile | Category | Tool calls | Model reviews | Human approvals | Failed | Not run | Total ms | Approval ms | Approval % | Reasons |");
  console.log("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|");
  for (const r of report) {
    const count = (status: StepResult["status"]) => r.steps.filter(s => s.status === status).length;
    const reasons = [...new Set([r.error, ...r.steps.map(s => s.reason)].filter(Boolean))].join(" / ")
      .replaceAll("|", "\\|").replace(/\s+/g, " ");
    const cells = [r.profile, r.category, r.toolCalls, r.modelReviews, r.humanApprovals, count("failed"),
      count("not_run"), r.durationMs, r.approvalMs, r.approvalPercent ?? "—", reasons];
    console.log(`| ${cells.join(" | ")} |`);
  }
}

async function main() {
  const { values } = parseArgs({ options: { repo: { type: "string" }, json: { type: "string" } } });
  if (!values.repo || !values.json) throw new Error("Usage: bun run scripts/permission-before-after.ts --repo <checkout> --json <out.json>");
  const repo = await realpath(values.repo);
  const output = resolve(values.json);
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-compare-")));
  try {
    const home = join(root, "home");
    await mkdir(home);
    // A CLI process owns this environment. Drop inherited Git, provider, proxy and XDG overrides.
    for (const key of Object.keys(process.env)) {
      if (!["PATH", "TMPDIR", "TMP", "TEMP", "SYSTEMROOT", "SystemRoot"].includes(key)) delete process.env[key];
    }
    Object.assign(process.env, { HOME: home, USERPROFILE: home, CHILI_HOME: join(home, ".chili"), LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_OPTIONAL_LOCKS: "0",
      OPENAI_API_KEY: "synthetic-comparison-fixture" }); // Avoid the source checkout's classifier credential fallback.
    process.chdir(root);
    const { createChiliHost, runtimePermissionConfig, DEFAULT_REVIEW_INSTRUCTIONS }: typeof import("../packages/host/src/index.js") =
      await import(pathToFileURL(join(repo, "packages/host/src/index.ts")).href);
    const config = runtimePermissionConfig({ profile: "auto-review", reviewInstructions: DEFAULT_REVIEW_INSTRUCTIONS });
    const scopedPermissions = config.profiles.some(p => p.id === "request-approval");
    const results: TaskResult[] = [];
    await runProfile(createChiliHost, root, "auto-review", scopedPermissions, results);
    if (scopedPermissions) {
      await runProfile(createChiliHost, root, "request-approval", scopedPermissions, results);
    }
    const report = { repo, revision: git(repo, "rev-parse", "HEAD"), platform: process.platform, arch: process.arch,
      bun: Bun.version, reviewDelayMs, modelCostUsd: 0,
      timing: "Prompt submission to completion, excluding setup and verification. Approval time is measured in the mock reviewer and allow-once client.",
      tasks: results };
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(report, null, 2) + "\n");
    printTable(results);
  } finally {
    process.chdir(dirname(root));
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
