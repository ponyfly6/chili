/**
 * Stand-in Host for the "Host exits abnormally" reclamation case (design §8.2).
 * Launches one sandboxed command through the real guardian path and waits; the
 * test SIGKILLs this process and checks that the whole tree disappears.
 * Usage: bun fake-host.ts <workspace> <script>
 */
import { runProcess } from "../../../process.js";
import { createMacOsSeatbeltBackend } from "../backend.js";

const [workspace, script] = process.argv.slice(2);
if (!workspace || !script) throw new Error("usage: fake-host.ts <workspace> <script>");
const prepared = await createMacOsSeatbeltBackend().prepareLaunch({
  argv: ["/bin/bash", "--noprofile", "--norc", "-c", script],
  cwd: workspace,
  env: { PATH: "/usr/bin:/bin" },
  policy: {
    filesystem: { readAll: true, denyRead: [], writeRoots: [{ path: workspace, kind: "tree" }], protectedObjects: [], protectedAncestors: [] },
    network: { loopback: [], unixSockets: [], lan: [] },
  },
});
console.log("LAUNCHING");
await runProcess(prepared.executable, prepared.args, { cwd: prepared.cwd, env: prepared.env, timeoutMs: 120_000, maxOutputBytes: 65_536 });
