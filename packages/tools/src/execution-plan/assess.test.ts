import { expect, test } from "bun:test";
import type { RuntimePermissionProfileId, SessionId, ToolCallId, TurnId } from "@chili/protocol";
import type { PermissionTargets, SandboxCapabilities } from "../sandbox/contract.js";
import { EMPTY_PERMISSION_TARGETS } from "../sandbox/contract.js";
import type { ToolReviewRequest } from "../types.js";
import { assessExecution, type ExecutionAssessmentContext } from "./assess.js";
import { createExecutionPlan, shellEnvDigest, type ExecutionDelegation } from "./plan.js";

const capabilities: SandboxCapabilities = {
  backend: "macos-seatbelt", version: "test", available: true,
  features: {
    readAll: "supported", writeRoots: "supported", protectedObjects: "supported", hardlinkPrescan: "supported",
    runtimeHardlinkBlock: "supported", offlineByDefault: "supported", loopbackConnect: "partial", loopbackListen: "unsupported",
    unixSocketPath: "supported", lan: "unsupported", internetViaProxy: "supported", processTree: "supported",
  },
};

function shell(command: string, options: { targets?: PermissionTargets; delegation?: ExecutionDelegation; cwd?: string } = {}): ToolReviewRequest {
  const escalated = (options.targets?.network.length ?? 0) + (options.targets?.write.length ?? 0) > 0;
  const plan = createExecutionPlan({
    identity: { rootSessionId: "root" as SessionId, rootTurnId: "turn" as TurnId, actorSessionId: "root" as SessionId, delegationChain: ["root" as SessionId],
      turnId: "turn" as TurnId, callId: "call" as ToolCallId, attemptId: "attempt" },
    action: { toolName: "bash", builtin: true, invocation: "direct", input: { command }, cwd: options.cwd ?? "/repo", workspaceRoot: "/repo",
      shell: { command, background: false, envDigest: shellEnvDigest(undefined), envKeys: [] } },
    authority: { sandbox: escalated ? "require_escalated" : "use_default", ...(escalated ? { justification: "needed" } : {}),
      requested: options.targets ?? EMPTY_PERMISSION_TARGETS, delegation: options.delegation ?? {} },
  });
  return { sessionId: "root" as SessionId, turnId: "turn" as TurnId, callId: "call" as ToolCallId, toolName: "bash", toolDescription: "bash",
    risk: "execute", input: { command }, cwd: "/repo", builtin: { staticallyReadOnly: false, resourcePolicy: "process" }, plan };
}

const context = (profile: RuntimePermissionProfileId = "request-approval", extra: { [K in keyof ExecutionAssessmentContext]?: ExecutionAssessmentContext[K] | undefined } = {}): ExecutionAssessmentContext => {
  const merged: Record<string, unknown> = { profile, capabilities, hardDeny: { homeDirectory: "/Users/me", username: "me" }, ...extra };
  if (merged.capabilities === undefined) delete merged.capabilities;
  return merged as unknown as ExecutionAssessmentContext;
};
const loopback = (port: number, extra: Record<string, unknown> = {}) => ({ network: [{ kind: "loopback", protocol: "tcp", port, operation: "connect", ...extra }], write: [] }) as PermissionTargets;

test("restricted Bash: use_default is sandboxed, require_escalated is an escalation with exact grants", () => {
  expect(assessExecution(shell("bun test"), context())).toMatchObject({ kind: "sandboxed" });
  expect(assessExecution(shell("bun test", { targets: loopback(3000) }), context("auto-review"))).toMatchObject({
    kind: "escalation", requested: loopback(3000), grants: [{ kind: "loopback", label: expect.stringContaining("localhost:3000/TCP") }],
  });
});

