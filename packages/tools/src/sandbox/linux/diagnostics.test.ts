import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import type { SandboxPolicy } from "../contract.js";
import {
  BWRAP_APPARMOR_PROFILE,
  classifyLinuxFailure,
  classifyLinuxProcVersion,
  createLinuxBwrapBackend,
  LinuxSandboxRefusal,
  linuxSandboxViewOf,
  summarizeLinuxGrants,
  unsupportedLinuxTarget,
} from "./index.js";

const basePolicy = (): SandboxPolicy => ({
  filesystem: { readAll: true, denyRead: [], writeRoots: [{ path: "/work/repo", kind: "tree" }], privateTmp: "/tmp/chili-tmp-1", protectedObjects: [], protectedAncestors: [] },
  network: { loopback: [], unixSockets: [], lan: [] },
});

describe("Linux environment classification", () => {
  test("detects WSL1 and WSL2 like Codex", () => {
    expect(classifyLinuxProcVersion("Linux version 4.4.0-19041-Microsoft (Microsoft@Microsoft.com)")).toBe("wsl1");
    expect(classifyLinuxProcVersion("Linux version 5.15.153.1-microsoft-standard-WSL2 (root@1c602f52c2e4)")).toBe("wsl2");
    expect(classifyLinuxProcVersion("Linux version 6.8.0-49-generic (buildd@lcy02-amd64-103) #49-Ubuntu")).toBe("native");
  });
});

describe("Linux failure mapping", () => {
  const usernsDenied = "bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.";

  test("maps Ubuntu 24.04 AppArmor userns restriction to a repair hint", () => {
    const failure = classifyLinuxFailure(usernsDenied, { info: { apparmorRestrictUnprivilegedUserns: "1", unprivilegedUsernsClone: null, maxUserNamespaces: "63000" } });
    expect(failure.kind).toBe("userns_denied");
    expect(failure.hint).toContain("kernel.apparmor_restrict_unprivileged_userns");
    expect(failure.hint).toContain(BWRAP_APPARMOR_PROFILE);
    expect(failure.hint).toContain("Full access");
  });

  test("maps the uid-map variant and container environments", () => {
    const failure = classifyLinuxFailure("bwrap: setting up uid map: Permission denied", { inContainer: true });
    expect(failure.kind).toBe("userns_denied");
    expect(failure.hint).toContain("container");
    expect(classifyLinuxFailure(usernsDenied, { info: { apparmorRestrictUnprivilegedUserns: null, unprivilegedUsernsClone: "0", maxUserNamespaces: null } }).hint)
      .toContain("kernel.unprivileged_userns_clone=1");
  });

  test("recognizes /proc, missing bwrap and helper categories", () => {
    expect(classifyLinuxFailure("bwrap: Can't mount proc on /newroot/proc: Operation not permitted").kind).toBe("proc_mount_denied");
    expect(classifyLinuxFailure("chili-linux-sandbox: error[setup]: bubblewrap (bwrap) is not installed in a root-owned system location").kind).toBe("bwrap_missing");
    expect(classifyLinuxFailure("chili-linux-sandbox: error[unsupported_target]: LAN target 10.0.0.2:22 is not supported").kind).toBe("unsupported_target");
    expect(classifyLinuxFailure("chili-linux-sandbox: error[protection_lost]: /w/.chili was replaced").kind).toBe("protection_lost");
    expect(classifyLinuxFailure("chili-linux-sandbox: error[setup]: WSL1 cannot create the user namespaces").kind).toBe("wsl1");
  });
});

