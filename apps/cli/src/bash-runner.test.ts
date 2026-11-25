import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimePermissionProfileId } from "@chili/protocol";
import { ExecutionPermitIssuer, type BashRunner, type BashRunRequest } from "@chili/tools";
import { fakeSandboxBackend, issueTestPermit } from "@chili/host/testing";
import { createCliBashRunner } from "./bash-runner.js";

test("CLI shell runs on the host only in Full Access and through the sandbox backend otherwise", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "chili-cli-runner-")));
  try {
    const permits = new ExecutionPermitIssuer();
    const calls: Array<{ via: string; policy: boolean }> = [];
    const backend = fakeSandboxBackend();
    const runner = createCliBashRunner({
      permits, backend,
      hostRunner: fakeRunner(() => calls.push({ via: "host", policy: false })),
      launcher: fakeRunner((request) => calls.push({ via: "launcher", policy: request.sandboxPolicy !== undefined })),
    });
    const run = (profile: RuntimePermissionProfileId) => runner.run({
      ...request(workspace), permit: issueTestPermit(permits, { command: "printf ok", cwd: workspace, profile }),
    });
    for (const profile of ["request-approval", "auto-review"] as const) await run(profile);
    await run("full-access");
    expect(calls).toEqual([{ via: "launcher", policy: true }, { via: "launcher", policy: true }, { via: "launcher", policy: false }]);
    expect(backend.launches).toBe(2);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("CLI shell fails closed without a backend or permit and never retries on the host", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "chili-cli-runner-")));
  try {
    const permits = new ExecutionPermitIssuer();
    let hostCalls = 0;
    const runner = createCliBashRunner({ permits, hostRunner: fakeRunner(() => { hostCalls++; }) });
    await expect(runner.run(request(workspace))).rejects.toThrow("requires a Host execution permit");
    await expect(runner.run({ ...request(workspace), permit: issueTestPermit(permits, { command: "printf ok", cwd: workspace, profile: "auto-review" }) }))
      .rejects.toThrow(/Bash is unavailable.*Full Access/);
    const failing = createCliBashRunner({ permits, backend: fakeSandboxBackend(), hostRunner: fakeRunner(() => { hostCalls++; }),
      launcher: { async run() { throw new Error("seatbelt failed"); } } });
    await expect(failing.run({ ...request(workspace), permit: issueTestPermit(permits, { command: "printf ok", cwd: workspace }) }))
      .rejects.toThrow("seatbelt failed");
    expect(hostCalls).toBe(0);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

function fakeRunner(onRun: (request: BashRunRequest) => void): BashRunner {
  return {
    async run(request) {
      onRun(request);
      return {
        exitCode: 0, signal: null, stdout: "ok", stderr: "", stdoutTruncated: false, stderrTruncated: false,
        stdoutBytes: 2, stderrBytes: 0, outputLimitBytes: request.maxOutputBytes, durationMs: 1, timedOut: false, aborted: false,
      };
    },
  };
}

function request(cwd: string): BashRunRequest {
  return {
    command: "printf ok", workspaceRoot: cwd, cwd, timeoutMs: 1_000, maxOutputBytes: 1_000,
    sandboxPermissions: "use_default", signal: new AbortController().signal, onOutput: undefined,
  };
}
