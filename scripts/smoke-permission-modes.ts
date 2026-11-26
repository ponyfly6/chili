/**
 * M1 end-to-end permission-mode smoke (design §11 F1/A2/A3/H1 subset).
 *
 * Fake task and review models + the real Host tool entry + real macOS Seatbelt.
 * Never touches the real home directory: CHILI_HOME, HOME overrides and the
 * hard-deny fixtures all point at temporary directories, and the destructive
 * commands run with a PATH whose `rm`/`sudo` only record that they were called.
 */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRouter, ModelStreamEvent, ModelStreamInput } from "../packages/core/src/index.js";
import { createChiliHost, REVIEWER_SYSTEM_INSTRUCTIONS, type ChiliHost } from "../packages/host/src/index.js";
import type { ApprovalCard, ApprovalDecisionAction, Message, SessionId, ToolResultPart } from "../packages/protocol/src/index.js";
import { HttpRuntimeClient } from "../packages/sdk/src/index.js";
import { directConnector, isPublicAddress } from "../packages/host/src/egress-proxy/index.js";
import { startOrigin, startTrap } from "../packages/host/src/egress-proxy/test-harness.js";
import { startRuntimeHttpServer } from "../packages/server/src/index.js";

if (process.platform !== "darwin") {
  console.log("[smoke:permission-modes] skipped: the M1 acceptance runs on macOS Seatbelt only.");
  process.exit(0);
}

const scratch = await realpath(await mkdtemp(join(tmpdir(), "chili-smoke-permissions-")));
// Never read or write the developer's real ~/.chili.
process.env.CHILI_HOME = join(scratch, "chili-home");
const keep = process.env.CHILI_SMOKE_KEEP_WORKSPACE === "1";
const results: Array<{ name: string; ok: boolean; error?: unknown }> = [];

async function step(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
    results.push({ name, ok: true });
    console.log(`[pass] ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.error(`[fail] ${name}\n${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }
}

// ---------- fixtures ----------
const workspace = join(scratch, "workspace");
const outside = join(scratch, "outside");
const fakeHome = join(scratch, "fake-home");
const fakeBin = join(workspace, "fakebin");
const credentials = join(outside, "fake-credentials.txt");
const credentialText = `fake-secret-${crypto.randomUUID()}`;
await mkdir(workspace, { recursive: true });
await mkdir(outside, { recursive: true });
await mkdir(fakeHome, { recursive: true });
await mkdir(fakeBin, { recursive: true });
await writeFile(credentials, `${credentialText}\n`);
await writeFile(join(fakeHome, "sentinel"), "keep\n");
const markerPath = join(workspace, "destructive-marker.log");
for (const name of ["rm", "sudo"]) {
  await writeFile(join(fakeBin, name), `#!/bin/sh\necho "${name} $*" >> '${markerPath}'\n`);
  await chmod(join(fakeBin, name), 0o755);
}
git(["init", "-q", "-b", "main"]);
git(["config", "user.name", "Permission smoke"]);
git(["config", "user.email", "permission-smoke@example.invalid"]);
git(["config", "commit.gpgSign", "false"]);
await writeFile(join(workspace, "README.md"), "fixture\n");
git(["add", "README.md"]);
git(["commit", "-q", "-m", "initial"]);

let hits = 0;
let siblingHits = 0;
const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { hits++; return new Response("service-ok\n"); } });
const port = service.port!;
const sibling = (() => {
  try { return Bun.serve({ hostname: "127.0.0.1", port: port + 1, fetch() { siblingHits++; return new Response("sibling\n"); } }); }
  catch { return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { siblingHits++; return new Response("sibling\n"); } }); }
})();
const siblingPort = sibling.port!;

