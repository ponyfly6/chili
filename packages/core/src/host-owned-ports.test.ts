import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILI_DEFAULT_RUNTIME_PORT, hostOwnedPorts, hostPortRegistryDirectory, reserveHostOwnedPort } from "./host-owned-ports.js";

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
