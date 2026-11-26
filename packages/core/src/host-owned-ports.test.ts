import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILI_DEFAULT_RUNTIME_PORT, foreignHostOwnedPorts, holdHostOwnedPorts, hostOwnedPorts, hostPortRegistryDirectory, releaseHostPortHolds, reserveHostOwnedPort } from "./host-owned-ports.js";

test("Host-owned ports are shared across processes and pruned when their process exits", async () => {
  const chiliHome = await mkdtemp(join(tmpdir(), "chili-host-ports-"));
  try {
    expect(hostOwnedPorts({ chiliHome })).toContain(CHILI_DEFAULT_RUNTIME_PORT);
    const release = reserveHostOwnedPort(41_001, { chiliHome });
    expect(hostOwnedPorts({ chiliHome })).toContain(41_001);
    // Another Chili process (the desktop sidecar, remote control) registers its own listener.
    const module = new URL("./host-owned-ports.ts", import.meta.url).pathname;
    const child = Bun.spawn(["bun", "-e", `const { reserveHostOwnedPort } = await import(${JSON.stringify(module)}); reserveHostOwnedPort(41_002, { chiliHome: ${JSON.stringify(chiliHome)} }); console.log("ready"); await Bun.sleep(30000);`], { stdout: "pipe" });
    const reader = child.stdout.getReader();
    await reader.read();
    expect(hostOwnedPorts({ chiliHome })).toContain(41_002);
    child.kill("SIGKILL");
    await child.exited;
    // A killed process cannot clean up; readers drop entries whose pid is gone.
    expect(hostOwnedPorts({ chiliHome })).not.toContain(41_002);
    release();
    expect(hostOwnedPorts({ chiliHome })).not.toContain(41_001);
    expect(await readdir(hostPortRegistryDirectory(chiliHome))).toEqual([]);
  } finally { await rm(chiliHome, { recursive: true, force: true }); }
});

test("a hold keeps ports Chili's after its Host is gone, while the named process groups live (round 6 §3)", async () => {
  const chiliHome = await mkdtemp(join(tmpdir(), "chili-host-port-hold-"));
  const tree = Bun.spawn(["/bin/sh", "-c", "sleep 30"], { detached: true, stdout: "ignore", stderr: "ignore" } as Parameters<typeof Bun.spawn>[1]);
  try {
    holdHostOwnedPorts([47_601], { chiliHome, groups: [tree.pid] });
    holdHostOwnedPorts([47_602], { chiliHome });
    // Holds are foreign to everyone (no process owns them any more) and survive a Host start while the group lives.
    expect(foreignHostOwnedPorts({ chiliHome })).toEqual(expect.arrayContaining([47_601, 47_602]));
    releaseHostPortHolds({ chiliHome });
    expect(foreignHostOwnedPorts({ chiliHome })).toContain(47_601);
    // A hold without groups lasts only until the next Host start.
    expect(foreignHostOwnedPorts({ chiliHome })).not.toContain(47_602);
    process.kill(-tree.pid, "SIGKILL");
    await tree.exited;
    for (let attempt = 0; attempt < 50 && foreignHostOwnedPorts({ chiliHome }).includes(47_601); attempt++) await Bun.sleep(20);
    expect(foreignHostOwnedPorts({ chiliHome })).not.toContain(47_601);
    // A process's own reservations are never foreign to it.
    const release = reserveHostOwnedPort(41_003, { chiliHome });
    expect(hostOwnedPorts({ chiliHome })).toContain(41_003);
    expect(foreignHostOwnedPorts({ chiliHome })).not.toContain(41_003);
    release();
  } finally {
    try { process.kill(-tree.pid, "SIGKILL"); } catch { /* Gone. */ }
    await rm(chiliHome, { recursive: true, force: true });
  }
});
