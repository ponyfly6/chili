import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests must never read or write the developer's real ~/.chili: Host startup
// persists settings and port registrations, and user config (MCP servers,
// auth) would leak into tests.
//
// CHILI_HOME alone is not enough. Sandboxed commands and runProcess children
// receive a minimal allowlisted env that keeps HOME but drops CHILI_HOME, so a
// Chili process started there would fall back to $HOME/.chili. Pointing HOME
// at the same temporary root closes that path for every descendant.
const isolatedRoot = mkdtempSync(join(tmpdir(), "chili-test-home-"));
const chiliHome = join(isolatedRoot, ".chili");
mkdirSync(chiliHome);
process.env.CHILI_HOME = chiliHome;
process.env.HOME = isolatedRoot;
delete process.env.CHILI_AUTH_FILE;
// Git must not pick up the developer's identity, hooks or includes from $HOME;
// tests that commit set their own identity.
process.env.GIT_CONFIG_GLOBAL = join(isolatedRoot, ".gitconfig");
process.on("exit", () => {
  try { rmSync(isolatedRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});
