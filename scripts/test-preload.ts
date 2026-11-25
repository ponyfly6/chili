import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests must never read or write the developer's real ~/.chili: Host startup
// persists settings, and user config (MCP servers, auth) would leak into tests.
// Child processes spawned by tests inherit this isolated home.
const isolatedHome = mkdtempSync(join(tmpdir(), "chili-test-home-"));
process.env.CHILI_HOME = isolatedHome;
delete process.env.CHILI_AUTH_FILE;
process.on("exit", () => {
  try { rmSync(isolatedHome, { recursive: true, force: true }); } catch { /* best effort */ }
});
