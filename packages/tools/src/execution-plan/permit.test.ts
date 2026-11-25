import { expect, test } from "bun:test";
import type { SessionId, ToolCallId, TurnId } from "@chili/protocol";
import { EMPTY_PERMISSION_TARGETS } from "../sandbox/contract.js";
import { ActionKeyer } from "./action-key.js";
import { ExecutionPermitIssuer } from "./permit.js";
import { createExecutionPlan, shellEnvDigest, type CreateExecutionPlanInput } from "./plan.js";

function planInput(overrides: { command?: string; cwd?: string; background?: boolean; env?: Record<string, string>; callId?: string; attemptId?: string; actor?: string; root?: string; targets?: CreateExecutionPlanInput["authority"]["requested"] } = {}): CreateExecutionPlanInput {
  const command = overrides.command ?? "curl localhost:3000";
  const root = (overrides.root ?? "session_root") as SessionId;
  const actor = (overrides.actor ?? root) as SessionId;
  return {
    identity: { rootSessionId: root, rootTurnId: "turn_root" as TurnId, actorSessionId: actor, delegationChain: actor === root ? [root] : [root, actor],
      turnId: "turn_1" as TurnId, callId: (overrides.callId ?? "call_1") as ToolCallId, attemptId: overrides.attemptId ?? "attempt_1" },
    action: { toolName: "bash", builtin: true, invocation: "direct", input: { command }, cwd: overrides.cwd ?? "/repo", workspaceRoot: "/repo",
      shell: { command, background: overrides.background ?? false, envDigest: shellEnvDigest(overrides.env), envKeys: Object.keys(overrides.env ?? {}).sort() } },
    authority: { sandbox: "require_escalated", justification: "tests", requested: overrides.targets ?? EMPTY_PERMISSION_TARGETS, delegation: {} },
  };
}

test("plans are deep-frozen and their digest covers identity, action and authority", () => {
  const plan = createExecutionPlan(planInput());
  expect(Object.isFrozen(plan.action.shell)).toBe(true);
  expect(Object.isFrozen(plan.identity.delegationChain)).toBe(true);
  expect(createExecutionPlan(planInput()).digest).toBe(plan.digest);
  for (const changed of [planInput({ command: "curl localhost:3001" }), planInput({ attemptId: "attempt_2" }), planInput({ cwd: "/repo/sub" }), planInput({ env: { A: "1" } })]) {
    expect(createExecutionPlan(changed).digest).not.toBe(plan.digest);
  }
});

test("a permit is genuine only from its issuer, binds the exact launch and is consumed exactly once", () => {
  const issuer = new ExecutionPermitIssuer();
  const plan = createExecutionPlan(planInput({ env: { TOKEN_NAME: "x" } }));
  const permit = issuer.issue({ plan, profile: "request-approval", source: "user", approved: EMPTY_PERMISSION_TARGETS, settingsRevision: 3 });
  expect(Object.isFrozen(permit)).toBe(true);
  expect(() => new ExecutionPermitIssuer().inspect(permit)).toThrow("not issued by this Host");
  expect(() => issuer.inspect({ ...permit })).toThrow("not issued by this Host");
  const shell = { command: "curl localhost:3000", cwd: "/repo", background: false, env: { TOKEN_NAME: "x" } };
  for (const binding of [{ callId: "call_2" }, { attemptId: "attempt_9" }, { planDigest: "plan_other" },
    { shell: { ...shell, command: "curl localhost:3000 " } }, { shell: { ...shell, cwd: "/repo/sub" } },
    { shell: { ...shell, background: true } }, { shell: { ...shell, env: { TOKEN_NAME: "y" } } }]) {
    expect(() => issuer.consume(permit, binding)).toThrow();
  }
  expect(issuer.consume(permit, { callId: "call_1", attemptId: "attempt_1", planDigest: plan.digest, shell }).settingsRevision).toBe(3);
  expect(issuer.isConsumed(permit)).toBe(true);
  expect(() => issuer.consume(permit, { shell })).toThrow("already been used");
  expect(() => issuer.inspect(permit)).toThrow("already been used");
});

test("revoking a root invalidates only its unused permits", () => {
  const issuer = new ExecutionPermitIssuer();
  const used = issuer.issue({ plan: createExecutionPlan(planInput({ callId: "call_used" })), profile: "auto-review", source: "model", approved: EMPTY_PERMISSION_TARGETS });
  issuer.consume(used);
  const pending = issuer.issue({ plan: createExecutionPlan(planInput({ callId: "call_pending" })), profile: "auto-review", source: "model", approved: EMPTY_PERMISSION_TARGETS });
  const other = issuer.issue({ plan: createExecutionPlan(planInput({ root: "session_other" })), profile: "auto-review", source: "model", approved: EMPTY_PERMISSION_TARGETS });
  expect(issuer.revokeRoot("session_root" as SessionId, "the user denied an action with feedback")).toBe(1);
  expect(() => issuer.inspect(pending)).toThrow("revoked: the user denied an action with feedback");
  expect(issuer.isConsumed(used)).toBe(true);
  expect(issuer.inspect(other).plan.identity.rootSessionId).toBe("session_other" as SessionId);
});

test("an unused permit expires", () => {
  let now = 0;
  const issuer = new ExecutionPermitIssuer(() => now);
  const permit = issuer.issue({ plan: createExecutionPlan(planInput()), profile: "auto-review", source: "model", approved: EMPTY_PERMISSION_TARGETS });
  now = 31 * 60_000;
  expect(() => issuer.consume(permit)).toThrow("expired");
});

test("action keys match only the exact action: command bytes, cwd, env, mode, increments and actor", () => {
  const keyer = new ActionKeyer(new Uint8Array(32).fill(7));
  const loopback = { network: [{ kind: "loopback" as const, protocol: "tcp" as const, port: 3000, operation: "connect" as const }], write: [] };
  const key = (input: Parameters<typeof planInput>[0]) => keyer.keyFor(createExecutionPlan(planInput({ targets: loopback, ...input })));
  const base = key({});
  // Per-call identifiers do not change the key.
  expect(key({ callId: "call_other", attemptId: "attempt_other" })).toBe(base);
  for (const variant of [
    { command: "curl localhost:3000 " }, { command: "curl  localhost:3000" }, { command: "curl 'localhost:3000'" },
    { cwd: "/repo/sub" }, { env: { A: "1" } }, { background: true }, { actor: "session_child" },
    { targets: { network: [{ ...loopback.network[0]!, port: 3001 }], write: [] } },
  ]) {
    expect({ variant, same: key(variant) === base }).toEqual({ variant, same: false });
  }
  // A different Host secret produces unrelated keys.
  expect(new ActionKeyer(new Uint8Array(32).fill(8)).keyFor(createExecutionPlan(planInput({ targets: loopback })))).not.toBe(base);
});

test("session memory keys bind write increments to object identity, not just the path", async () => {
  const keyer = new ActionKeyer(new Uint8Array(32).fill(3));
  const plan = createExecutionPlan(planInput());
  const target = (ino: number) => ({ network: [], write: [{ path: "/outside/a.txt", kind: "file" as const,
    identity: { state: "existing" as const, dev: 1, ino, nlink: 1, type: "file" as const } }] });
  expect(keyer.keyFor(plan, target(10))).toBe(keyer.keyFor(plan, target(10)));
  expect(keyer.keyFor(plan, target(10))).not.toBe(keyer.keyFor(plan, target(11)));
});
