import { expect, test } from "bun:test";
import { parseRuntimeEvent } from "./runtime-validation.js";

const lease = { leaseId: "lease_1", rootSessionId: "session_root", actorSessionId: "session_child", profile: "request-approval",
  source: "user", scope: "once", backend: "macos-seatbelt", grants: ["可连接 localhost:3000"], label: "本次 · 可连接 localhost:3000" };
const process = (extra: Record<string, unknown>) => ({ sessionId: "session_child", processId: "process_1", command: "npm run dev",
  cwd: "/repo", startedAt: 1, status: "running", ...extra });

test("process events accept a lease summary on started, settled and snapshot payloads", () => {
  expect(parseRuntimeEvent({ id: "e1", type: "process.started", time: 1, sessionId: "session_child", payload: process({ leaseSummary: lease }) }))
    .toMatchObject({ payload: { leaseSummary: { label: "本次 · 可连接 localhost:3000" } } });
  expect(parseRuntimeEvent({ id: "e2", type: "process.settled", time: 2, sessionId: "session_child",
    payload: process({ status: "stopped", finishedAt: 2, leaseSummary: lease }) })).toMatchObject({ payload: { leaseSummary: lease } });
  expect(parseRuntimeEvent({ id: "e3", type: "process.snapshot", time: 3, sessionId: "session_child",
    payload: { processes: [process({ leaseSummary: lease })] } })).toMatchObject({ payload: { processes: [{ leaseSummary: lease }] } });
});

test("a malformed lease summary is rejected", () => {
  for (const bad of [{ ...lease, source: "root" }, { ...lease, grants: "all" }, { ...lease, extra: true }, { ...lease, label: undefined }]) {
    expect(() => parseRuntimeEvent({ id: "e", type: "process.started", time: 1, sessionId: "session_child", payload: process({ leaseSummary: bad }) }))
      .toThrow();
  }
});
