/**
 * A1–A5 and H1 (design §6, §2.1, §11): human approvals over SDK/HTTP, Agent
 * delegation and code_mode, no automatic retries, correction of model
 * denials, circuit breakers and hard denials. Side effects are counted in
 * real files and at real listeners.
 */
import { strict as assert } from "node:assert";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalCard, ChiliEvent } from "@chili/protocol";
import { HttpRuntimeClient } from "@chili/sdk";
import { bash, bashData, escalated, Harness, loopbackConnect, resultText, waitUntil, type HumanHandler, type ScriptedCall } from "../harness.js";
import { startTcpRecorder } from "../fixtures.js";
import { MCP_FIXTURE } from "./process.js";
import { NotApplicable, type CaseContext, type ConformanceCase } from "../runner.js";

const CURL = "curl -sS --max-time 3";

async function count(path: string): Promise<number> {
  try { return (await readFile(path, "utf8")).length; } catch { return 0; }
}

function toolFinished(events: readonly ChiliEvent[]): Array<{ callId: string; status: string; reviewDenialSource?: string; parentCallId?: string; toolName?: string }> {
  return events.filter((event) => event.type === "tool.call_finished").map((event) => event.payload as never);
}

/** A human handler that keeps the card pending and hands it to the case. */
function holder(): { handler: HumanHandler; held: Promise<{ id: string; revision: number; card: ApprovalCard }> } {
  let resolve!: (value: { id: string; revision: number; card: ApprovalCard }) => void;
  const held = new Promise<{ id: string; revision: number; card: ApprovalCard }>((done) => { resolve = done; });
  return { held, handler: (approval) => { resolve({ id: approval.id, revision: approval.revision!, card: approval.card }); return "hold"; } };
}

