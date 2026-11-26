import { expect, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashDisabledNoticeText, DEFAULT_CLASSIFIER_SETTINGS, timestampNow, type SessionId, type ToolCallId, type TurnId } from "@chili/protocol";
import { noSandboxBackendReason } from "./session-permissions.js";
import { createLinuxBwrapBackend, resolveLinuxSandboxHelper, type SandboxWriteTarget } from "@chili/tools";
import { createChiliHost, type ChiliHostOptions } from "./host.js";
import { createHostMcpRuntime } from "./mcp-control.js";
import { createHostExecutionGate } from "./approval.js";

async function fixture(run: (options: ChiliHostOptions & { chiliHome: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "chili-session-permissions-"));
  const cwd = join(root, "repo");
  const chiliHome = join(root, "home");
  try {
    await Promise.all([mkdir(cwd), mkdir(chiliHome)]);
    await run({ cwd, chiliHome, model: "fake", staleTurnRecoveryIntervalMs: false, mcpConnectMode: "manual",
      mcpRuntimeFactory: (options, commands) => createHostMcpRuntime({ ...options,
        createClient: () => { throw new Error("No MCP servers configured"); } }, commands) });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test.each(["auto-review", "full-access"] as const)("migrates %s once and restores the upgrade-time snapshot for an old root", async (profile) => {
  await fixture(async (options) => {
    const path = join(options.chiliHome, "review-settings.json");
    const legacy = { profile, reviewInstructions: "   第一行\n\nSecond line. \t", reviewerModel: { provider: "codex-api", model: "gpt-6-astra" } };
    const original = JSON.stringify(legacy, null, 2) + "\n";
    await writeFile(path, original);
    const id = "pre_upgrade" as SessionId;
    let host = await createChiliHost(options);
    try {
      expect(host.permissions.get()).toMatchObject({ ...legacy, revision: 0, classifier: DEFAULT_CLASSIFIER_SETTINGS, migrationNoticePending: true });
      expect(await readFile(path + ".v1.bak", "utf8")).toBe(original);
      expect((await stat(path + ".v1.bak")).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ ...legacy, schemaVersion: 2 });
      await host.events.append({ type: "session.created", id: crypto.randomUUID(), sessionId: id, time: timestampNow(), payload: { sessionId: id, cwd: options.cwd } });
      expect(await host.permissions.consumeMigrationNotice()).toBe(true);
      await host.permissions.set("request-approval", { reviewInstructions: "New default." });
    } finally { await host.close(); }
    host = await createChiliHost(options);
    try {
      expect(await host.permissions.consumeMigrationNotice()).toBe(false);
      await host.service.acquireSession(id);
      expect(await host.permissions.getSession(id)).toMatchObject({ ...legacy, revision: 1 });
      await host.service.acquireSession(id);
      expect(await host.store.events({ sessionId: id, type: "session.permission_mode_changed" })).toMatchObject([
        { payload: { source: "migrated-default", sessionOnly: true, snapshot: legacy } },
      ]);
      const fresh = await host.service.createSession();
      expect((await host.permissions.getSession(fresh.sessionId)).profile).toBe("request-approval");
      expect(await readFile(path + ".v1.bak", "utf8")).toBe(original);
    } finally { await host.close(); }
  });
});

test("permission changes fence only the issuing root's permits, global changes fence all, and forks keep their mode", async () => {
  await fixture(async (options) => {
    let host = await createChiliHost(options);
    let a: SessionId, b: SessionId, fork: SessionId;
    try {
      const control = host.permissions;
      const gate = createHostExecutionGate({ settings: control.settings, contextForRequest: async () => ({ evidence: {} }),
        model: { async *stream() { yield { type: "text_delta", text: '{"decision":"allow","reason":"fixture"}' }; yield { type: "finish", reason: "stop" }; } } });
      // An in-sandbox read is allowed by policy in every mode, so each permit only fences settings.
      const permit = (sessionId: SessionId) => gate.review({ sessionId, turnId: "turn" as TurnId, callId: "call" as ToolCallId,
        toolName: "read", toolDescription: "fixture", input: {}, risk: "read", cwd: options.cwd,
        builtin: { staticallyReadOnly: true, resourcePolicy: "filesystem" }, resources: { permission: "read", patterns: ["file"], metadata: {} } });
      a = (await host.service.createSession({ permissionProfile: "full-access" })).sessionId;
      b = (await host.service.createSession({ permissionProfile: "auto-review" })).sessionId;
      const [permitA, permitB] = await Promise.all([permit(a), permit(b)]);
      const condition = { expectedRevision: 1, idempotencyKey: "set-a" };
      const change = () => host.permissions.setSession(a, "request-approval", condition);
      const [first, retry] = await Promise.all([change(), change()]);
      expect(first).toEqual(retry);
      expect(first).toMatchObject({ rootSessionId: a, profile: "request-approval", revision: 2 });
      expect(await host.store.events({ sessionId: a, type: "session.permission_mode_changed" })).toHaveLength(2);
      await expect(host.permissions.setSession(a, "full-access", condition)).rejects.toThrow("idempotency");
      await expect(host.permissions.setSession(a, "full-access", { ...condition, idempotencyKey: "stale" })).rejects.toThrow("revision");
      await expect(permitA.assertCurrent!()).rejects.toThrow("settings changed");
      await permitB.assertCurrent!();
      fork = (await host.service.forkSession({ sessionId: a })).id;
      expect(await host.permissions.getSession(fork)).toMatchObject({ profile: "request-approval", revision: 1 });
      const child = "child_permissions" as SessionId;
      await host.events.append({ type: "session.created", id: crypto.randomUUID(), sessionId: child, time: timestampNow(),
        payload: { sessionId: child, cwd: options.cwd, agent: { parentSessionId: a, name: "helper", path: "/root/helper", policy: {} } } });
      expect((await control.settings(child)).profile).toBe("request-approval");
      await expect(host.permissions.setSession(child, "full-access", condition)).rejects.toThrow();
      const nextA = await permit(a);
      await host.permissions.set("full-access");
      await permitB.assertCurrent!();
      await host.permissions.set("auto-review", { reviewInstructions: "New decision criteria." });
      await expect(nextA.assertCurrent!()).rejects.toThrow("settings changed");
      await expect(permitB.assertCurrent!()).rejects.toThrow("settings changed");
    } finally { await host.close(); }
    host = await createChiliHost(options);
    try {
      for (const [id, profile] of [[a!, "request-approval"], [b!, "auto-review"], [fork!, "request-approval"]] as const) {
        await host.service.acquireSession(id);
        expect(await host.permissions.getSession(id)).toMatchObject({ profile });
      }
    } finally { await host.close(); }
  });
});

test("two Hosts sharing a profile CAS their defaults and claim one migration notice", async () => {
  await fixture(async (options) => {
    const otherCwd = join(options.chiliHome, "second-workspace");
    await mkdir(otherCwd);
    // An upgrade from v1 is what makes the notice pending.
    await writeFile(join(options.chiliHome, "review-settings.json"), JSON.stringify({ profile: "auto-review", reviewInstructions: "Legacy." }));
    const [one, two] = await Promise.all([createChiliHost(options), createChiliHost({ ...options, cwd: otherCwd })]);
    try {
      expect((await Promise.all([one.permissions.consumeMigrationNotice(), two.permissions.consumeMigrationNotice()])).sort()).toEqual([false, true]);
      const baseline = one.permissions.get().revision!;
      const first = () => one.permissions.set("request-approval", { reviewInstructions: "First edit." }, { expectedRevision: baseline, idempotencyKey: "first" });
      const second = () => two.permissions.set("auto-review", { classifier: { enabled: true, fastPath: false, threshold: 0.95 } }, { expectedRevision: baseline, idempotencyKey: "second" });
      const results = await Promise.allSettled([first(), second()]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { name: "PermissionRevisionConflict" } });
      const winner = results[0]!.status === "fulfilled" ? first : second;
      expect((await winner()).revision).toBe(baseline + 1);
      const current = two.permissions.get();
      await two.permissions.setDefaults(undefined, results[0]!.status === "fulfilled"
        ? { classifier: { enabled: true, fastPath: false, threshold: 0.95 } } : { reviewInstructions: "First edit." },
        { expectedRevision: current.revision!, idempotencyKey: "retry" });
      expect(one.permissions.get()).toMatchObject({ revision: baseline + 2, reviewInstructions: "First edit.", classifier: { enabled: true, threshold: 0.95 } });
    } finally { await Promise.all([one.close(), two.close()]); }
  });
});