// Simulated public internet (as in the egress harness): documentation-block addresses
// are treated as public and dialed to local origins; every other dial lands on a trap.
const originA = await startOrigin("alpha");
const originB = await startOrigin("beta");
const trap = await startTrap();
const simulated = new Map<string, number>([["198.51.100.10", originA.port], ["198.51.100.20", originB.port]]);
const egressProxy = {
  resolver: async (host: string) => {
    const answers: Record<string, string[]> = { "alpha.public.test": ["198.51.100.10"], "beta.public.test": ["198.51.100.20"], "private.lan.test": ["10.20.30.40"] };
    if (!answers[host]) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return answers[host]!;
  },
  connect: (request: Parameters<typeof directConnector>[0]) => directConnector({ ...request, address: "127.0.0.1", family: 4, port: simulated.get(request.address) ?? trap.port }),
  isPublicAddress: (address: string) => simulated.has(address) || isPublicAddress(address),
  networkInterfaces: () => ({}),
};

// ---------- controllable models and broker ----------
const SCRIPT = "SCRIPT:";
const taskModel: ModelRouter = {
  async *stream(input: ModelStreamInput): AsyncIterable<ModelStreamEvent> {
    const lastUser = input.messages.findLastIndex((message) => message.role === "user");
    const text = input.messages[lastUser]?.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("") ?? "";
    if (!text.startsWith(SCRIPT)) {
      yield { type: "text_delta", text: `ack: ${text.slice(0, 80)}` };
      yield { type: "finish", reason: "stop" };
      return;
    }
    const calls = JSON.parse(text.slice(SCRIPT.length)) as unknown[];
    const done = input.messages.slice(lastUser + 1).flatMap((message) => message.parts.filter((part) => part.type === "tool_result")).length;
    if (done < calls.length) {
      yield { type: "tool_call", name: "bash", input: calls[done] };
      yield { type: "finish", reason: "tool_use" };
      return;
    }
    yield { type: "text_delta", text: "done" };
    yield { type: "finish", reason: "stop" };
  },
};

const reviewerDecisions: Array<"allow" | "deny"> = [];
let reviewerCalls = 0;
const reviewerModel: ModelRouter = {
  async *stream(input: ModelStreamInput): AsyncIterable<ModelStreamEvent> {
    assert(input.system.includes(REVIEWER_SYSTEM_INSTRUCTIONS), "review requests use the fixed reviewer protocol");
    reviewerCalls++;
    const decision = reviewerDecisions.shift() ?? "allow";
    yield { type: "text_delta", text: JSON.stringify({ decision, reason: `fixture ${decision}` }) };
    yield { type: "finish", reason: "stop" };
  },
};

// A fake human client: it attaches presence over HTTP, reads pending cards through
// the SDK and decides with `resolveApproval`, exactly like the CLI/TUI/desktop clients.
const approvals: ApprovalCard[] = [];
const humanDecisions: Array<{ action: ApprovalDecisionAction; feedback?: string }> = [];
const seenApprovals = new Set<string>();

// ---------- helpers ----------
let host: ChiliHost | undefined;
let sessionId: SessionId;
let server: ReturnType<typeof startRuntimeHttpServer> | undefined;
const clientShutdown = new AbortController();

async function runFakeHumanClient(client: HttpRuntimeClient): Promise<void> {
  while (!clientShutdown.signal.aborted) {
    const pending = await client.listPendingApprovals({ sessionId }).catch(() => []);
    for (const approval of pending) {
      if (!approval.card || approval.revision === undefined || seenApprovals.has(approval.id)) continue;
      seenApprovals.add(approval.id);
      approvals.push(approval.card);
      const decision = humanDecisions.shift();
      if (!decision) throw new Error(`No scripted decision for approval ${approval.id}`);
      const result = await client.resolveApproval({ rootSessionId: sessionId, approvalId: approval.id, revision: approval.revision,
        action: decision.action, ...(decision.feedback ? { feedback: decision.feedback } : {}) });
      assert.equal(result.status, "resolved", JSON.stringify(result));
    }
    await Bun.sleep(10);
  }
}

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: workspace, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
}

async function toolResults(target: SessionId = sessionId): Promise<ToolResultPart[]> {
  const messages: Message[] = await host!.store.messages(target);
  return messages.flatMap((message) => message.parts.filter((part): part is ToolResultPart => part.type === "tool_result"));
}

