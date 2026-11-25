import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ModelRouter } from "@chili/core";
import type { ChiliEvent, ProcessLeaseSummary } from "@chili/protocol";
import type { BashRunner } from "@chili/tools";
import { createChiliHost } from "./host.js";
import { processLeaseDirectory } from "./process-leases.js";
import { fakeSandboxBackend } from "./permission-testing.js";

/** Design §5.2 / acceptance P1: a background process holds a visible lease until its tree is reclaimed. */
test("a background process shows its lease and releases it when the Host closes", async () => {
  const root = await mkdtemp(join(tmpdir(), "chili-process-lease-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  const chiliHome = join(root, "home");
  const events: ChiliEvent[] = [];
  let calls = 0;
  const model: ModelRouter = { async *stream() {
    if (calls++ === 0) {
      yield { type: "tool_call", name: "bash", input: { command: "bun run dev", background: true } };
      yield { type: "finish", reason: "tool_use" };
    } else {
      yield { type: "text_delta", text: "started" };
      yield { type: "finish", reason: "stop" };
    }
  } };
  const stopped: string[] = [];
  const bashRunner: BashRunner = { async run(request) {
    await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
    stopped.push(request.command);
    return { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, stdoutBytes: 0,
      stderrBytes: 0, outputLimitBytes: request.maxOutputBytes, durationMs: 1, timedOut: false, aborted: true };
  } };
  const host = await createChiliHost({ cwd, chiliHome, model: "fake", modelRouter: model, permissionProfile: "auto-review",
    mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false, sandboxBackend: fakeSandboxBackend(), bashRunner,
    onEvent: (event) => { events.push(event); } });
  let closed = false;
  try {
    const { sessionId } = await host.service.createSession();
    expect((await host.service.submitPrompt({ sessionId, text: "Start the dev server." })).status).toBe("completed");
    const lease = events.flatMap((event) => event.type === "process.snapshot" ? event.payload.processes : [])
      .find((process) => process.leaseSummary)?.leaseSummary as ProcessLeaseSummary | undefined;
    expect(lease).toMatchObject({ rootSessionId: sessionId, actorSessionId: sessionId, profile: "auto-review", source: "policy",
      backend: "macos-seatbelt", grants: [], label: "沙箱内" });
    expect(await readdir(processLeaseDirectory(chiliHome))).toEqual([`${process.pid}-${lease!.leaseId}.json`]);
    await host.close();
    closed = true;
    expect(stopped).toEqual(["bun run dev"]);
    expect(await readdir(processLeaseDirectory(chiliHome))).toEqual([]);
    const settled = events.find((event) => event.type === "process.settled");
    expect(settled?.payload).toMatchObject({ status: "stopped", leaseSummary: { leaseId: lease!.leaseId } });
  } finally {
    if (!closed) await host.close();
    await rm(root, { recursive: true, force: true });
  }
});
