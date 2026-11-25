import { runProcess, type RunProcessOptions, type RunProcessResult } from "./process.js";

/**
 * Fixed helper processes started by file and Git tools (design §3.2). In the
 * restricted tiers the Host injects a launcher that starts them through the
 * call's SandboxBackend under the same managed scope as the call; the default
 * runs them on the host exactly as before.
 */
export type HelperProcessPurpose =
  /** `rg --files` enumeration of grep candidates. */
  | "rg-files"
  /** The content search over authorized candidates. */
  | "rg-search"
  /** `git config --get-regexp filter.*` before a fixed Git helper. */
  | "git-filter-check"
  /** The fixed Git command itself. */
  | "git";

export interface HelperProcessRequest {
  purpose: HelperProcessPurpose;
  command: "rg" | "git";
  args: readonly string[];
  options: RunProcessOptions;
}

export type HelperProcessLauncher = (request: HelperProcessRequest) => Promise<RunProcessResult>;

export const launchHelperOnHost: HelperProcessLauncher = (request) => runProcess(request.command, request.args, request.options);

export function helperLauncher(context: { launchHelperProcess?: HelperProcessLauncher }, fallback: HelperProcessLauncher = launchHelperOnHost): HelperProcessLauncher {
  return context.launchHelperProcess ?? fallback;
}