test("refusals happen before any card: hard denials, missing backends, unsupported and Host-owned targets", () => {
  expect(assessExecution(shell("rm -rf ~"), context())).toMatchObject({ kind: "refused", refusal: "hard_deny" });
  expect(assessExecution(shell("ls"), context("auto-review", { capabilities: undefined }))).toMatchObject({ kind: "refused", refusal: "backend_unavailable", reason: expect.stringContaining("Full Access") });
  expect(assessExecution(shell("ls"), context("request-approval", { capabilities: { ...capabilities, available: false, disabledReason: "probe failed" } })))
    .toMatchObject({ kind: "refused", refusal: "backend_unavailable", reason: expect.stringContaining("probe failed") });
  for (const targets of [
    loopback(3000, { protocol: "udp" }), loopback(3000, { operation: "listen" }),
    { network: [{ kind: "lan", address: "192.168.1.2", protocol: "tcp", port: 22, operation: "connect" }], write: [] },
    { network: [{ kind: "internet", purpose: "npm" }], write: [] },
  ] as PermissionTargets[]) {
    expect(assessExecution(shell("x", { targets }), context())).toMatchObject({ kind: "refused", refusal: "unsupported_target" });
  }
  // UDP is its own optional feature: a backend that fully supports TCP connect (Linux) still cannot grant UDP.
  const tcpOnly = { ...capabilities, features: { ...capabilities.features, loopbackConnect: "supported" as const } };
  expect(assessExecution(shell("x", { targets: loopback(3000, { protocol: "udp" }) }), context("request-approval", { capabilities: tcpOnly })))
    .toMatchObject({ kind: "refused", refusal: "unsupported_target", reason: expect.stringContaining("loopback:udp:3000") });
  expect(assessExecution(shell("x", { targets: loopback(3000) }), context("request-approval", { capabilities: tcpOnly }))).toMatchObject({ kind: "escalation" });
  expect(assessExecution(shell("x", { targets: loopback(3000, { protocol: "udp" }) }), context("request-approval",
    { capabilities: { ...tcpOnly, features: { ...tcpOnly.features, loopbackUdp: "supported" } } }))).toMatchObject({ kind: "escalation" });
  expect(assessExecution(shell("curl localhost:4100", { targets: loopback(4100) }), context("request-approval", { hostOwnedPorts: new Set([4100]) })))
    .toMatchObject({ kind: "refused", refusal: "not_authorizable", reason: expect.stringContaining("belongs to Chili") });
  expect(assessExecution(shell("x", { targets: { network: [], write: [{ path: "/repo/.chili/state", kind: "file" }] } }), context()))
    .toMatchObject({ kind: "refused", refusal: "not_authorizable" });
});

test("Chili's reserved ports and state are never authorizable, whether or not anything listens now (4th review §2, §4)", () => {
  // The default runtime port, the control pool and the egress pool, with no Host-owned port registered at all.
  for (const port of [4777, 47_500, 47_599, 47_600, 47_727]) {
    for (const operation of ["connect", "listen"]) {
      expect(assessExecution(shell("x", { targets: loopback(port, { operation }) }), context("auto-review", { capabilities: { ...capabilities, features: { ...capabilities.features, loopbackListen: "supported" } } })))
        .toMatchObject({ kind: "refused", refusal: "not_authorizable", reason: expect.stringContaining("reserved for Chili") });
    }
  }
  expect(assessExecution(shell("x", { targets: loopback(47_499) }), context())).toMatchObject({ kind: "escalation" });
  expect(assessExecution(shell("x", { targets: loopback(47_728) }), context())).toMatchObject({ kind: "escalation" });
  const write = (path: string) => assessExecution(shell("x", { targets: { network: [], write: [{ path, kind: "file" }] } }), context("request-approval", { chiliHome: "/Users/me/.chili" }));
  // CHILI_HOME state and the workspace root's own metadata (round 5 §5: exactly what the sandbox protects).
  for (const path of ["/Users/me/.chili/chili.sqlite", "/Users/me/.chili/chili.sqlite-wal", "/Users/me/.chili/config.toml.lock", "/Users/me/.chili/run/leases/x.json",
    "/repo/.agents/skills/x/SKILL.md", "/repo/.codex/config.toml", "/repo/.chili/state.json"]) {
    expect(write(path)).toMatchObject({ kind: "refused", refusal: "not_authorizable" });
  }
  // Memory stays approvable (decision §2). Nested same-named directories are ordinary workspace content, and
  // outside the workspace these names are ordinary files (~/.codex, ~/.agents/skills) written after approval.
  for (const path of ["/Users/me/.chili/memory/notes.md", "/tmp/out", "/Users/me/.codex/config.toml", "/Users/me/.agents/skills/x/SKILL.md",
    "/elsewhere/.chili/settings.json", "/repo/packages/app/.codex/config.toml", "/repo/nested/.chili/state.json"]) {
    expect(write(path)).toMatchObject({ kind: "escalation" });
  }
});