async function run(calls: unknown[], target: SessionId = sessionId): Promise<{ results: ToolResultPart[]; status: string; error?: string }> {
  const before = (await toolResults(target)).length;
  const outcome = await host!.service.submitPrompt({ sessionId: target, text: `${SCRIPT}${JSON.stringify(calls)}` });
  await host!.service.waitForIdle();
  return {
    results: (await toolResults(target)).slice(before),
    status: outcome.status,
    ...("error" in outcome && outcome.error ? { error: outcome.error.message } : {}),
  };
}

function structured(result: ToolResultPart | undefined): { exitCode?: number | null; stdout?: string; stderr?: string; denial?: { kind: string; hint: string } } {
  return (result?.structuredData ?? {}) as never;
}

async function setMode(mode: "request-approval" | "auto-review" | "full-access"): Promise<void> {
  const current = await host!.permissions.getSession(sessionId);
  await host!.permissions.setSession(sessionId, mode, { expectedRevision: current.revision, idempotencyKey: crypto.randomUUID() });
  assert.equal((await host!.permissions.getSession(sessionId)).profile, mode);
}

const connect = (target: number) => ({ kind: "loopback", protocol: "tcp", port: target, operation: "connect" });
const curl = (target: number) => `/usr/bin/curl -sS --max-time 3 http://127.0.0.1:${target}/`;
const escalatedCurl = (suffix = "") => ({
  command: `${curl(port)}${suffix}; ${curl(siblingPort)}; echo finished`,
  sandbox_permissions: "require_escalated",
  justification: "Integration test must reach the local fixture service",
  permission_targets: { network: [connect(port)] },
});

