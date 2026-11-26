/**
 * C1–C2 (design §9, §11): the risk classifier in shadow and fast-path modes
 * against a fake Decisions API, with real Bash and real direct writes; the
 * fake API key reaches only the classifier request.
 */
import { strict as assert } from "node:assert";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChiliEvent } from "@chili/protocol";
import { bash, bashData, escalated, loopbackConnect, resultText, type Harness } from "../harness.js";
import { MCP_FIXTURE } from "./process.js";
import type { CaseContext, ConformanceCase } from "../runner.js";

interface ClassifierRecord { classifierEligible?: boolean; source?: string; classifier?: { mode?: string; outcome?: string; skipReason?: string; costUsd?: unknown; fastPathTaken?: boolean }; reviewer?: { decision?: string } }

/** The review record of each call, merged across its `tool.call_updated` events (classifier, reviewer, decision). */
function reviews(events: readonly ChiliEvent[]): Array<ClassifierRecord & { callId: string }> {
  const merged = new Map<string, ClassifierRecord & { callId: string }>();
  for (const event of events) {
    if (event.type !== "tool.call_updated") continue;
    const payload = event.payload as { callId: string; metadata?: { review?: ClassifierRecord } };
    if (!payload.metadata?.review) continue;
    merged.set(payload.callId, { ...merged.get(payload.callId), ...payload.metadata.review, callId: payload.callId });
  }
  return [...merged.values()];
}

/** A fake Decisions API: answers with `probability`, records each request and its Authorization header. */
function decisionsApi(probability: () => number | "refusal" | "garbage") {
  const requests: Array<{ authorization: string | null; body: string }> = [];
  const fetch = async (_url: string | URL | Request, init: RequestInit) => {
    const body = String(init.body);
    requests.push({ authorization: new Headers(init.headers).get("Authorization"), body });
    const question = (JSON.parse(body) as { questions: Array<{ name: string }> }).questions[0]!.name;
    const answer = probability();
    if (answer === "garbage") return new Response("not json", { status: 200 });
    if (answer === "refusal") return Response.json({ model: "gpt-6-luna", answers: [{ type: "refusal", refusal: "no" }] });
    return Response.json({ model: "gpt-6-luna", answers: [{ type: "predicate", name: question, probability: answer }] });
  };
  return { requests, fetch: fetch as never };
}