test("delegation caps D make out-of-scope increments not authorizable instead of approvable", () => {
  const narrow: ExecutionDelegation = { writeScope: ["src"], network: ["loopback:tcp:3000:connect"] };
  expect(assessExecution(shell("x", { targets: loopback(3000), delegation: narrow }), context())).toMatchObject({ kind: "escalation" });
  expect(assessExecution(shell("x", { targets: loopback(3001), delegation: narrow }), context())).toMatchObject({ kind: "refused", refusal: "not_authorizable" });
  expect(assessExecution(shell("x", { targets: loopback(3000), delegation: { network: [] } }), context())).toMatchObject({ kind: "refused", refusal: "not_authorizable" });
  expect(assessExecution(shell("x", { targets: loopback(3000), delegation: { network: ["loopback"] } }), context())).toMatchObject({ kind: "escalation" });
  const write = (path: string, delegation: ExecutionDelegation) => assessExecution(shell("x", { targets: { network: [], write: [{ path, kind: "file" }] }, delegation }), context());
  expect(write("/repo/src/a.ts", narrow)).toMatchObject({ kind: "escalation" });
  expect(write("/repo/docs/a.md", narrow)).toMatchObject({ kind: "refused", refusal: "not_authorizable" });
  expect(write("/tmp/out", narrow)).toMatchObject({ kind: "refused", refusal: "not_authorizable" });
  expect(write("/tmp/out", { ...narrow, extraWrite: ["/tmp"] })).toMatchObject({ kind: "escalation" });
  expect(write("/tmp/out", {})).toMatchObject({ kind: "escalation" });
});

test("Full Access skips hard denials and review, but refuses general Bash for narrowly delegated Agents", () => {
  expect(assessExecution(shell("rm -rf ~"), context("full-access"))).toMatchObject({ kind: "sandboxed" });
  expect(assessExecution(shell("ls"), context("full-access", { capabilities: undefined }))).toMatchObject({ kind: "sandboxed" });
  expect(assessExecution(shell("ls", { delegation: { writeScope: ["src"] } }), context("full-access"))).toMatchObject({ kind: "refused", refusal: "not_authorizable" });
  expect(assessExecution(shell("ls", { delegation: { writeScope: ["*"] } }), context("full-access"))).toMatchObject({ kind: "sandboxed" });
});

test("direct writes outside the workspace or into protected metadata become exact Δ.write escalations", () => {
  const write = (patterns: string[]): ToolReviewRequest => ({ ...shell("unused"), toolName: "write", risk: "write",
    builtin: { staticallyReadOnly: false, resourcePolicy: "filesystem" }, resources: { permission: "write", patterns, metadata: {} } });
  expect(assessExecution(write(["src/a.ts"]), context())).toMatchObject({ kind: "sandboxed" });
  expect(assessExecution(write(["/elsewhere/a.txt", ".git/config"]), context())).toMatchObject({
    kind: "escalation", requested: { write: [{ path: "/elsewhere/a.txt", kind: "file" }, { path: "/repo/.git/config", kind: "file" }] },
  });
  // Agent metadata is never opened by a direct write, in any restricted mode, like Bash increments.
  for (const target of [".agents/skill.md", ".chili/state.json", ".codex/config.toml", "/repo/.chili/x"]) {
    for (const profile of ["request-approval", "auto-review"] as const) {
      expect(assessExecution(write([target]), context(profile))).toMatchObject({ kind: "refused", refusal: "not_authorizable" });
    }
  }
});