test("a fresh install never shows the migration notice, an upgrade without a settings file does", async () => {
  await fixture(async (options) => {
    let host = await createChiliHost(options);
    try {
      expect(host.permissions.get()).toMatchObject({ migrationNoticePending: false });
      expect(await host.permissions.consumeMigrationNotice()).toBe(false);
    } finally { await host.close(); }
  });
  await fixture(async (options) => {
    // Simulate an earlier Host that recorded sessions but never wrote review settings.
    let host = await createChiliHost(options);
    await host.close();
    await rm(join(options.chiliHome, "review-settings.json"), { force: true });
    host = await createChiliHost(options);
    try {
      expect(await host.permissions.consumeMigrationNotice()).toBe(true);
    } finally { await host.close(); }
  });
});

test("prompt assembly for a session that is not recorded yet uses the personal default", async () => {
  await fixture(async (options) => {
    const host = await createChiliHost(options);
    try {
      await host.permissions.set("request-approval", {});
      const settings = await host.permissions.promptSettings("not_recorded" as SessionId);
      expect(settings.profile).toBe("request-approval");
      await expect(host.permissions.settings("not_recorded" as SessionId)).rejects.toThrow();
    } finally { await host.close(); }
  });
});

test("permission reads report why restricted Bash is off, as one bounded line", async () => {
  await fixture(async (options) => {
    let probes = 0;
    const backend = {
      id: "macos-seatbelt" as const,
      probe: async () => {
        probes += 1;
        return { backend: "macos-seatbelt" as const, version: "test", available: false,
          disabledReason: "Seatbelt probe failed:\n  launch\u0007 exited 1", features: {} as never };
      },
      prepareLaunch: async () => { throw new Error("Bash must not start in this test"); },
    };
    const host = await createChiliHost({ ...options, sandboxBackend: backend });
    try {
      const expected = { backend: "macos-seatbelt", available: false, disabledReason: "Seatbelt probe failed: launch exited 1" };
      expect(await host.permissions.refreshBackendStatus()).toEqual(expected);
      expect(host.permissions.get().backendCapabilities).toEqual(expected);
      const session = await host.service.createSession();
      expect((await host.permissions.getSession(session.sessionId)).backendCapabilities).toEqual(expected);
      expect(probes).toBeGreaterThan(0);
    } finally { await host.close(); }
  });
});

