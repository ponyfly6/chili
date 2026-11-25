import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DesktopProjectOpener } from "../shared/contracts.js";

const execFileAsync = promisify(execFile);

/** macOS application names, resolved by LaunchServices wherever the app is installed. */
const APPLICATIONS: Record<DesktopProjectOpener, string> = {
  vscode: "Visual Studio Code",
  cursor: "Cursor",
  terminal: "Terminal",
};

export async function installedProjectOpeners(): Promise<DesktopProjectOpener[]> {
  if (process.platform !== "darwin") return [];
  const found = await Promise.all((Object.keys(APPLICATIONS) as DesktopProjectOpener[]).map(async (opener) => {
    // -R only locates the application; nothing is launched.
    try { await execFileAsync("/usr/bin/open", ["-Ra", APPLICATIONS[opener]], { timeout: 5_000 }); return opener; }
    catch { return undefined; }
  }));
  return found.filter((opener): opener is DesktopProjectOpener => opener !== undefined);
}

export async function openProjectIn(path: string, opener: DesktopProjectOpener): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Opening a folder in another app is only available on macOS");
  await execFileAsync("/usr/bin/open", ["-a", APPLICATIONS[opener], path], { timeout: 10_000 });
}