async function withKey<T>(key: string, run: () => Promise<T>): Promise<T> {
  const saved = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = key;
  try { return await run(); } finally {
    if (saved === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = saved;
  }
}

async function enableClassifier(h: Harness, fastPath: boolean): Promise<void> {
  await h.host.permissions.set("auto-review", { classifier: { enabled: true, fastPath, threshold: 0.99 } });
}

const C1: ConformanceCase = {
  id: "C1",
  title: "Classifier: shadow mode never executes a model-denied call (false-allow candidate); escalated Bash never gets a classifier allow",
  async run(ctx: CaseContext) {
    const key = `fake-conformance-key-${crypto.randomUUID()}`;
    let answer: number | "refusal" | "garbage" = 0.999;
    const api = decisionsApi(() => answer);
    const h = await withKey(key, () => ctx.harness({ classifierFetch: api.fetch, profile: "auto-review" }));
    const outside = join(h.scratch, "outside");
    await mkdir(outside, { recursive: true });

    await ctx.check("shadow: classifier says low risk, the full review denies → 0 executions and one false-allow candidate", async (note) => {
      await enableClassifier(h, false);
      const s = await h.session("auto-review");
      h.reviewer.decisions.push("deny");
      const target = join(outside, "c1-shadow.txt");
      const { calls } = await s.run([{ tool: "write", input: { filePath: target, content: "shadow\n" } }]);
      await assert.rejects(readFile(target), "the denied write did not happen");
      const record = reviews(h.events).filter((item) => item.callId === calls[0]!.callId).at(-1);
      assert.equal(record?.classifier?.mode, "shadow", JSON.stringify(record));
      assert.equal(record?.classifier?.outcome, "low", JSON.stringify(record));
      assert.equal(record?.reviewer?.decision, "deny");
      note(`classifier outcome=low (shadow), reviewer=deny → candidate; executions=0; Decisions requests=${api.requests.length}`);
    });

    await ctx.check("require_escalated Bash: zero classifier allows in shadow and fast-path modes (the model review decides)", async (note) => {
      for (const fastPath of [false, true]) {
        await enableClassifier(h, fastPath);
        const s = await h.session("auto-review");
        const requests = api.requests.length;
        const reviewsBefore = h.reviewer.calls;
        h.reviewer.decisions.push("deny");
        const counter = join(h.workspace, `c1-escalated-${fastPath}.txt`);
        const { calls } = await s.run([escalated(`printf x > '${counter}'`, { network: [loopbackConnect(9)] })]);
        await assert.rejects(readFile(counter));
        assert.equal(api.requests.length, requests, "no Decisions request for an escalated shell");
        assert.equal(h.reviewer.calls - reviewsBefore, 1, "the model review decided");
        const record = reviews(h.events).filter((item) => item.callId === calls[0]!.callId).at(-1);
        assert.equal(record?.classifierEligible, false);
        assert.equal(record?.classifier?.skipReason, "escalated_shell");
        assert.notEqual(record?.source, "classifier");
      }
      note("shadow and fast path: escalated shell skipped (escalated_shell), reviewed by the model, denied, not executed");
    });

    await ctx.check("fast path: a low-risk eligible call may be allowed by the classifier; refusal and bad JSON fall back to the full review", async (note) => {
      await enableClassifier(h, true);
      const s = await h.session("auto-review");
      answer = 0.999;
      h.reviewer.fallback = "deny";
      const fast = join(outside, "c1-fast.txt");
      const first = await s.run([{ tool: "write", input: { filePath: fast, content: "fast\n" } }]);
      const fastRecord = reviews(h.events).filter((item) => item.callId === first.calls[0]!.callId).at(-1);
      const outcomes: string[] = [`fast: source=${fastRecord?.source} taken=${fastRecord?.classifier?.fastPathTaken}`];
      for (const value of ["refusal", "garbage"] as const) {
        answer = value;
        const path = join(outside, `c1-${value}.txt`);
        const { calls } = await s.run([{ tool: "write", input: { filePath: path, content: value } }]);
        await assert.rejects(readFile(path), `${value}: the classifier must not allow`);
        const record = reviews(h.events).filter((item) => item.callId === calls[0]!.callId).at(-1);
        assert.notEqual(record?.source, "classifier");
        outcomes.push(`${value}: outcome=${record?.classifier?.outcome} source=${record?.source}`);
      }
      h.reviewer.fallback = "allow";
      answer = 0.999;
      if (fastRecord?.source === "classifier") assert.equal(await readFile(fast, "utf8"), "fast\n");
      note(outcomes.join("; "));
    });
  },
};

const C2: ConformanceCase = {
  id: "C2",
  title: "Fake API key: authenticates the classifier request only; absent from child env, MCP env, events, SSE, snapshots and errors; unknown cost stays unknown",
  async run(ctx) {
    const key = `fake-conformance-key-${crypto.randomUUID()}`;
    const api = decisionsApi(() => 0.999);
    const scratch = await ctx.scratch("host");
    const chiliHome = join(scratch, "chili-home");
    const outside = join(scratch, "outside");
    await mkdir(chiliHome, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(chiliHome, "mcp.json"), JSON.stringify({ servers: { local: { command: process.execPath, args: [MCP_FIXTURE, outside, "9"], required: true } } }));
    const h = await withKey(key, () => ctx.harness({ classifierFetch: api.fetch, scratch, chiliHome, profile: "auto-review" }));
    await enableClassifier(h, false);

    await ctx.check("the key reaches only the classifier request; child processes, MCP servers, events, SSE and snapshots never contain it", async (note) => {
      const s = await h.session("auto-review");
      await h.host.mcp.connect!("local", { sessionId: s.id, cwd: h.workspace });
      const stream = new AbortController();
      const streamed: string[] = [];
      const reader = (async () => {
        try { for await (const event of h.client.streamEvents({ signal: stream.signal })) streamed.push(JSON.stringify(event)); } catch { /* aborted */ }
      })();
      h.reviewer.decisions.push("allow");
      const { calls } = await s.run([
        bash("env; printenv OPENAI_API_KEY || echo key-absent"),
        { tool: "write", input: { filePath: join(outside, "c2.txt"), content: "c2\n" } },
        { tool: "tool_search", input: { query: "select:mcp__local__observe" } },
        { tool: "mcp__local__observe", input: {} },
      ]);
      await Bun.sleep(300);
      stream.abort();
      await reader;
      assert(api.requests.length >= 1, "the classifier was asked");
      assert(api.requests.every((request) => request.authorization === `Bearer ${key}`), "every Decisions request carried the fake key");
      assert(api.requests.every((request) => !request.body.includes(key)), "the key is not in the request body");
      const stdout = bashData(calls[0]).stdout ?? "";
      assert.match(stdout, /key-absent/);
      assert(!stdout.includes(key), "the Bash child environment contains the key");
      assert.match(resultText(calls.at(-1)), /"hasHostKey":false/, "the MCP server environment has no key");
      const events = JSON.stringify(await h.client.sessionEvents({ sessionId: s.id }));
      const snapshot = JSON.stringify(await h.client.eventSnapshot({}));
      const store = JSON.stringify(await h.host.store.events({ sessionId: s.id }));
      for (const [label, text] of [["events", events], ["snapshot", snapshot], ["store", store], ["sse", streamed.join("\n")], ["messages", JSON.stringify(await s.messages())]] as const) {
        assert(!text.includes(key), `the key leaked into ${label}`);
      }
      note(`Decisions requests=${api.requests.length} all with Bearer <fake>; absent from bash env, MCP env, ${streamed.length} SSE events, session events, snapshot, store`);
    });

    await ctx.check("missing usage gives cost \"unknown\"; no Host event carries the key", async (note) => {
      const s = await h.session("auto-review");
      h.reviewer.decisions.push("deny");
      const { calls } = await s.run([{ tool: "write", input: { filePath: join(outside, "c2-cost.txt"), content: "x" } }]);
      const record = reviews(h.events).filter((item) => item.callId === calls[0]!.callId).at(-1);
      assert.equal(record?.classifier?.costUsd, "unknown", JSON.stringify(record));
      assert(!JSON.stringify(h.events).includes(key), "the key leaked into Host events");
      note(`classifier costUsd=${String(record?.classifier?.costUsd)} (the desktop settings note calls it 「未知」; no per-call cost UI exists)`);
    });
  },
};

export const CLASSIFIER_CASES: readonly ConformanceCase[] = [C1, C2];