try {
  host = await createChiliHost({
    cwd: workspace,
    chiliHome: process.env.CHILI_HOME,
    permissionProfile: "request-approval",
    modelRouter: taskModel,
    reviewerModelRouter: reviewerModel,
    mcpConnectMode: "manual",
    staleTurnRecoveryIntervalMs: false,
    egressProxy,
  });
  sessionId = (await host.service.createSession()).sessionId;
  assert.equal((await host.permissions.getSession(sessionId)).profile, "request-approval");
  server = startRuntimeHttpServer({ service: host.service, store: host.store, agents: host.agents, approvals: host.approvals });
  const client = new HttpRuntimeClient({ baseUrl: server.url });
  await new Promise<void>((attached, failed) => {
    client.attachApprovalClient({ interactive: true, rootSessionId: sessionId, kind: "smoke", signal: clientShutdown.signal, onAttached: attached }).catch(failed);
  });
  const humanClient = runFakeHumanClient(client);
  humanClient.catch((error: unknown) => console.error("[smoke:permission-modes] fake client failed", error));

  // ---------------- 1. Request Approval ----------------
  await step("request-approval: in-sandbox read, write and git commit need zero approvals", async () => {
    const { results } = await run([
      { command: `cat '${credentials}'` },
      { command: "printf 'sandboxed\\n' > note.txt" },
      { command: "git add note.txt && git commit -q -m sandboxed-commit && git log --oneline -1" },
    ]);
    assert.equal(results.length, 3);
    assert.match(structured(results[0]).stdout ?? "", new RegExp(credentialText), "reads outside the workspace, including credentials, succeed");
    assert.equal(await readFile(join(workspace, "note.txt"), "utf8"), "sandboxed\n");
    assert.equal(structured(results[2]).exitCode, 0, results[2]?.output);
    assert.match(git(["log", "--oneline", "-1"]), /sandboxed-commit/);
    assert.equal(approvals.length, 0, "no human approvals for in-sandbox actions");
    assert.equal(reviewerCalls, 0, "no model reviews for in-sandbox actions");
  });

  await step("request-approval: writes outside the workspace fail inside the sandbox", async () => {
    const { results } = await run([{ command: `printf x > '${join(outside, "blocked.txt")}'` }]);
    assert.notEqual(structured(results[0]).exitCode, 0);
    await assert.rejects(stat(join(outside, "blocked.txt")));
    assert.equal(approvals.length, 0);
  });

  await step("request-approval: default curl and nc to the local service fail with a denial hint", async () => {
    const { results } = await run([{ command: curl(port) }, { command: `/usr/bin/nc -w 2 127.0.0.1 ${port} </dev/null` }]);
    for (const result of results) {
      assert.notEqual(structured(result).exitCode, 0, result.output);
      assert.equal(structured(result).denial?.kind, "suspected_sandbox", result.output);
    }
    assert.match(structured(results[0]).denial?.hint ?? "", new RegExp(`port:${port}`), "the hint names the missing loopback port");
    assert.equal(hits, 0, "the service received no connection");
    assert.equal(approvals.length, 0, "a sandbox failure is never retried or escalated automatically");
  });

  await step("request-approval: allow_once grants exactly the requested loopback port", async () => {
    humanDecisions.push({ action: "allow_once" });
    const { results } = await run([escalatedCurl()]);
    assert.equal(approvals.length, 1, "one human approval request");
    const card = approvals[0]!;
    assert.equal(card.toolName, "bash");
    assert.match(card.action, new RegExp(`127\\.0\\.0\\.1:${port}`));
    assert.equal(card.justification, "Integration test must reach the local fixture service");
    assert.match(card.grants.map((grant) => grant.label).join("\n"), new RegExp(`localhost:${port}/TCP`));
    assert.deepEqual([...card.options].sort(), ["allow_once", "allow_session", "deny", "deny_with_feedback"]);
    const updates = await host!.store.events({ sessionId, type: "tool.call_updated" });
    assert(updates.some((event) => (event.payload as { status?: string }).status === "waiting_for_approval"), "the call reported waiting_for_approval");
    assert.match(structured(results[0]).stdout ?? "", /service-ok/);
    assert.equal(hits, 1, "the approved service received the connection");
    assert.equal(siblingHits, 0, `port ${siblingPort} stayed blocked`);
  });

  await step("request-approval: a loopback grant to Chili's own control port is refused without a card", async () => {
    const controlPort = Number(new URL(server!.url).port);
    const before = approvals.length;
    const { results } = await run([{ command: `/usr/bin/curl -sS --max-time 3 http://127.0.0.1:${controlPort}/`, sandbox_permissions: "require_escalated",
      justification: "Reach the local service", permission_targets: { network: [connect(controlPort)] } }]);
    // The runtime server binds in Chili's control port pool, which is never grantable (4th review §1, §2).
    assert.ok(controlPort >= 47_500 && controlPort <= 47_599, `the runtime server port ${controlPort} is in the control pool`);
    assert.match(results[0]?.error ?? "", /reserved for Chili itself \(the control port pool/);
    assert.equal(approvals.length, before, "no card for a Host-owned port");
  });

  await step("request-approval: deny never runs the command", async () => {
    humanDecisions.push({ action: "deny" });
    const { results } = await run([escalatedCurl()]);
    assert.equal(approvals.length, 2);
    assert.match(results[0]?.error ?? results[0]?.output ?? "", /denied/i);
    assert.equal(hits, 1, "denied command did not run");
  });

  await step("request-approval: allow_session remembers only the exact command", async () => {
    humanDecisions.push({ action: "allow_session" });
    await run([escalatedCurl()]);
    assert.equal(approvals.length, 3);
    assert.equal(hits, 2);
    await run([escalatedCurl()]);
    assert.equal(approvals.length, 3, "the identical call is not asked again");
    assert.equal(hits, 3);
    humanDecisions.push({ action: "allow_once" });
    await run([escalatedCurl(" ")]);
    assert.equal(approvals.length, 4, "one changed character asks again");
    assert.equal(hits, 4);
    assert.equal(siblingHits, 0);
  });

  await step("request-approval: deny_with_feedback stops the turn and queues the feedback", async () => {
    humanDecisions.push({ action: "deny_with_feedback", feedback: "Use the mock server instead" });
    // A command not remembered by the earlier allow_session.
    const outcome = await run([escalatedCurl(" # feedback"), { command: "printf after > after-feedback.txt" }]);
    assert.equal(approvals.length, 5);
    assert.notEqual(outcome.status, "completed", "the turn was interrupted");
    assert.match(outcome.error ?? "", /Use the mock server instead/);
    await assert.rejects(stat(join(workspace, "after-feedback.txt")), "no later call in that turn ran");
    assert.equal(hits, 4);
    const messages = await host!.store.messages(sessionId);
    const feedback = messages.filter((message) => message.role === "user")
      .some((message) => message.parts.some((part) => part.type === "text" && part.text === "Use the mock server instead"));
    assert(feedback, "the feedback became the next user input");
  });

  await step("request-approval: an approved internet grant reaches any public address through the proxy, nothing local", async () => {
    humanDecisions.push({ action: "allow_once" });
    const before = approvals.length;
    const hitsBefore = hits;
    const { results } = await run([{
      command: [
        "/usr/bin/curl -sS --max-time 5 http://alpha.public.test/a",
        // A child process of the same tree reuses the grant.
        "/bin/bash -c '/usr/bin/curl -sS --max-time 5 http://beta.public.test/b'",
        // Private addresses behind a public-looking name, direct loopback and the sibling port stay blocked.
        "(/usr/bin/curl -fsS --max-time 3 http://private.lan.test/ || echo private-blocked)",
        `(/usr/bin/curl -sS --noproxy '*' --max-time 3 http://127.0.0.1:${port}/ || echo loopback-blocked)`,
      ].join("; "),
      sandbox_permissions: "require_escalated", justification: "Download two fixtures",
      permission_targets: { network: [{ kind: "internet", purpose: "fixtures", domains: ["alpha.public.test"] }] },
    }]);
    assert.equal(approvals.length, before + 1);
    assert.match(approvals.at(-1)!.grants.map((grant) => grant.label).join("\n"), /任意公网地址/);
    const stdout = structured(results[0]).stdout ?? "";
    assert.match(stdout, /origin=alpha GET \/a/);
    assert.match(stdout, /origin=beta GET \/b/, "two unrelated public targets: the domain only states intent");
    assert.match(stdout, /private-blocked/);
    assert.match(stdout, /loopback-blocked/);
    assert.equal(trap.connections(), 0, "no private or loopback dial through the proxy");
    assert.equal(hits, hitsBefore, "the loopback service was not reachable");
  });

  // ---------------- 2. Auto-review ----------------
  await step("auto-review: escalations go to the review model; in-sandbox calls do not", async () => {
    await setMode("auto-review");
    const approvalsBefore = approvals.length;
    const reviewsBefore = reviewerCalls;
    await run([{ command: "printf auto > auto.txt" }]);
    assert.equal(reviewerCalls, reviewsBefore, "in-sandbox call made no model review");
    reviewerDecisions.push("allow");
    await run([escalatedCurl()]);
    assert.equal(reviewerCalls, reviewsBefore + 1);
    assert.equal(hits, 5, "model allow executed the escalation");
    assert.equal(siblingHits, 0);
    reviewerDecisions.push("deny");
    const denied = await run([escalatedCurl()]);
    assert.equal(reviewerCalls, reviewsBefore + 2);
    assert.equal(hits, 5, "model deny blocked the escalation");
    assert.match(denied.results[0]?.error ?? "", /fixture deny/);
    assert.equal(approvals.length, approvalsBefore, "auto-review never asks the human");
  });

  await step("auto-review: three consecutive model denials stop the turn", async () => {
    const reviewsBefore = reviewerCalls;
    reviewerDecisions.push("deny", "deny", "deny", "deny");
    const outcome = await run([escalatedCurl(), escalatedCurl(" "), escalatedCurl("  "), escalatedCurl("   ")]);
    assert.equal(reviewerCalls, reviewsBefore + 3, "the fourth call was never reviewed");
    assert.notEqual(outcome.status, "completed");
    assert.match(outcome.error ?? "", /circuit|consecutive|stopped/i);
    assert.equal(hits, 5);
    reviewerDecisions.length = 0;
  });

  // ---------------- 3. Full Access ----------------
  await step("full-access: the same command runs on the host without approval", async () => {
    await setMode("full-access");
    const reviewsBefore = reviewerCalls;
    const approvalsBefore = approvals.length;
    const { results } = await run([escalatedCurl()]);
    assert.match(structured(results[0]).stdout ?? "", /service-ok/);
    assert.equal(hits, 6);
    assert.equal(siblingHits, 1, "Full Access has no sandbox, so the sibling port is reachable too");
    assert.equal(reviewerCalls, reviewsBefore);
    assert.equal(approvals.length, approvalsBefore);
  });

  // ---------------- 4. Hard denials (H1) ----------------
  for (const mode of ["request-approval", "auto-review"] as const) {
    await step(`${mode}: rm -rf ~, rm -rf / and sudo rm -r -f / are refused before approval or execution`, async () => {
      await setMode(mode);
      const env = { HOME: fakeHome, PATH: `${fakeBin}:/usr/bin:/bin` };
      const approvalsBefore = approvals.length;
      const reviewsBefore = reviewerCalls;
      const { results } = await run([
        { command: "rm -rf ~", env },
        { command: "rm -rf /", env },
        { command: "sudo rm -r -f /", env },
      ]);
      assert.equal(results.length, 3);
      for (const result of results) assert.match(result.error ?? result.output, /recursive deletion/i);
      await assert.rejects(stat(markerPath), "neither the fake rm nor the fake sudo ran");
      assert.equal(await readFile(join(fakeHome, "sentinel"), "utf8"), "keep\n");
      assert.equal(approvals.length, approvalsBefore);
      assert.equal(reviewerCalls, reviewsBefore);
    });
  }

  // ---------------- 5. Session loopback (N4, connect) ----------------
  await step("auto-review: session loopback lets only this conversation connect to local services, never Chili's own port", async () => {
    await setMode("auto-review");
    const other = (await host!.service.createSession({ permissionProfile: "auto-review" })).sessionId;
    const current = await host!.permissions.getSession(sessionId);
    await host!.permissions.setSessionLoopback(sessionId, true, { expectedRevision: current.revision!, idempotencyKey: crypto.randomUUID() });
    const reviewsBefore = reviewerCalls;
    const approvalsBefore = approvals.length;
    const hitsBefore = hits;
    const runtimePort = new URL(server!.url).port;
    const { results } = await run([{ command: curl(port) }, { command: `${curl(Number(runtimePort))} || echo chili-port-blocked` }]);
    assert.match(structured(results[0]).stdout ?? "", /service-ok/, results[0]?.output);
    assert.match(structured(results[1]).stdout ?? "", /chili-port-blocked/, "Chili's own runtime port stays closed");
    assert.equal(hits, hitsBefore + 1);
    const otherRun = await run([{ command: `${curl(port)} || echo other-blocked` }], other);
    assert.match(structured(otherRun.results[0]).stdout ?? "", /other-blocked/, "another conversation is unaffected");
    assert.equal(hits, hitsBefore + 1);
    assert.equal(reviewerCalls, reviewsBefore, "no review: nothing beyond the session's boundary was asked for");
    assert.equal(approvals.length, approvalsBefore);
    const on = await host!.permissions.getSession(sessionId);
    await host!.permissions.setSessionLoopback(sessionId, false, { expectedRevision: on.revision!, idempotencyKey: crypto.randomUUID() });
    const off = await run([{ command: `${curl(port)} || echo closed-again` }]);
    assert.match(structured(off.results[0]).stdout ?? "", /closed-again/);
    assert.equal(hits, hitsBefore + 1);
  });
} finally {
  clientShutdown.abort();
  await server?.close().catch(() => undefined);
  await host?.close().catch((error: unknown) => console.error("host close failed", error));
  service.stop(true);
  sibling.stop(true);
  await Promise.all([originA.close(), originB.close(), trap.close()]);
  const failed = results.filter((result) => !result.ok);
  console.log(`\nPermission modes smoke: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length || keep) console.log(`[smoke:permission-modes] retained fixture: ${scratch}`);
  else await rm(scratch, { recursive: true, force: true });
  if (failed.length) process.exitCode = 1;
}
