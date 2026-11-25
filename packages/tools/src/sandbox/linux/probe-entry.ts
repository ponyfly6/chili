/**
 * `chili --chili-sandbox-probe`: run the platform's sandbox probe exactly as the
 * Host would (same backend, same helper lookup next to the executable) and
 * print the capability report as JSON. The release smoke uses it to prove a
 * packaged Linux helper is found, trusted and passes every real check.
 * Exit status: 0 available, 3 unavailable, 2 no backend on this platform.
 */
import { createMacOsSeatbeltBackend } from "../macos/backend.js";
import { createLinuxBwrapBackend } from "./backend.js";

export const SANDBOX_PROBE_MODE = "--chili-sandbox-probe";

export async function runSandboxProbeEntrypoint(): Promise<void> {
  const backend = process.platform === "linux" ? createLinuxBwrapBackend()
    : process.platform === "darwin" ? createMacOsSeatbeltBackend() : undefined;
  if (!backend) {
    console.log(JSON.stringify({ available: false, disabledReason: `No sandbox backend for ${process.platform}` }));
    process.exitCode = 2;
    return;
  }
  const capabilities = await backend.probe();
  console.log(JSON.stringify(capabilities, null, 2));
  process.exitCode = capabilities.available ? 0 : 3;
}