test("a delegated Agent's direct write beyond extraWrite is not authorizable, like a Bash increment", () => {
  const write = (patterns: string[], delegation: ExecutionDelegation): ToolReviewRequest => ({ ...shell("unused", { delegation }), toolName: "write", risk: "write",
    builtin: { staticallyReadOnly: false, resourcePolicy: "filesystem" }, resources: { permission: "write", patterns, metadata: {} } });
  expect(assessExecution(write(["/elsewhere/a.txt"], { extraWrite: [] }), context("auto-review"))).toMatchObject({ kind: "refused", refusal: "not_authorizable" });
  expect(assessExecution(write(["/data/out/a.txt"], { extraWrite: ["/data/out"] }), context("auto-review"))).toMatchObject({ kind: "escalation" });
  expect(assessExecution(write(["/data/other.txt"], { extraWrite: ["/data/out"] }), context())).toMatchObject({ kind: "refused", refusal: "not_authorizable" });
  // Inside the workspace the write scope still decides.
  expect(assessExecution(write([".agents/skill.md"], { writeScope: ["src"] }), context())).toMatchObject({ kind: "refused" });
});

test("MCP calls follow their adapter's approval route", () => {
  const mcp = (approval: unknown, extra: Record<string, unknown> = {}): ToolReviewRequest => ({ ...shell("unused"), toolName: "docs__search", risk: "read",
    resources: { permission: "mcp", patterns: ["docs/search"], metadata: { server: "docs", tool: "search", resourceIdentity: "id1", annotationSource: "tools/list", approval, ...extra } } });
  const { builtin: _builtin, ...untrusted } = mcp({ route: "direct", reason: "User configured MCP approval." });
  expect(assessExecution(untrusted, context())).toMatchObject({ kind: "sandboxed" });
  expect(assessExecution(mcp({ route: "review", reason: "Needs review." }), context())).toMatchObject({ kind: "escalation", mcp: { server: "docs", tool: "search", identity: "id1", route: "review" } });
  expect(assessExecution(mcp({ route: "always_review", reason: "Prompt mode." }), context())).toMatchObject({ kind: "escalation", mcp: { route: "always_review" } });
  expect(assessExecution(mcp(undefined), context())).toMatchObject({ kind: "escalation", reason: expect.stringContaining("no verified approval route") });
  expect(assessExecution(mcp({ route: "direct" }, { annotationSource: "model" }), context())).toMatchObject({ kind: "escalation" });
});

test("explicit empty caps and narrow read scopes are honored for sub-agents", () => {
  expect(assessExecution(shell("ls", { delegation: { read: [] } }), context())).toMatchObject({ kind: "refused", refusal: "not_authorizable", reason: expect.stringContaining("read scope") });
  expect(assessExecution(shell("ls", { delegation: { read: ["*"] } }), context())).toMatchObject({ kind: "sandboxed" });
  expect(assessExecution(shell("x", { targets: loopback(3000), delegation: { network: [] } }), context())).toMatchObject({ kind: "refused", refusal: "not_authorizable" });
  const write = (path: string) => assessExecution(shell("x", { targets: { network: [], write: [{ path, kind: "file" }] }, delegation: { writeScope: ["/repo/src"], extraWrite: [] } }), context());
  // Persisted (absolute) write scopes admit in-scope grants; extraWrite: [] admits nothing outside.
  expect(write("/repo/src/a.ts")).toMatchObject({ kind: "escalation" });
  expect(write("/repo/lib/a.ts")).toMatchObject({ kind: "refused" });
  expect(write("/tmp/a")).toMatchObject({ kind: "refused" });
});

