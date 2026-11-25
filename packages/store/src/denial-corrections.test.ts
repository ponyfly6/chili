import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ApprovalId, SessionId, TimestampMs, ToolCallId } from "@chili/protocol";
import { SqliteEventStore } from "./sqlite-event-store.js";

const root = "session_correction_root" as SessionId;
const denied = "toolcall_denied" as ToolCallId;

/** A model denial corrected once, with its note input accepted and claimed (the actor is executing it). */
async function corrected(store: SqliteEventStore, options: { claim?: boolean } = {}) {
  await store.append({ id: crypto.randomUUID(), type: "session.created", time: 1 as TimestampMs, sessionId: root, payload: { sessionId: root, cwd: "/repo" } });
  store.recordModelDenial({ rootSessionId: root, deniedCallId: denied, actorSessionId: root, toolName: "bash", summary: "curl localhost:9",
    fingerprint: "correction_same", time: 2 });
  const begun = store.beginDenialCorrection({ rootSessionId: root, deniedCallId: denied, approvalId: "approval_correction_1" as ApprovalId, idempotencyKey: "click", time: 3 });
  expect(begun).toMatchObject({ status: "corrected", events: [{ type: "approval.correction_recorded", payload: { deniedCallId: denied } }] });
  const accepted = store.mutateSessionInputs({ kind: "accept", sessionId: root, submissionId: "approval-correction:1", inputId: "input_note",
    mode: "queue", payload: '{"text":"note"}', text: "note", source: "approval:correction" });
  expect(accepted.input?.inputId).toBe("input_note");
  store.attachCorrectionNote({ rootSessionId: root, approvalId: "approval_correction_1" as ApprovalId, noteSessionId: root, noteInputId: "input_note" });
  if (options.claim !== false) store.mutateSessionInputs({ kind: "claim", sessionId: root, claimId: "claim_note", executionRef: "execution_note", leaseDurationMs: 60_000 });
}

const consume = (store: SqliteEventStore, callId = "toolcall_resend") => store.consumeDenialCorrection({ rootSessionId: root, actorSessionId: root,
  fingerprint: "correction_same", callId: callId as ToolCallId, time: 10 });

test("a correction survives a reopen of the store and is consumed exactly once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chili-corrections-"));
  try {
    const path = join(dir, "chili.sqlite");
    const first = new SqliteEventStore(path);
    await corrected(first);
    first.close();
    // A restarted Host opens the same store: the unused correction is still valid.
    const reopened = new SqliteEventStore(path);
    expect(reopened.denialCorrection(root, denied)).toMatchObject({ status: "pending", approvalId: "approval_correction_1", noteInputId: "input_note" });
    expect(consume(reopened)).toMatchObject({ status: "consumed", events: [{ type: "approval.correction_closed", payload: { reason: "consumed", callId: "toolcall_resend" } }] });
    // A repeated consumption is refused; a retried click with the original key replays, a new click is "used".
    expect(consume(reopened, "toolcall_again")).toBeUndefined();
    expect(reopened.beginDenialCorrection({ rootSessionId: root, deniedCallId: denied, approvalId: "approval_correction_2" as ApprovalId, idempotencyKey: "click", time: 11 }))
      .toMatchObject({ status: "replayed" });
    expect(reopened.beginDenialCorrection({ rootSessionId: root, deniedCallId: denied, approvalId: "approval_correction_3" as ApprovalId, time: 12 }))
      .toMatchObject({ status: "used" });
    expect(await reopened.events({ sessionId: root, type: "approval.correction_closed" })).toHaveLength(1);
    reopened.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("new human input after the note voids the correction; a queued note is not yet usable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chili-corrections-"));
  try {
    const store = new SqliteEventStore(join(dir, "chili.sqlite"));
    await corrected(store, { claim: false });
    // The actor has not seen the note yet.
    expect(consume(store)).toBeUndefined();
    expect(store.denialCorrection(root, denied)?.status).toBe("pending");
    await Bun.sleep(5);
    store.mutateSessionInputs({ kind: "accept", sessionId: root, submissionId: "human_2", inputId: "input_human", mode: "queue",
      payload: '{"text":"never mind"}', text: "never mind", source: "local" });
    store.mutateSessionInputs({ kind: "claim", sessionId: root, claimId: "claim_note", executionRef: "execution_note", leaseDurationMs: 60_000 });
    expect(consume(store)).toMatchObject({ status: "expired", events: [{ payload: { reason: "expired" } }] });
    expect(store.denialCorrection(root, denied)?.status).toBe("expired");
    // An expired correction is correctable again.
    expect(store.correctableDenials(root).map((row) => row.deniedCallId)).toEqual([denied]);
    store.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("two Hosts racing on one store consume a correction only once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chili-corrections-"));
  try {
    const path = join(dir, "chili.sqlite");
    const setup = new SqliteEventStore(path);
    await corrected(setup);
    setup.close();
    const module = join(import.meta.dir, "sqlite-event-store.ts");
    const script = `const { SqliteEventStore } = await import(${JSON.stringify(module)});
      const store = new SqliteEventStore(${JSON.stringify(path)});
      while (Date.now() < Number(process.argv.at(-1))) {}
      const result = store.consumeDenialCorrection({ rootSessionId: ${JSON.stringify(root)}, actorSessionId: ${JSON.stringify(root)},
        fingerprint: "correction_same", callId: "toolcall_" + process.pid, time: Date.now() });
      console.log(result?.status ?? "none");
      store.close();`;
    const start = String(Date.now() + 1_000);
    // Explicit temporary homes: these processes never touch the user's Chili state.
    const env = { ...process.env, CHILI_HOME: join(dir, "home"), HOME: dir };
    const hosts = [0, 1].map(() => Bun.spawn([process.execPath, "--eval", script, start], { stdout: "pipe", stderr: "pipe", env }));
    const outputs = await Promise.all(hosts.map(async (host) => { await host.exited; return (await new Response(host.stdout).text()).trim(); }));
    expect(outputs.sort()).toEqual(["consumed", "none"]);
    const check = new SqliteEventStore(path);
    expect(check.denialCorrection(root, denied)?.status).toBe("consumed");
    expect(await check.events({ sessionId: root, type: "approval.correction_closed" })).toHaveLength(1);
    check.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
