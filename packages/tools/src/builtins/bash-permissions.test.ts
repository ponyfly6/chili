import { expect, test } from "bun:test";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionId, ToolCallId, TurnId } from "@chili/protocol";
import { createBashTool, type BashInput, type BashRunner } from "./bash.js";

const context = (cwd: string) => ({ sessionId: "s" as SessionId, turnId: "t" as TurnId, cwd });
const escalated = (extra: Partial<BashInput> = {}) => ({
  command: "bun test", sandbox_permissions: "require_escalated", justification: "integration tests need the local service",
  permission_targets: { network: [{ kind: "loopback", port: 3000, operation: "connect" }] }, ...extra,
});

test("Bash validates sandbox_permissions as one unit and keeps description from granting anything", async () => {
  const tool = createBashTool();
  expect(await tool.validate!({ command: "ls", description: "require_escalated localhost:3000" })).toEqual({ ok: true, value: { command: "ls", description: "require_escalated localhost:3000" } });
  expect(await tool.validate!({ command: "ls", justification: "x" })).toMatchObject({ ok: false });
  expect(await tool.validate!({ command: "ls", sandbox_permissions: "require_escalated", justification: "x" })).toMatchObject({ ok: false });
  expect(await tool.validate!({ command: "ls", sandbox_permissions: "require_escalated", permission_targets: { network: [{ kind: "loopback", port: 3000, operation: "connect" }] } }))
    .toMatchObject({ ok: false, message: expect.stringContaining("justification") });
  const valid = await tool.validate!(escalated());
  expect(valid).toEqual({ ok: true, value: { command: "bun test", sandbox_permissions: "require_escalated", justification: "integration tests need the local service",
    permission_targets: { network: [{ kind: "loopback", protocol: "tcp", port: 3000, operation: "connect" }], write: [] } } });
});

test("prepare canonicalizes write targets, and every consumer reads the same normalized value", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-bash-targets-")));
  try {
    await mkdir(join(root, "real"));
    await symlink(join(root, "real"), join(root, "alias"));
    await writeFile(join(root, "real", "one"), "1");
    await link(join(root, "real", "one"), join(root, "real", "two"));
    const tool = createBashTool();
    const validated = await tool.validate!(escalated({ permission_targets: { network: [], write: [{ path: join(root, "alias", "out.txt"), kind: "file" }] } }));
    if (!validated.ok) throw new Error(validated.message);
    const prepared = await tool.prepareInput!(validated.value, context(root));
    // The grant binds the pending object's real parent and name, not just the path.
    expect(prepared.permission_targets!.write).toMatchObject([{ path: join(root, "real", "out.txt"), kind: "file",
      identity: { state: "pending", parent: { path: join(root, "real") }, remaining: ["out.txt"] } }]);
    expect(tool.resources!(prepared)).toMatchObject({ metadata: { sandboxPermissions: "require_escalated", permissionTargets: prepared.permission_targets } });
    expect(await tool.describeShell!(prepared, context(root))).toMatchObject({ command: "bun test", cwd: root, background: false,
      sandbox: "require_escalated", justification: "integration tests need the local service", targets: prepared.permission_targets });
    expect(typeof tool.isReadOnly === "function" && await tool.isReadOnly(prepared)).toBe(false);
    // A hard-linked target could alias a file outside the grant.
    const multi = await tool.validate!(escalated({ permission_targets: { network: [], write: [{ path: join(root, "real", "two"), kind: "file" }] } }));
    if (!multi.ok) throw new Error(multi.message);
    await expect(tool.prepareInput!(multi.value, context(root))).rejects.toThrow("multi-link");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a sandbox denial from the runner is surfaced as a hint, never as a retry", async () => {
  let runs = 0;
  const runner: BashRunner = { async run(request) {
    runs++;
    return { exitCode: 7, signal: null, stdout: "", stderr: "curl: (7) Failed to connect", stdoutTruncated: false, stderrTruncated: false,
      stdoutBytes: 0, stderrBytes: 27, outputLimitBytes: request.maxOutputBytes, durationMs: 1, timedOut: false, aborted: false,
      sandbox: "macos-seatbelt", denial: { kind: "suspected_sandbox", hint: "Suspected sandbox denial; request localhost:3000." } };
  } };
  const tool = createBashTool({ runner });
  const cwd = process.cwd();
  const result = await tool.execute({ command: "curl localhost:3000" }, {
    ...context(cwd), callId: "c" as ToolCallId, outputArtifactId: "c" as ToolCallId, signal: new AbortController().signal,
    metadata: async () => {}, streamOutput: async () => {}, registerPersistedOutput: async () => {},
  });
  expect(runs).toBe(1);
  expect(result.output).toContain("[sandbox] Suspected sandbox denial");
  expect(result.structuredData).toMatchObject({ exitCode: 7, denial: { kind: "suspected_sandbox" } });
  expect(result.metadata).toMatchObject({ sandbox: "macos-seatbelt", denial: { kind: "suspected_sandbox" } });
});
