import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExecutionIdentity } from "@chili/protocol";
import { defaultAuthPath, defaultChiliHome } from "@chili/providers";
import { probeGitProject } from "@chili/tools";

export async function resolveHostExecutionIdentity(input: {
  cwd: string;
  chiliHome?: string;
  projectRoot?: string;
  authPath?: string;
}): Promise<ExecutionIdentity> {
  const profile = resolve(input.chiliHome ?? defaultChiliHome());
  await mkdir(profile, { recursive: true });
  const profilePath = await realpath(profile);
  const authPath = resolve(input.authPath ?? (input.chiliHome === undefined ? defaultAuthPath() : defaultAuthPath(profilePath)));
  const workspaceRoot = await realpath(resolve(input.cwd));
  let projectRoot = input.projectRoot ? await realpath(resolve(input.projectRoot)) : workspaceRoot;
  let projectKey = projectRoot;
  // Read the repository layout from files instead of running `git rev-parse`:
  // repository configuration (core.fsmonitor, hooks, ...) must never execute
  // outside the sandbox (design §3.2). Non-Git workspaces and bare repositories
  // keep their own canonical project identity.
  const project = await probeGitProject(projectRoot);
  if (project?.worktree) {
    if (!input.projectRoot) projectRoot = project.worktree;
    projectKey = project.commonDir;
  }
  return {
    profileId: resourceId("profile", `${profilePath}\0${authPath}`),
    profilePath,
    authPath,
    projectId: resourceId("project", projectKey),
    projectRoot,
    workspaceId: resourceId("workspace", workspaceRoot),
    workspaceRoot,
  };
}

function resourceId(kind: string, path: string): string {
  return `${kind}_${createHash("sha256").update(path).digest("hex").slice(0, 32)}`;
}