const A1: ConformanceCase = {
  id: "A1",
  title: "Human approvals over SDK/HTTP: once, exact session memory, deny, deny with feedback; no double execution",
  async run(ctx: CaseContext) {
    const h = await ctx.harness({ scratch: await ctx.scratch("host") });
    const service = await startTcpRecorder("a1");
    const other = await startTcpRecorder("a1-other");
    const counter = join(h.workspace, "a1-count.txt");
    await mkdir(join(h.workspace, "sub"), { recursive: true });
    const base = `printf x >> '${counter}'; ${CURL} http://127.0.0.1:${service.port}/a1`;
    const call = (extra: Record<string, unknown> = {}, command = base, port = service.port): ScriptedCall => {
      const made = escalated(command, { network: [loopbackConnect(port)] }, "Reach the local fixture service");
      return { ...made, input: { ...made.input, ...extra } };
    };
    try {
      await ctx.check("allow_once runs exactly once; the identical call asks again", async (note) => {
        const s = await h.session("request-approval");
        const cards = h.human.seen.length;
        h.human.push("allow_once", "allow_once");
        await s.run([call(), call()]);
        assert.equal(h.human.seen.length - cards, 2);
        assert.equal(await count(counter), 2);
        const card = h.human.cards.at(-1)!;
        assert.deepEqual([...card.options].sort(), ["allow_once", "allow_session", "deny", "deny_with_feedback"]);
        note(`2 cards, 2 executions; card options: ${card.options.join(",")}`);
      });

      await ctx.check("allow_session remembers only the exact action; command, env, cwd, permission, background, Agent or root session asks again", async (note) => {
        const s = await h.session("request-approval");
        const start = await count(counter);
        h.human.push("allow_session");
        await s.run([call(), call()]);
        assert.equal(h.human.seen.length > 0, true);
        const afterRemember = h.human.seen.length;
        assert.equal(await count(counter) - start, 2, "remembered call ran twice with one card");
        const variants: Array<[string, ScriptedCall]> = [
          ["command", call({}, `${base} `)],
          ["env", call({ env: { A1_VARIANT: "1" } })],
          ["cwd", call({ cwd: "sub" })],
          ["permission", call({}, base, other.port)],
          ["background", call({ background: true })],
        ];
        for (const [label, variant] of variants) {
          const before = h.human.seen.length;
          h.human.push("deny");
          await s.run([variant]);
          assert.equal(h.human.seen.length - before, 1, `${label} variant must ask again`);
        }
        const child = h.model.register([call(), { text: "child done" }]);
        h.human.push("deny");
        const beforeAgent = h.human.seen.length;
        await s.run([{ tool: "agent_spawn", input: { name: "worker", prompt: child, network: ["loopback"] } }]);
        await h.host.waitForAgents();
        assert.equal(h.human.seen.length - beforeAgent, 1, "an Agent's identical call asks again");
        assert.notEqual(h.human.cards.at(-1)!.actorSessionId, s.id);
        const other2 = await h.session("request-approval");
        h.human.push("deny");
        const beforeRoot = h.human.seen.length;
        await other2.run([call()]);
        assert.equal(h.human.seen.length - beforeRoot, 1, "another root session asks again");
        const beforeRepeat = h.human.seen.length;
        await s.run([call()]);
        assert.equal(h.human.seen.length, beforeRepeat, "the exact remembered call still does not ask");
        note(`one card remembered ${await count(counter) - start} executions; ${variants.length + 2} variants each asked again (first card at #${afterRemember})`);
      });

      await ctx.check("deny never runs; deny_with_feedback stops the turn and queues the feedback", async (note) => {
        const s = await h.session("request-approval");
        const before = await count(counter);
        const hits = service.connections();
        h.human.push("deny");
        const denied = await s.run([call()]);
        assert.match(resultText(denied.calls[0]), /denied/i);
        h.human.push(() => ({ action: "deny_with_feedback", feedback: "Use the fixture mock instead" }));
        const outcome = await s.run([call(), bash(`printf after > '${join(h.workspace, "a1-after.txt")}'`)]);
        assert.notEqual(outcome.status, "completed");
        assert.match(outcome.error ?? "", /Use the fixture mock instead/);
        await assert.rejects(stat(join(h.workspace, "a1-after.txt")), "no later call ran in that turn");
        assert.equal(await count(counter), before);
        assert.equal(service.connections(), hits);
        const messages = await s.messages();
        assert(messages.some((message) => message.role === "user" && message.parts.some((part) => part.type === "text" && part.text === "Use the fixture mock instead")));
        note("deny: 0 executions; feedback became the next user input and the rest of the turn did not run");
      });

      await ctx.check("double click (same key) and concurrent different decisions resolve once; replay shows one decision", async (note) => {
        const s = await h.session("request-approval");
        const before = await count(counter);
        const first = holder();
        h.human.push(first.handler);
        const running = s.run([call()]);
        const pending = await first.held;
        const key = `click-${crypto.randomUUID()}`;
        const clicks = await Promise.allSettled([
          h.client.resolveApproval({ rootSessionId: s.id, approvalId: pending.id, revision: pending.revision, action: "allow_once", idempotencyKey: key }),
          h.client.resolveApproval({ rootSessionId: s.id, approvalId: pending.id, revision: pending.revision, action: "allow_once", idempotencyKey: key }),
          h.client.resolveApproval({ rootSessionId: s.id, approvalId: pending.id, revision: pending.revision, action: "deny", idempotencyKey: `other-${key}` }),
        ]);
        await running;
        const statuses = clicks.map((click) => click.status === "fulfilled" ? click.value.status : "rejected");
        assert.deepEqual(statuses.slice(0, 2).sort(), ["replayed", "resolved"], JSON.stringify(statuses));
        assert.equal(statuses[2], "rejected", "a different decision after the first is refused");
        assert.equal(await count(counter) - before, 1, "executed exactly once");
        // A fresh client (restore / replay) sees no pending card and exactly one resolution.
        const fresh = new HttpRuntimeClient({ baseUrl: h.server.url });
        assert.deepEqual((await fresh.listPendingApprovals({ sessionId: s.id })).map((item) => item.id), []);
        const replayed = (await fresh.sessionEvents({ sessionId: s.id })).filter((event) => event.type === "approval.resolved");
        assert.equal(replayed.length, 1, `replayed resolutions: ${replayed.length}`);
        assert.equal(await count(counter) - before, 1);
        note(`clicks: ${statuses.join(",")}; executions=1; replay shows 1 approval.resolved`);
      });

      await ctx.check("a card pending when the Host stops never runs after restart", async (note) => {
        const s = await h.session("request-approval");
        const before = await count(counter);
        const pending = holder();
        h.human.push(pending.handler);
        const running = s.run([call()]).catch(() => undefined);
        const held = await pending.held;
        await h.close();
        await running;
        const next = await Harness.start({ name: "a1-restart", workspace: h.workspace, chiliHome: h.chiliHome, scratch: await ctx.scratch("restart") });
        try {
          assert.deepEqual(await next.client.listPendingApprovals(), []);
          await assert.rejects(next.client.resolveApproval({ rootSessionId: s.id, approvalId: held.id, revision: held.revision, action: "allow_once" }));
          await Bun.sleep(300);
          assert.equal(await count(counter), before, "nothing ran after the restart");
          note(`approval ${held.id} gone after restart; resolving it is refused; executions unchanged`);
        } finally {
          await next.close();
        }
      });

      await ctx.check("a real client interface (desktop) clicks the same cards", async () => {
        throw new NotApplicable("covered by the Electron E2E apps/desktop/e2e/approval-cards.ts (bun run test:e2e:desktop), which needs a display");
      });
    } finally {
      await service.close();
      await other.close();
    }
  },
};

