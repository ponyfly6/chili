import { expect, test } from "bun:test";
import type { ChiliEvent, SessionId, TurnId } from "@chili/protocol";
import { createBashTool, type BashRunner } from "../builtins/bash.js";
import { BuiltinToolCatalog, ToolExecutor } from "../executor.js";
import { InMemoryToolRegistry } from "../registry.js";
import { authorizeToolByPolicy } from "../tool-policy.js";
import type { ToolLifecycleContext } from "../types.js";
import { envCardLines, programResolutionOverride, redactToolInputEnv } from "./env.js";

test("credential-like env values are masked by name; other values stay visible", () => {
  expect(redactToolInputEnv({ command: "x", env: { API_TOKEN: "t0k", GITHUB_AUTH: "a", AWS_SECRET_ACCESS_KEY: "s", DB_PASSWORD: "p", SESSION_COOKIE: "c", MODE: "ci" } }))
    .toEqual({ command: "x", env: { API_TOKEN: "[redacted]", GITHUB_AUTH: "[redacted]", AWS_SECRET_ACCESS_KEY: "[redacted]", DB_PASSWORD: "[redacted]", SESSION_COOKIE: "[redacted]", MODE: "ci" } });
  expect(envCardLines({ PATH: "/tmp/bin", OPENAI_API_KEY: "sk-x" })).toEqual(["[env] OPENAI_API_KEY=[redacted]", "[env] PATH=/tmp/bin"]);
  for (const name of ["PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "BASH_ENV", "ENV", "GIT_SSH_COMMAND", "NODE_OPTIONS", "path"]) {
    expect(programResolutionOverride({ [name]: "x" })).toBe(name);
  }
  expect(programResolutionOverride({ MODE: "ci", DEBUG: "1" })).toBeUndefined();
});

test("tool events and lifecycle observers never receive credential-like env values", async () => {
  const events: ChiliEvent[] = [];
  const contexts: ToolLifecycleContext[] = [];
  const runner: BashRunner = { async run(request) { return { exitCode: 0, signal: null, stdout: "", stderr: "", stdoutTruncated: false,
    stderrTruncated: false, stdoutBytes: 0, stderrBytes: 0, outputLimitBytes: request.maxOutputBytes, durationMs: 1, timedOut: false, aborted: false }; } };
  const registry = new InMemoryToolRegistry();
  const builtinTools = new BuiltinToolCatalog();
  builtinTools.register(registry, createBashTool({ runner }));
  const executor = new ToolExecutor({ registry, builtinTools, gate: { review: async () => ({ decision: "allow" }) },
    events: { publish: async (event) => { events.push(event); } }, lifecycle: { ended: (outcome) => { contexts.push(outcome.context); } } });
  await executor.execute({ sessionId: "s" as SessionId, turnId: "t" as TurnId, cwd: process.cwd(), toolName: "bash",
    input: { command: "deploy", env: { DEPLOY_TOKEN: "super-secret-value", REGION: "eu" } } });
  expect(JSON.stringify(events)).not.toContain("super-secret-value");
  expect(JSON.stringify(contexts)).not.toContain("super-secret-value");
  expect(JSON.stringify(events)).toContain('"REGION":"eu"');
});

test("any env override leaves a delegated command allowlist", async () => {
  const tool = createBashTool();
  const check = (env: Record<string, string> | undefined, executeScope = ["git status"]) => authorizeToolByPolicy({
    tool, executeInput: { sessionId: "s" as SessionId, turnId: "t" as TurnId, cwd: process.cwd(), toolName: "bash", input: {} },
    validatedInput: { command: "git status", ...(env ? { env } : {}) },
    resourceSpec: { permission: "bash", patterns: ["git status"], metadata: {} },
    policy: { executeScope }, isReadOnly: async () => false,
  });
  await expect(check(undefined)).resolves.toBeUndefined();
  // Any override can change an allowlisted command's expanded arguments ($MODE), not only PATH.
  await expect(check({ MODE: "ci" })).rejects.toThrow("change an allowlisted command's arguments");
  for (const name of ["PATH", "GIT_EXEC_PATH", "LD_PRELOAD", "BASH_ENV"]) {
    await expect(check({ [name]: "/tmp/evil" })).rejects.toThrow("changes which program runs");
  }
  await expect(check({ PATH: "/tmp/evil" }, ["*"])).resolves.toBeUndefined();
});