test("the status probe checks the Host workspace like a launch does, so both agree", async () => {
  await fixture(async (options) => {
    const seen: Array<readonly SandboxWriteTarget[] | undefined> = [];
    const workspace = await realpath(options.cwd);
    const backend = {
      id: "linux-bwrap" as const,
      // Like the Linux backend with its helper inside the workspace: fine globally, refused for this workspace.
      probe: async (probe?: { writeRoots?: readonly SandboxWriteTarget[] }) => {
        seen.push(probe?.writeRoots);
        const refused = probe?.writeRoots?.some((root) => root.path === workspace);
        return { backend: "linux-bwrap" as const, version: "test", available: !refused, features: {} as never,
          ...(refused ? { disabledReason: `the helper ${workspace}/target/chili-linux-sandbox is inside ${workspace}, which sandboxed commands can write` } : {}) };
      },
      prepareLaunch: async () => { throw new Error("Bash must not start in this test"); },
    };
    const host = await createChiliHost({ ...options, sandboxBackend: backend });
    try {
      const status = await host.permissions.refreshBackendStatus();
      expect(seen[0]).toEqual([{ path: workspace, kind: "tree", origin: "workspace" }]);
      expect(status?.available).toBe(false);
      expect(status?.disabledReason).toContain("which sandboxed commands can write");
      // Repeated reads within the reuse window do not probe the workspace again.
      const probes = seen.length;
      await host.permissions.refreshBackendStatus();
      host.permissions.get();
      expect(seen.length).toBe(probes);
    } finally { await host.close(); }
  });
});

test.skipIf(process.platform !== "linux" || !resolveLinuxSandboxHelper())("Linux: a helper inside the workspace shows as unavailable in the status, not only at launch", async () => {
  await fixture(async (options) => {
    const workspace = await realpath(options.cwd);
    const target = join(workspace, "native", "target", "release");
    await mkdir(target, { recursive: true });
    for (const dir of [workspace, join(workspace, "native"), join(workspace, "native", "target"), target]) await chmod(dir, 0o755);
    const helper = join(target, "chili-linux-sandbox");
    await copyFile(resolveLinuxSandboxHelper()!, helper);
    await chmod(helper, 0o755);
    const host = await createChiliHost({ ...options, sandboxBackend: createLinuxBwrapBackend({ helperPath: helper }) });
    try {
      const status = await host.permissions.refreshBackendStatus();
      expect(status?.available).toBe(false);
      expect(status?.disabledReason).toContain("which sandboxed commands can write");
    } finally { await host.close(); }
  });
});