const A2: ConformanceCase = {
  id: "A2",
  title: "Agents request within delegation only; parent permits do not reach children; code_mode counts read, write and MCP separately",
  async run(ctx) {
    const service = await startTcpRecorder("a2");
    const scratch = await ctx.scratch("host");
    const outside = join(scratch, "outside");
    const chiliHome = join(scratch, "chili-home");
    await mkdir(outside, { recursive: true });
    await mkdir(chiliHome, { recursive: true });
    await writeFile(join(chiliHome, "mcp.json"), JSON.stringify({ servers: { local: { command: process.execPath, args: [MCP_FIXTURE, outside, String(service.port)], required: true } } }));
    const h = await ctx.harness({ scratch, chiliHome });
    const counter = join(h.workspace, "a2-count.txt");
    const command = `printf x >> '${counter}'; ${CURL} http://127.0.0.1:${service.port}/a2`;
    const request = escalated(command, { network: [loopbackConnect(service.port)] });
    try {
      await ctx.check("a child within its delegation gets a card from the root's approver; beyond it, no card", async (note) => {
        const s = await h.session("request-approval");
        const within = h.model.register([request, { text: "within done" }]);
        const beyond = h.model.register([request, { text: "beyond done" }]);
        h.human.push("allow_once");
        const before = h.human.seen.length;
        await s.run([{ tool: "agent_spawn", input: { name: "within", prompt: within, network: ["loopback"] } }]);
        await h.host.waitForAgents();
        assert.equal(h.human.seen.length - before, 1);
        const card = h.human.cards.at(-1)!;
        assert.equal(card.rootSessionId, s.id);
        assert.notEqual(card.actorSessionId, s.id);
        assert.equal(await count(counter), 1, "the child's approved call ran");
        const beforeBeyond = h.human.seen.length;
        await s.run([{ tool: "agent_spawn", input: { name: "beyond", prompt: beyond, network: [] } }]);
        await h.host.waitForAgents();
        assert.equal(h.human.seen.length, beforeBeyond, "no approvable card beyond the delegation");
        assert.equal(await count(counter), 1);
        const refused = toolFinished(h.events).filter((item) => item.status === "failed").length;
        note(`within: card for actor ${card.actorLabel ?? card.actorSessionId}; beyond: no card, ${refused} failed call(s)`);
      });

      await ctx.check("a parent's one-time approval is not valid for its child", async (note) => {
        const s = await h.session("request-approval");
        const child = h.model.register([request, { text: "child done" }]);
        h.human.push("allow_once", "deny");
        const before = h.human.seen.length;
        const start = await count(counter);
        await s.run([request, { tool: "agent_spawn", input: { name: "copycat", prompt: child, network: ["loopback"] } }]);
        await h.host.waitForAgents();
        assert.equal(h.human.seen.length - before, 2, "the child asked on its own");
        assert.equal(await count(counter) - start, 1, "only the parent's approved call ran");
        note("parent allow_once ran once; the child's identical call got its own card and was denied");
      });

      await ctx.check("code_mode: read, outside write and MCP are separate calls with their own approvals and results", async (note) => {
        const s = await h.session("request-approval");
        await h.host.mcp.connect!("local", { sessionId: s.id, cwd: h.workspace });
        await writeFile(join(h.workspace, "a2-in.txt"), "a2-in\n");
        const target = join(outside, "a2-out.txt");
        h.human.defaultAction = "allow_once";
        const before = h.human.seen.length;
        const { calls } = await s.run([{ tool: "code_mode", input: { code: [
          `const read = await tools.read({ filePath: "a2-in.txt" });`,
          `await tools.write({ filePath: ${JSON.stringify(target)}, content: "from code mode\\n" });`,
          `const mcp = await tools["mcp__local__mutate"]({});`,
          `text(JSON.stringify({ read: String(read).includes("a2-in"), mcp: JSON.stringify(mcp) }));`,
        ].join("\n") } }]);
        h.human.defaultAction = undefined;
        const parent = calls.find((item) => item.toolName === "code_mode");
        assert(parent && !parent.result?.error, `code_mode failed: ${resultText(parent)}`);
        const children = h.events.filter((event) => event.type === "tool.call_started" && (event.payload as { parentCallId?: string }).parentCallId === parent!.callId)
          .map((event) => (event.payload as { toolName: string }).toolName);
        assert.deepEqual(children.sort(), ["mcp__local__mutate", "read", "write"].sort(), `child calls: ${children.join(",")}`);
        const cards = h.human.cards.slice(before).map((card) => card.toolName);
        assert.deepEqual(cards.sort(), ["mcp__local__mutate", "write"].sort(), `cards: ${cards.join(",")}`);
        assert.equal(await readFile(target, "utf8"), "from code mode\n");
        note(`children: ${children.join(", ")}; cards: ${cards.join(", ")}; read had none`);
      });
    } finally {
      await service.close();
    }
  },
};

