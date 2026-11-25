import { expect, test } from "bun:test";
import type { SessionId } from "@chili/protocol";
import { RuntimeSessionAccessError } from "@chili/core";
import { HttpRuntimeClient, RuntimeHttpError } from "@chili/sdk";
import type { RuntimeCorrectionController } from "./corrections-http.js";
import { createRuntimeHttpHandler, type RuntimeHttpService } from "./runtime-http.js";

const root = "session_root" as SessionId;
const child = "session_child" as SessionId;
type Outcome = Awaited<ReturnType<RuntimeCorrectionController["correctDeniedCall"]>>;

function setup(options: { withController?: boolean } = {}) {
  const calls: Array<{ rootSessionId: SessionId; callId: string; idempotencyKey?: string }> = [];
  const turnChecks: SessionId[] = [];
  let next: Outcome = { status: "corrected", callId: "call_1", actorSessionId: child };
  const controller: RuntimeCorrectionController = { async correctDeniedCall(input) { calls.push(input); return next; } };
  const service = {
    async assertSessionTurnAllowed(sessionId: SessionId) {
      turnChecks.push(sessionId);
      if (sessionId !== root) throw new RuntimeSessionAccessError(sessionId);
    },
  } as unknown as RuntimeHttpService;
  const handler = createRuntimeHttpHandler({ service, store: {} as never,
    ...(options.withController === false ? {} : { corrections: controller }) });
  const client = new HttpRuntimeClient({ baseUrl: "http://runtime.test",
    fetch: ((input: string | URL | Request, init?: RequestInit) => handler(new Request(String(input), init))) as typeof fetch });
  return { calls, turnChecks, handler, client, setNext: (outcome: Outcome) => { next = outcome; } };
}

test("correctDeniedCall posts to the root conversation's tool call and returns the correction", async () => {
  const { calls, turnChecks, client } = setup();
  expect(await client.correctDeniedCall({ rootSessionId: root, callId: "call_1" }))
    .toEqual({ status: "corrected", callId: "call_1", actorSessionId: child });
  // The desktop's call shape: a stable idempotency key per click target.
  await client.correctDeniedCall({ rootSessionId: root, callId: "call_1", idempotencyKey: "desktop_correct_call_1" });
  expect(calls).toEqual([{ rootSessionId: root, callId: "call_1" },
    { rootSessionId: root, callId: "call_1", idempotencyKey: "desktop_correct_call_1" }]);
  expect(turnChecks).toEqual([root, root]);
});

test("correction outcomes map to HTTP statuses", async () => {
  const { client, setNext, handler } = setup();
  const cases: Array<[Extract<Outcome, { message: string }>, number, string]> = [
    [{ status: "not_found", callId: "call_1", message: "not a model denial" }, 404, "correction_not_found"],
    [{ status: "used", callId: "call_1", message: "already used" }, 409, "correction_used"],
    [{ status: "unavailable", callId: "call_1", message: "conversation ended" }, 409, "correction_unavailable"],
  ];
  for (const [outcome, status, code] of cases) {
    setNext(outcome);
    const error = await client.correctDeniedCall({ rootSessionId: root, callId: "call_1" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RuntimeHttpError);
    expect(error).toMatchObject({ status, message: outcome.message });
    const raw = await handler(new Request("http://runtime.test/sessions/session_root/tool-calls/call_1/correct", { method: "POST" }));
    expect(raw.status).toBe(status);
    expect(await raw.json()).toEqual({ error: { message: outcome.message, code } });
  }
  setNext({ status: "replayed", callId: "call_1", actorSessionId: root });
  expect(await client.correctDeniedCall({ rootSessionId: root, callId: "call_1" })).toMatchObject({ status: "replayed" });
});

test("only a writer of the root conversation may correct, with an empty body", async () => {
  const { calls, handler } = setup();
  const post = (path: string, body?: string) => handler(new Request(`http://runtime.test${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body }) }));
  expect((await post("/sessions/session_child/tool-calls/call_1/correct")).status).toBe(403);
  expect((await post("/sessions/session_root/tool-calls/call_1/correct", JSON.stringify({ run: true }))).status).toBe(400);
  expect((await handler(new Request("http://runtime.test/sessions/session_root/tool-calls/call_1/correct"))).status).toBe(404);
  expect(calls).toEqual([]);
  expect((await post("/sessions/session_root/tool-calls/call_1/correct")).status).toBe(200);
  const missing = setup({ withController: false });
  expect((await missing.handler(new Request("http://runtime.test/sessions/session_root/tool-calls/call_1/correct", { method: "POST" }))).status).toBe(501);
});
