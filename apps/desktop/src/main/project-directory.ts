import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, readdir, readlink, realpath, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { isProjectDirectoryPath, MAX_DIRECTORY_ENTRIES, type DesktopDirectoryListing } from "../shared/contracts.js";
import { gitEnvironment } from "../shared/git-environment.js";
import { DARWIN_O_NOFOLLOW_ANY, isWithinProject } from "./project-file.js";

function ignoredPaths(root: string, paths: string[]): Promise<Set<string> | undefined> {
  if (!paths.length) return Promise.resolve(new Set());
  const input = paths.join("\0") + "\0";
  return new Promise((done) => {
    const git = execFile("git", ["-c", "core.fsmonitor=false", "check-ignore", "--stdin", "-z"], {
      cwd: root, timeout: 2_000,
      // Use the desktop Git environment, while honoring user-configured ignore files.
      env: { ...gitEnvironment(), HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM },
      maxBuffer: Math.max(64_000, Buffer.byteLength(input)),
    }, (error, stdout) => {
      // Exit 1 is a successful check with no ignored paths, including in repos without ignore rules.
      if (error?.code === 1) done(new Set());
      else done(error ? undefined : new Set(stdout.split("\0")));
    });
    // A missing git binary or non-repository can close stdin before consuming the batch.
    git.stdin?.on("error", () => {});
    git.stdin?.end(input);
  });
}

function visibleTarget(root: string, target: string): boolean {
  return target === root || (isWithinProject(root, target) && !relative(root, target).split(sep).includes(".git"));
}

async function readEntries(directory: string) {
  if (process.platform !== "darwin" && process.platform !== "linux") return readdir(directory, { withFileTypes: true });
  const noFollow = process.platform === "darwin" ? DARWIN_O_NOFOLLOW_ANY : constants.O_NOFOLLOW;
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | noFollow);
  try {
    // readdir takes a pathname. Address the opened directory itself so a swapped
    // ancestor cannot redirect the enumeration after the containment check.
    if (process.platform === "darwin") {
      const { dev, ino } = await handle.stat({ bigint: true });
      return await readdir(`/.vol/${dev}/${ino}`, { withFileTypes: true });
    }
    const fdPath = `/proc/self/fd/${handle.fd}`;
    if (await readlink(fdPath) !== directory) throw new Error("Project directory changed while listing");
    return await readdir(fdPath, { withFileTypes: true });
  } finally {
    await handle.close();
  }
}

export async function listProjectDirectory(workspace: string, path: string): Promise<DesktopDirectoryListing> {
  if (!isProjectDirectoryPath(path) || path.split("/").includes(".git")) throw new Error("Invalid project directory path");
  try {
    const root = await realpath(workspace);
    const requested = resolve(root, path);
    const directory = await realpath(requested);
    if (!visibleTarget(root, directory)) throw new Error("Directory is outside the project");
    const initial = await stat(directory);
    if (!initial.isDirectory()) throw new Error("Path is not a directory");
    const rows = (await readEntries(directory)).filter(({ name }) =>
      name !== ".git" && isProjectDirectoryPath(path ? `${path}/${name}` : name));
    // Git rejects paths beyond a symlink. Check children under the canonical directory.
    const prefix = relative(root, directory).split(sep).join("/");
    // A leading "./" also makes names starting with ":" literal to git.
    const gitPath = (name: string) => prefix ? `./${prefix}/${name}` : `./${name}`;
    const ignored = await ignoredPaths(root, rows.map(({ name }) => gitPath(name)));
    const entries: DesktopDirectoryListing["entries"] = [];
    for (const row of rows) {
      const { name } = row;
      if (ignored ? ignored.has(gitPath(name)) : name === "node_modules" || name === ".DS_Store") continue;
      let target: Pick<typeof row, "isDirectory" | "isFile"> = row;
      if (row.isSymbolicLink()) {
        try {
          const canonical = await realpath(join(directory, name));
          if (!visibleTarget(root, canonical)) continue;
          target = await stat(canonical);
        } catch {
          continue; // Dangling or inaccessible symlink.
        }
      }
      if (target.isDirectory()) entries.push({ name, kind: "directory" });
      else if (target.isFile()) entries.push({ name, kind: "file" });
    }
    const current = await stat(requested);
    if (await realpath(requested) !== directory || current.dev !== initial.dev || current.ino !== initial.ino) {
      throw new Error("Project directory changed while listing");
    }
    entries.sort((a, b) => a.kind === b.kind
      ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
      : a.kind === "directory" ? -1 : 1);
    return { path, entries: entries.slice(0, MAX_DIRECTORY_ENTRIES), truncated: entries.length > MAX_DIRECTORY_ENTRIES };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error("Project directory does not exist");
    if (code === "ENOTDIR") throw new Error("Path is not a directory");
    throw error;
  }
}