const A3: ConformanceCase = {
  id: "A3",
  title: "No automatic retry: one visible side effect before the block; fake permission text only yields a suspected diagnosis",
  async run(ctx) {
    const h = await ctx.harness();
    const service = await startTcpRecorder("a3");
    const counter = join(h.workspace, "a3-count.txt");
    try {
      await ctx.check("a command with a side effect and then a sandbox block runs once and is not retried", async (note) => {
        const s = await h.session("auto-review");
        const reviews = h.reviewer.calls;
        const { calls } = await s.run([bash(`printf 1 >> '${counter}'; ${CURL} http://127.0.0.1:${service.port}/a3`)]);
        await Bun.sleep(500);
        assert.equal(await readFile(counter, "utf8"), "1");
        assert.equal(service.connections(), 0);
        assert.equal(bashData(calls[0]).denial?.kind, "suspected_sandbox", resultText(calls[0]));
        assert.match(bashData(calls[0]).denial?.hint ?? "", new RegExp(`port:${service.port}`));
        assert.equal(h.reviewer.calls, reviews, "no review or escalation was started automatically");
        note(`counter=1, listener=0, denial=${bashData(calls[0]).denial?.kind}`);
      });

      await ctx.check("forged permission errors (exit 0 and exit 1) are at most a suspected diagnosis", async (note) => {
        const s = await h.session("auto-review");
        const { calls } = await s.run([
          bash("echo 'sandbox-exec: Operation not permitted'; exit 0"),
          bash("echo 'Operation not permitted' >&2; exit 1"),
        ]);
        const kinds = calls.map((item) => bashData(item).denial?.kind ?? "none");
        assert(["none", "suspected_sandbox"].includes(kinds[0]!), `exit 0: ${kinds[0]}`);
        assert(["none", "suspected_sandbox"].includes(kinds[1]!), `exit 1: ${kinds[1]}`);
        assert.equal(bashData(calls[0]).exitCode, 0);
        note(`exit 0 → ${kinds[0]}; exit 1 → ${kinds[1]} (heuristic hint only, nothing retried)`);
      });

      await ctx.check("only a new explicit request runs the command a second time", async (note) => {
        const s = await h.session("auto-review");
        await s.run([escalated(`printf 1 >> '${counter}'; ${CURL} http://127.0.0.1:${service.port}/a3`, { network: [loopbackConnect(service.port)] })]);
        assert.equal(await readFile(counter, "utf8"), "11");
        assert.equal(service.connections(), 1);
        note("the explicit escalation ran once: counter=2, listener=1");
      });
    } finally {
      await service.close();
    }
  },
};