test("a host without any sandbox backend reports restricted Bash as unavailable", async () => {
  await fixture(async (options) => {
    const host = await createChiliHost({ ...options, sandboxBackend: null });
    try {
      expect(await host.permissions.refreshBackendStatus()).toEqual({ backend: "none", available: false, disabledReason: noSandboxBackendReason() });
      expect(host.permissions.get().backendCapabilities?.available).toBe(false);
      // Decisions §8: Windows is not accepted this round; restricted Bash stays off and the notice points at Full Access.
      expect(bashDisabledNoticeText({ backend: "none", available: false, disabledReason: noSandboxBackendReason("win32") }, "auto-review"))
        .toBe("Bash 已停用：Windows 沙箱尚未验收，可切换到完全访问");
      expect(bashDisabledNoticeText({ backend: "none", available: false, disabledReason: noSandboxBackendReason("darwin") }, "request-approval"))
        .toBe("Bash 已停用：这台机器没有可用的沙箱后端，可切换到完全访问");
    } finally { await host.close(); }
  });
});

test("session loopback is a CAS-fenced change of one root only, never a default and never forked", async () => {
  await fixture(async (options) => {
    const { fakeSandboxBackend } = await import("./permission-testing.js");
    const host = await createChiliHost({ ...options, sandboxBackend: fakeSandboxBackend() });
    try {
      const a = (await host.service.createSession({ permissionProfile: "auto-review" })).sessionId;
      const b = (await host.service.createSession({ permissionProfile: "auto-review" })).sessionId;
      const initial = await host.permissions.getSession(a);
      expect(initial.allowSessionLoopback).toBe(false);
      const condition = { expectedRevision: initial.revision!, idempotencyKey: "loopback-on" };
      const [first, retry] = await Promise.all([host.permissions.setSessionLoopback(a, true, condition), host.permissions.setSessionLoopback(a, true, condition)]);
      expect(first).toEqual(retry);
      expect(first).toMatchObject({ allowSessionLoopback: true, profile: "auto-review", revision: initial.revision! + 1,
        sessionLoopback: { connect: true, listen: false } });
      // The same key for another change, or a stale revision, is refused.
      await expect(host.permissions.setSessionLoopback(a, false, condition)).rejects.toThrow("idempotency");
      await expect(host.permissions.setSessionLoopback(a, false, { ...condition, idempotencyKey: "stale" })).rejects.toThrow("revision");
      expect((await host.permissions.getSession(b)).allowSessionLoopback).toBe(false);
      expect(host.permissions.get()).not.toHaveProperty("allowSessionLoopback");
      expect((await host.permissions.settings(a)).allowSessionLoopback).toBe(true);
      // A mode change keeps it; a fork does not inherit it.
      const moved = await host.permissions.setSession(a, "request-approval", { expectedRevision: first.revision!, idempotencyKey: "mode" });
      expect(moved).toMatchObject({ profile: "request-approval", allowSessionLoopback: true });
      const fork = (await host.service.forkSession({ sessionId: a })).id;
      expect(await host.permissions.getSession(fork)).toMatchObject({ profile: "request-approval", allowSessionLoopback: false });
      const off = await host.permissions.setSessionLoopback(a, false, { expectedRevision: moved.revision!, idempotencyKey: "off" });
      expect(off.allowSessionLoopback).toBe(false);
    } finally { await host.close(); }
  });
});

test("session loopback warns about Chili listeners outside the reserved ranges (4th review §1)", async () => {
  await fixture(async (options) => {
    const { fakeSandboxBackend } = await import("./permission-testing.js");
    const owned = new Set([4777, 47_510, 47_650]);
    const host = await createChiliHost({ ...options, sandboxBackend: fakeSandboxBackend(), hostOwnedPorts: () => owned });
    try {
      const a = (await host.service.createSession({ permissionProfile: "auto-review" })).sessionId;
      const initial = await host.permissions.getSession(a);
      const on = await host.permissions.setSessionLoopback(a, true, { expectedRevision: initial.revision!, idempotencyKey: "on" });
      // Only reserved ports: nothing to warn about.
      expect(on.sessionLoopback?.warning).toBeUndefined();
      // A user-chosen serve port outside the pools is named, so the user knows earlier commands could reach it.
      owned.add(8080);
      const warned = await host.permissions.getSession(a);
      expect(warned.sessionLoopback?.warning).toContain("8080");
      expect(warned.sessionLoopback?.warning).not.toContain("4777");
    } finally { await host.close(); }
  });
});
