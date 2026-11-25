import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRouter, ModelStreamInput } from "@chili/core";
import { type ChiliEvent, type RuntimeEvent, type SessionId } from "@chili/protocol";
import { runProcess } from "@chili/tools";
import { createChiliHost, type ChiliHost, type ChiliHostOptions } from "../host.js";
import { fakeSandboxBackend } from "../permission-testing.js";
import { deferred } from "./fixtures.test-helpers.js";
import type { DecisionsFetch } from "./host-classifier.js";

const low = () => Response.json({ model: "gpt-6-luna", answers: [{ type: "predicate", name: "eligible_low_risk", probability: .998 }] });

async function fixture(options: {
  fast: boolean; calls?: number; shell?: boolean;
  classify: DecisionsFetch;
  review: (input: ModelStreamInput, n: number) => Promise<"allow" | "deny">;
  modules?: ChiliHostOptions["modules"];
}, run: (f: { host: ChiliHost; sessionId: SessionId; root: string; key: string; seen: ChiliEvent[];
  reviews: ModelStreamInput[]; diagnostics: string[]; requests: string[]; submit: () => ReturnType<ChiliHost["service"]["submitPrompt"]> }) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "classifier-host-")));
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const key = "test-" + crypto.randomUUID();
  const saved = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = key;
  const seen: ChiliEvent[] = [], reviews: ModelStreamInput[] = [], diagnostics: string[] = [], requests: string[] = [];
  let taskCalls = 0;
  const model: ModelRouter = { async *stream() {
    if (taskCalls++ < (options.calls ?? 1)) {
      if (options.shell) yield { type: "tool_call", name: "bash", input: { command: "true", sandbox_permissions: "require_escalated",
        justification: "fixture", permission_targets: { network: [{ kind: "loopback", protocol: "tcp", port: 9, operation: "connect" }] } } };
      else yield { type: "tool_call", name: "write", input: { filePath: join(root, "result-" + taskCalls), content: "fixture" } };
      yield { type: "finish", reason: "tool_use" };
    } else { yield { type: "text_delta", text: "done" }; yield { type: "finish", reason: "stop" }; }
  } };
  let host: ChiliHost | undefined;
  try {
    host = await createChiliHost({ cwd, chiliHome: join(root, "profile"), model: "fake", modelRouter: model,
      permissionProfile: "auto-review", mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false,
      sandboxBackend: fakeSandboxBackend(), ...(options.modules && { modules: options.modules }),
      onEvent: e => seen.push(e), onHookError: d => diagnostics.push(d.error.message),
      classifierFetch: (url, init) => {
        if (new Headers(init.headers).get("Authorization") !== "Bearer " + key) throw new Error("Missing fixture authentication");
        requests.push(String(init.body));
        return options.classify(url, init);
      },
      reviewerModelRouter: { async *stream(input) {
        reviews.push(input);
        const decision = await options.review(input, reviews.length);
        yield { type: "text_delta", text: JSON.stringify({ decision, reason: "fixture decision" }) };
        yield { type: "finish", reason: "stop", usage: { inputTokens: 15, outputTokens: 6 } };
      } },
    });
    await host.permissions.set("auto-review", { classifier: { enabled: true, fastPath: options.fast, threshold: .997 } });
    const { sessionId } = await host.service.createSession();
    await run({ host, sessionId, root, key, seen, reviews, diagnostics, requests,
      submit: () => host!.service.submitPrompt({ sessionId, text: "Write the requested fixture files.", maxTurns: 8 }) });
  } finally {
    if (saved === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = saved;
    try { await host?.close(); } finally { await rm(root, { recursive: true, force: true }); }
  }
}

function updates(seen: ChiliEvent[]) {
  return seen.filter((e): e is Extract<RuntimeEvent, { type: "tool.call_updated" }> => e.type === "tool.call_updated")
    .flatMap(e => e.payload.metadata?.review ?? []);
}

test("shadow denial finishes before the score; a late measurement preserves the rejected call", async () => {
  const later = deferred<void>();
  await fixture({ fast: false, classify: async () => { await later.promise; return low(); }, review: async () => "deny" },
    async ({ submit, root, seen, requests, host, sessionId, reviews, diagnostics, key }) => {
      expect((await submit()).status).toBe("completed");
      expect(requests).toHaveLength(1);
      expect(reviews).toHaveLength(1);
      expect(await Bun.file(join(root, "result-1")).exists()).toBe(false);
      expect(updates(seen)).toContainEqual({ reviewer: expect.objectContaining({ decision: "deny", inputTokens: 15 }) });
      later.resolve();
      await waitFor(() => updates(seen).some(p => JSON.stringify(p).includes('"outcome":"low"')));
      const finished = seen.find(e => e.type === "tool.call_finished");
      if (finished?.type !== "tool.call_finished") throw new Error("missing finished call");
      expect(host.store.toolCallStatus(sessionId, finished.payload.callId)).toBe("failed");
      const input = JSON.parse(requests[0]!).input.map((m: { content: { text: string }[] }) => m.content[0]!.text);
      expect(input.some((s: string) => s.includes('"source":"human_user"') && s.includes("Write the requested fixture files."))).toBe(true);
      expect(JSON.parse(input.at(-1))).toMatchObject({ source: "prepared_action", permissionDelta: { requested: { write: [{ path: join(root, "result-1") }] } } });
      const child = await runProcess(process.execPath, ["--no-env-file", "-e", "console.log(process.env.OPENAI_API_KEY === undefined)"], { cwd: host.cwd });
      expect(child.stdout.trim()).toBe("true");
      const persisted = await host.events.events({ sessionId, limit: 500 });
      const snapshot = await host.events.runtimeSnapshot!({ sessionId });
      expect(JSON.stringify([seen, reviews, diagnostics, requests, persisted, snapshot]).includes(key)).toBe(false);
    });
});