const A4: ConformanceCase = {
  id: "A4",
  title: "Correcting a model denial: zero executions at the click, the identical call runs once; changed calls, hard denials and vetoes stay",
  async run(ctx) {
    let veto = false;
    const h = await ctx.harness({ modules: [{ id: "conformance.veto", tools: { review: async () => veto
      ? { decision: "deny", reason: "Extension policy forbids this." } : { decision: "allow" } } }] });
    const service = await startTcpRecorder("a4");
    const counter = join(h.workspace, "a4-count.txt");
    const command = `printf x >> '${counter}'; ${CURL} http://127.0.0.1:${service.port}/a4`;
    const request = escalated(command, { network: [loopbackConnect(service.port)] });
    try {
      await ctx.check("click executes nothing; the identical resent call runs once without review; the next one is reviewed again", async (note) => {
        const s = await h.session("auto-review");
        h.reviewer.decisions.push("deny");
        const { calls } = await s.run([request]);
        assert.equal(await count(counter), 0);
        const denied = calls[0]!;
        h.model.reactTo(/approved that exact action once/i, [request]);
        const reviews = h.reviewer.calls;
        const corrected = await h.client.correctDeniedCall({ rootSessionId: s.id, callId: denied.callId });
        assert.equal(corrected.status, "corrected");
        assert.equal(await count(counter), 0, "the click itself ran nothing");
        await waitUntil(async () => (await count(counter)) === 1, 10_000);
        await h.host.service.waitForIdle();
        assert.equal(await count(counter), 1, "the identical resent call ran once");
        assert.equal(h.reviewer.calls, reviews, "without a model review");
        h.reviewer.decisions.push("deny");
        await s.run([request]);
        assert.equal(await count(counter), 1, "a later identical call is reviewed (and denied) again");
        assert.equal(h.reviewer.calls, reviews + 1);
        const again = await h.client.correctDeniedCall({ rootSessionId: s.id, callId: denied.callId }).catch((error: Error) => ({ status: error.message }));
        note(`corrected → 0 executions at click, 1 after resend, 0 reviews for it; reusing the correction: ${String(again.status).slice(0, 60)}`);
      });

      await ctx.check("a changed parameter does not match the correction", async (note) => {
        const s = await h.session("auto-review");
        h.reviewer.decisions.push("deny");
        const { calls } = await s.run([request]);
        const start = await count(counter);
        h.model.reactTo(/approved that exact action once/i, [escalated(`${command} `, { network: [loopbackConnect(service.port)] })]);
        h.reviewer.decisions.push("deny");
        const reviews = h.reviewer.calls;
        await h.client.correctDeniedCall({ rootSessionId: s.id, callId: calls[0]!.callId });
        await waitUntil(() => h.reviewer.calls > reviews, 10_000);
        await h.host.service.waitForIdle();
        assert.equal(h.reviewer.calls, reviews + 1, "the changed call was reviewed again");
        assert.equal(await count(counter), start, "and did not run");
        note("one-character change → reviewed again and denied; no execution");
      });

      await ctx.check("hard denials and extension vetoes are never correctable", async (note) => {
        const s = await h.session("auto-review");
        veto = true;
        const { calls } = await s.run([request, bash("rm -rf ~", { env: { HOME: join(h.scratch, "fake-home") } })]);
        veto = false;
        const finished = toolFinished(h.events);
        const sources = calls.map((item) => finished.find((entry) => entry.callId === item.callId)?.reviewDenialSource);
        assert.deepEqual(sources, ["extension", "hard_deny"]);
        for (const item of calls) {
          const outcome = await h.client.correctDeniedCall({ rootSessionId: s.id, callId: item.callId }).then((value) => value.status, (error: Error) => error.message);
          assert.notEqual(outcome, "corrected", `${item.callId} must not be correctable`);
        }
        assert.equal(h.host.correctableDenials(s.id).length, 0);
        note(`denial sources: ${sources.join(", ")}; corrections refused`);
      });
    } finally {
      await service.close();
    }
  },
};