test("restricted Bash refuses a workspace that is the home directory or a system root", () => {
  const at = (workspace: string) => {
    const request = shell("ls");
    const plan = createExecutionPlan({ identity: request.plan!.identity, action: { ...request.plan!.action, cwd: workspace, workspaceRoot: workspace }, authority: request.plan!.authority });
    return assessExecution({ ...request, cwd: workspace, plan }, context());
  };
  for (const workspace of ["/Users/me", "/Users/me/", "/", "/Users", "/home", "/System", "/tmp", "/private/tmp"]) {
    expect({ workspace, result: at(workspace) }).toMatchObject({ workspace, result: { kind: "refused", refusal: "not_authorizable", reason: expect.stringContaining("Full Access") } });
  }
  expect(at("/Users/me/project")).toMatchObject({ kind: "sandboxed" });
  expect(at("/tmp/build-123")).toMatchObject({ kind: "sandboxed" });
  expect(assessExecution(shell("ls"), context("full-access"))).toMatchObject({ kind: "sandboxed" });
});

test("internet and TCP LAN increments are approvable only through the managed egress proxy", () => {
  const lan = (extra: Record<string, unknown> = {}) => ({ network: [{ kind: "lan", address: "192.168.1.5", protocol: "tcp", port: 8080, operation: "connect", ...extra }], write: [] }) as PermissionTargets;
  const internet = { network: [{ kind: "internet", purpose: "npm" }], write: [] } as PermissionTargets;
  const withEgress = context("request-approval", { egressAvailable: true });
  expect(assessExecution(shell("x", { targets: internet }), withEgress)).toMatchObject({ kind: "escalation", grants: [{ label: expect.stringContaining("不认代理的客户端") }] });
  expect(assessExecution(shell("x", { targets: lan() }), withEgress)).toMatchObject({ kind: "escalation", grants: [{ label: expect.stringContaining("仅认代理的 TCP 客户端") }] });
  for (const targets of [lan({ protocol: "udp" }), lan({ operation: "listen" })]) {
    expect(assessExecution(shell("x", { targets }), withEgress)).toMatchObject({ kind: "refused", refusal: "unsupported_target" });
  }
  for (const targets of [internet, lan()]) {
    expect(assessExecution(shell("x", { targets }), context())).toMatchObject({ kind: "refused", refusal: "unsupported_target" });
  }
});

test("Full Access refuses general Bash when any read, write, network or extra-write cap is narrowed", () => {
  for (const delegation of [{ read: [] }, { read: ["/repo/src"] }, { network: [] }, { network: ["loopback"] }, { extraWrite: [] }, { writeScope: ["/repo/src"] }]) {
    expect({ delegation, result: assessExecution(shell("ls", { delegation }), context("full-access")) })
      .toMatchObject({ delegation, result: { kind: "refused", refusal: "not_authorizable" } });
  }
  expect(assessExecution(shell("ls", { delegation: { read: ["*"], network: ["*"], extraWrite: ["*"], writeScope: ["*"], executeScope: ["ls"] } }), context("full-access")))
    .toMatchObject({ kind: "sandboxed" });
});

test("decisions §8: a macOS listen request is an ordinary escalation (card or reviewer) with the decided grant text", () => {
  const macos = { ...capabilities, features: { ...capabilities.features, loopbackListen: "supported" as const } };
  for (const profile of ["request-approval", "auto-review"] as const) {
    expect(assessExecution(shell("bun run dev", { targets: loopback(5173, { operation: "listen" }) }), context(profile, { capabilities: macos }))).toMatchObject({
      kind: "escalation", grants: [{ kind: "loopback", label: "启动开发服务器并监听 5173 端口；如果服务绑定所有网卡，局域网设备也可能访问" }] });
  }
  // A backend that did not pass its listen probe still refuses before any card.
  expect(assessExecution(shell("bun run dev", { targets: loopback(5173, { operation: "listen" }) }), context())).toMatchObject({ kind: "refused", refusal: "unsupported_target" });
});