describe("Linux plan helpers", () => {
  test("host /tmp is only visible through the read-only host-tmp view", () => {
    expect(linuxSandboxViewOf("/tmp/a/b", [])).toBe("/run/chili/host-tmp/a/b");
    expect(linuxSandboxViewOf("/tmp/ws/file", ["/tmp/ws"])).toBe("/tmp/ws/file");
    expect(linuxSandboxViewOf("/home/u/.aws/credentials", [])).toBe("/home/u/.aws/credentials");
  });

  test("grant summaries describe exactly what is opened", () => {
    const policy = basePolicy();
    policy.network = {
      loopback: [{ protocol: "tcp", port: 3000, operation: "connect" }, { protocol: "tcp", port: 5173, operation: "listen" }],
      unixSockets: ["/run/user/1000/ssh-agent.sock"],
      lan: [],
      egressProxy: { port: 41234, leaseId: "lease-1" },
    };
    expect(summarizeLinuxGrants(policy).map((grant) => grant.label)).toEqual([
      "write tree /work/repo",
      "private /tmp (/tmp/chili-tmp-1)",
      "connect localhost:3000/TCP",
      "listen localhost:5173/TCP",
      "unix socket /run/user/1000/ssh-agent.sock",
      "public internet via Chili's managed proxy (127.0.0.1:41234)",
    ]);
  });

  test("LAN and loopback UDP are refused before any card is shown", () => {
    const lan = basePolicy();
    lan.network = { loopback: [], unixSockets: [], lan: [{ address: "192.168.1.20", protocol: "tcp", port: 22, operation: "connect" }] };
    expect(unsupportedLinuxTarget(lan)).toContain("LAN target");
    const udp = basePolicy();
    udp.network = { loopback: [{ protocol: "udp", port: 53, operation: "connect" }], unixSockets: [], lan: [] };
    expect(unsupportedLinuxTarget(udp)).toContain("UDP");
    expect(unsupportedLinuxTarget(basePolicy())).toBeUndefined();
  });
});

describe("Linux backend without a usable Linux host", () => {
  test("is unavailable on other platforms and never falls back", async () => {
    const backend = createLinuxBwrapBackend({ platform: "darwin" });
    const capabilities = await backend.probe();
    expect(capabilities.available).toBe(false);
    expect(capabilities.backend).toBe("linux-bwrap");
    expect(capabilities.disabledReason).toContain("only runs on Linux");
    await expect(backend.prepareLaunch({ argv: ["true"], cwd: "/", env: {}, policy: basePolicy() })).rejects.toBeInstanceOf(LinuxSandboxRefusal);
  });

  test("rejects WSL1", async () => {
    const backend = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 4.4.0-19041-Microsoft", helperPath: "/bin/sh" });
    const capabilities = await backend.probe();
    expect(capabilities.available).toBe(false);
    expect(capabilities.disabledReason).toContain("WSL1");
  });

  test("prepareLaunch builds the helper command line and cleans its policy file", async () => {
    const backend = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 6.8.0", helperPath: "/bin/sh", killGraceMs: 250 });
    const refused = basePolicy();
    refused.network = { loopback: [], unixSockets: [], lan: [{ address: "10.0.0.5", protocol: "tcp", port: 80, operation: "connect" }] };
    const refusal = await backend.prepareLaunch({ argv: ["true"], cwd: "/", env: {}, policy: refused }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(LinuxSandboxRefusal);
    expect((refusal as LinuxSandboxRefusal).kind).toBe("unsupported_target");

    const launch = await backend.prepareLaunch({ argv: ["bash", "-lc", "echo hi"], cwd: "/work/repo", env: { A: "1" }, policy: basePolicy() });
    expect(launch.backend).toBe("linux-bwrap");
    expect(launch.executable).toBe("/bin/sh");
    expect(launch.args.slice(0, 2)).toEqual(["run", "--policy-file"]);
    const policyFile = launch.args[2]!;
    expect(JSON.parse(readFileSync(policyFile, "utf8"))).toEqual(basePolicy());
    expect(launch.args).toContain("--kill-grace-ms");
    expect(launch.args.slice(launch.args.indexOf("--") + 1)).toEqual(["bash", "-lc", "echo hi"]);
    expect(launch.env).toEqual({ A: "1" });
    await launch.cleanup();
    await launch.cleanup();
    expect(existsSync(policyFile)).toBe(false);
  });

  test("an aborted request does not prepare anything", async () => {
    const backend = createLinuxBwrapBackend({ platform: "linux", procVersion: "Linux version 6.8.0", helperPath: "/bin/sh" });
    const controller = new AbortController();
    controller.abort();
    await expect(backend.prepareLaunch({ argv: ["true"], cwd: "/", env: {}, policy: basePolicy(), signal: controller.signal })).rejects.toThrow("aborted");
  });
});