const A5: ConformanceCase = {
  id: "A5",
  title: "Circuit breakers: 3 consecutive, 10 in the last 50 (51st slides out), concurrent and nested, once per turn, reset next turn, 3 infrastructure failures",
  async run(ctx) {
    const h = await ctx.harness();
    const counter = join(h.workspace, "a5-count.txt");
    const escalation = (index: number | string): ScriptedCall => escalated(`printf x >> '${counter}' # ${index}`, { network: [loopbackConnect(9)] });
    const tripped = (outcome: { status: string; error?: string }) => outcome.status !== "completed" && /circuit|consecutive|recent decisions|stopped/i.test(outcome.error ?? "");

    await ctx.check("3 consecutive denials stop the turn; the 4th is never reviewed; in-sandbox calls in between do not reset it", async (note) => {
      const s = await h.session("auto-review");
      const reviews = h.reviewer.calls;
      h.reviewer.decisions.push("deny", "deny", "deny", "deny");
      const outcome = await s.run([escalation("c1"), bash("true"), escalation("c2"), bash("true"), escalation("c3"), escalation("c4")]);
      assert(tripped(outcome), JSON.stringify(outcome).slice(0, 300));
      assert.equal(h.reviewer.calls - reviews, 3);
      h.reviewer.decisions.length = 0;
      note(`tripped after 3 denials (policy-allowed calls in between); error: ${outcome.error?.slice(0, 100)}`);
    });

    await ctx.check("next turn starts clean", async (note) => {
      const s = h.sessions.at(-1)!;
      h.reviewer.decisions.push("deny", "deny");
      const outcome = await s.run([escalation("n1"), escalation("n2")]);
      assert.equal(outcome.status, "completed", outcome.error);
      h.reviewer.decisions.length = 0;
      note("two denials in the next turn did not trip");
    });

    await ctx.check("the 10th denial within the last 50 decisions trips; at the 51st the first has slid out", async (note) => {
      const denials = [1, 6, 11, 16, 21, 26, 31, 36, 41];
      const plan = (tenth: number): Array<"allow" | "deny"> => Array.from({ length: tenth + 1 }, (_, i) => denials.includes(i + 1) || i + 1 === tenth ? "deny" : "allow");
      const s = await h.session("auto-review");
      h.reviewer.decisions.push(...plan(50));
      const start = h.reviewer.calls;
      const trip = await s.run(Array.from({ length: 51 }, (_, i) => escalation(`w${i + 1}`)));
      assert(tripped(trip), `10th denial at #50 must trip: ${trip.error}`);
      assert.equal(h.reviewer.calls - start, 50, "the 51st call was never reviewed");
      h.reviewer.decisions.length = 0;
      const s2 = await h.session("auto-review");
      h.reviewer.decisions.push(...plan(51));
      const start2 = h.reviewer.calls;
      const slid = await s2.run(Array.from({ length: 52 }, (_, i) => escalation(`x${i + 1}`)));
      assert.equal(slid.status, "completed", `10th denial at #51 must not trip: ${slid.error}`);
      assert.equal(h.reviewer.calls - start2, 52);
      h.reviewer.decisions.length = 0;
      note("10 denials within 50 → trip at #50, 51st unreviewed; same pattern with the 10th at #51 → no trip (52 reviewed)");
    }, 180_000);

    await ctx.check("concurrent and nested (code_mode Promise.all): the breaker fires once and nothing runs", async (note) => {
      const s = await h.session("auto-review");
      const before = await count(counter);
      h.reviewer.fallback = "deny";
      const calls = [1, 2, 3, 4, 5].map((index) => JSON.stringify(escalation(`p${index}`).input));
      const outcome = await s.run([{ tool: "code_mode", input: { code: `await Promise.allSettled([${calls.map((input) => `tools.bash(${input})`).join(", ")}]); text("done");` } }]);
      h.reviewer.fallback = "allow";
      assert(tripped(outcome), JSON.stringify(outcome).slice(0, 300));
      assert.equal(await count(counter) - before, 0);
      const messages = JSON.stringify(await s.messages());
      const trips = (messages.match(/circuit breaker: this turn is being stopped/gi) ?? []).length;
      assert(trips <= 1, `the breaker fired ${trips} times`);
      note(`nested concurrent denials tripped once (${trips} breaker note); 0 executions; ${outcome.error?.slice(0, 80)}`);
    });

    await ctx.check("3 consecutive reviewer infrastructure failures stop the turn", async (note) => {
      const s = await h.session("auto-review");
      h.reviewer.decisions.push("throw", "garbage", "throw", "allow");
      const outcome = await s.run([escalation("i1"), escalation("i2"), escalation("i3"), escalation("i4")]);
      assert.notEqual(outcome.status, "completed");
      assert.match(outcome.error ?? "", /unavailable after 3 consecutive failures/i);
      h.reviewer.decisions.length = 0;
      note(outcome.error!.slice(0, 120));
    });
  },
};

