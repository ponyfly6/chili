/**
 * Defect D5. On Linux the sandbox cannot block Git pointer and config files
 * (`commondir`, `gitdir`, `config.worktree`, include files) from being
 * created in advance: Git reads them as soon as they exist, so a placeholder
 * breaks every Git command. The backend lists the ones that were absent at
 * launch (`watchAbsentAfterExit`). Once the whole process tree has ended,
 * anything at those paths was created by it. It is moved, content intact, to
 * `<CHILI_HOME>/run/quarantine/`, the Git topology version is bumped, and the
 * tool result tells the user and the model.
 *
 * Between creation and the end of the tree, Git run by the user on the host
 * can still read such a file (documented in docs/tool-execution-review.md).
 */
import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { bumpGitTopologyEpoch } from "@chili/tools";

export interface QuarantinedGitObject {
  path: string;
  quarantinedTo: string;
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false);
}

async function moveAside(source: string, destination: string): Promise<void> {
  try {
    await rename(source, destination);
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EXDEV")) throw error;
    // Another filesystem: copy without following links, then remove the original.
    await cp(source, destination, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    await rm(source, { recursive: true, force: true });
  }
}

export async function quarantineCreatedGitObjects(
  paths: readonly string[],
  options: { directory: string; workspaceRoot: string },
): Promise<QuarantinedGitObject[]> {
  const created: string[] = [];
  for (const path of paths) if (await exists(path)) created.push(path);
  if (!created.length) return [];
  const batch = join(options.directory, `${new Date().toISOString().replace(/[:.]/gu, "-")}-${randomUUID().slice(0, 8)}`);
  await mkdir(batch, { recursive: true, mode: 0o700 });
  const moved: QuarantinedGitObject[] = [];
  for (const [index, path] of created.entries()) {
    const quarantinedTo = join(batch, `${index + 1}-${basename(path)}`);
    try {
      await moveAside(path, quarantinedTo);
      moved.push({ path, quarantinedTo });
    } catch {
      // Left in place; still reported below so the user can remove it.
      moved.push({ path, quarantinedTo: "" });
    }
  }
  await writeFile(join(batch, "manifest.json"), `${JSON.stringify({ workspace: options.workspaceRoot, objects: moved }, null, 2)}\n`, { mode: 0o600 });
  bumpGitTopologyEpoch(options.workspaceRoot);
  return moved;
}

export function quarantineNotice(object: QuarantinedGitObject): string {
  return object.quarantinedTo
    ? `沙箱进程创建了 Git 指针文件 ${object.path}，已隔离到 ${object.quarantinedTo}；它可能改变 Git 的公共目录或配置。`
    : `沙箱进程创建了 Git 指针文件 ${object.path}，但无法隔离；它可能改变 Git 的公共目录或配置，请检查并删除它。`;
}