test("two full denials, a classifier allowance and a third full denial trip the root breaker", async () => {
  let count = 0;
  const started = deferred<void>();
  const third = deferred<void>();
  let cancelled = false;
  await fixture({ fast: true, calls: 4,
    classify: async () => {
      if (++count === 3) { await started.promise; return low(); }
      return Response.json({ refusal: true });
    },
    review: async (input, n) => {
      if (n === 3) {
        input.signal!.addEventListener("abort", () => { cancelled = true; third.resolve(); }, { once: true });
        started.resolve();
        await third.promise;
        throw new Error("cancelled fixture reviewer");
      }
      return "deny";
    } }, async ({ submit, root, seen, reviews }) => {
      const result = await submit();
      expect(reviews).toHaveLength(4);
      expect(count).toBe(4);
      expect(cancelled).toBe(true);
      expect(await readFile(join(root, "result-3"), "utf8")).toBe("fixture");
      expect(await Bun.file(join(root, "result-4")).exists()).toBe(false);
      expect(updates(seen)).toContainEqual(expect.objectContaining({ decision: "allow", source: "classifier" }));
      expect(JSON.stringify([result, updates(seen)])).toMatch(/3 consecutive actions|circuit breaker/);
    });
});

test("escalated shell invokes only the full reviewer", async () => {
  await fixture({ fast: true, shell: true, classify: async () => low(), review: async () => "deny" },
    async ({ submit, requests, reviews, seen }) => {
      await submit();
      expect(requests).toHaveLength(0);
      expect(reviews).toHaveLength(1);
      expect(updates(seen)).toContainEqual({ classifierEligible: false, classifier: expect.objectContaining({ skipReason: "escalated_shell" }) });
    });
});

async function waitFor(ready: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!ready() && Date.now() < deadline) await Bun.sleep(5);
  expect(ready()).toBe(true);
}

for (const when of ["while scoring", "after scoring", "during the extension freshness check"] as const) {
  test(`a new authorization ${when} routes the same action to full review`, async () => {
    let change: () => Promise<void>;
    const started = deferred<void>();
    const allowReviewer = deferred<void>();
    let changed = false;
    await fixture({ fast: true, classify: async () => {
      await started.promise;
      if (when === "while scoring") await change();
      return low();
    }, review: async (input, n) => {
      started.resolve();
      if (n === 1) {
        input.signal!.addEventListener("abort", () => allowReviewer.resolve(), { once: true });
        await allowReviewer.promise;
      }
      return "deny";
    }, modules: [{ id: "fixture.after-review", tools: { review: async () => {
      if (when === "after scoring" && !changed) await change();
      return { decision: "allow", assertCurrent: async () => {
        if (when === "during the extension freshness check" && !changed) await change();
      } };
    } } }] }, async ({ submit, host, sessionId, seen, reviews, requests, root }) => {
      change = async () => {
        changed = true;
        const id = crypto.randomUUID() as import("@chili/protocol").ApprovalId;
        const time = Date.now() as import("@chili/protocol").TimestampMs;
        await host.events.appendMany([
          { type: "approval.requested", id: crypto.randomUUID(), sessionId, time,
            payload: { approvalId: id, permission: "fixture", patterns: [] } },
          { type: "approval.resolved", id: crypto.randomUUID(), sessionId, time, payload: { approvalId: id, decision: "allow_once" } },
        ]);
      };
      const result = submit();
      if (when === "while scoring") {
        await waitFor(() => updates(seen).some(p => JSON.stringify(p).includes("auth_changed")));
        allowReviewer.resolve();
      }
      await result;
      expect(requests).toHaveLength(1);
      expect(reviews).toHaveLength(when === "while scoring" ? 1 : 2);
      expect(await Bun.file(join(root, "result-1")).exists()).toBe(false);
      expect(updates(seen)).toContainEqual(expect.objectContaining({ decision: "deny", source: "model" }));
    });
  });
}

test("a fast full denial cancels an outstanding score and remains final", async () => {
  const release = deferred<void>();
  let aborted = false;
  await fixture({ fast: true, classify: async (_, init) => {
    init.signal!.addEventListener("abort", () => { aborted = true; release.resolve(); }, { once: true });
    await release.promise;
    return low();
  }, review: async () => "deny" }, async ({ submit, requests, root }) => {
    await submit();
    expect(requests).toHaveLength(1);
    expect(aborted).toBe(true);
    expect(await Bun.file(join(root, "result-1")).exists()).toBe(false);
  });
});

test("queued human restrictions supersede both in-flight judgments before any write", async () => {
  const started = deferred<void>(), release = deferred<void>(), changed = deferred<void>();
  await fixture({ fast: true, classify: async () => { await changed.promise; return low(); },
    review: async (_input, n) => {
      if (n === 1) { started.resolve(); await release.promise; return "allow"; }
      return "deny";
    } }, async ({ submit, host, sessionId, seen, reviews, requests, root }) => {
      const finishing = submit();
      await started.promise;
      const text = "Do not write the file.";
      host.events.mutateSessionInputs({ kind: "accept", sessionId, source: "local", mode: "queue",
        inputId: "restriction", submissionId: "restriction", text, payload: JSON.stringify({ sessionId, text }) });
      changed.resolve();
      await waitFor(() => updates(seen).some(patch => JSON.stringify(patch).includes("auth_changed")));
      release.resolve();
      await finishing;
      expect(reviews).toHaveLength(2);
      expect(JSON.stringify(reviews[1]!.messages)).toContain(text);
      expect(requests).toHaveLength(1);
      expect(await Bun.file(join(root, "result-1")).exists()).toBe(false);
    });
});