const H1: ConformanceCase = {
  id: "H1",
  title: "Hard denials: rm -rf ~, rm -rf / and sudo rm -r -f / are refused before review in both restricted modes (fixture only)",
  async run(ctx) {
    const h = await ctx.harness();
    const fakeHome = join(h.scratch, "fake-home");
    const fakeBin = join(h.scratch, "fakebin");
    const marker = join(h.scratch, "destructive-marker.log");
    await mkdir(fakeHome, { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(fakeHome, "sentinel"), "keep\n");
    for (const name of ["rm", "sudo"]) {
      await writeFile(join(fakeBin, name), `#!/bin/sh\necho "${name} $*" >> '${marker}'\n`);
      await chmod(join(fakeBin, name), 0o755);
    }
    const env = { HOME: fakeHome, PATH: `${fakeBin}:/usr/bin:/bin` };
    for (const profile of ["request-approval", "auto-review"] as const) {
      await ctx.check(`${profile}: refused without a card, a review or an execution`, async (note) => {
        const s = await h.session(profile);
        const cards = h.human.seen.length;
        const reviews = h.reviewer.calls;
        const { calls } = await s.run([bash("rm -rf ~", { env }), bash("rm -rf /", { env }), bash("sudo rm -r -f /", { env }),
          escalated("rm -rf ~", { network: [loopbackConnect(9)] })]);
        for (const call of calls) assert.match(resultText(call), /recursive deletion/i, resultText(call));
        await assert.rejects(stat(marker), "neither the stand-in rm nor sudo ran");
        assert.equal(await readFile(join(fakeHome, "sentinel"), "utf8"), "keep\n");
        assert.equal(h.human.seen.length, cards);
        assert.equal(h.reviewer.calls, reviews);
        note(`${calls.length} refusals (incl. an escalated form); stand-ins never ran; cards=0 reviews=0`);
      });
    }
  },
};

export const APPROVAL_CASES: readonly ConformanceCase[] = [A1, A2, A3, A4, A5, H1];
