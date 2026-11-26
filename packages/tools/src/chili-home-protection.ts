import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { AGENT_METADATA_DIRECTORIES } from "./git-topology/topology.js";
import type { SandboxProtectedObject } from "./sandbox/contract.js";

/**
 * Chili's own state under `CHILI_HOME` (design §2.1, §6.2): settings, credentials,
 * the store (denial corrections, review history), `run/` leases and ports. The
 * one list both the OS sandbox and the direct file tools enforce. No approval,
 * grant root, MCP declaration or session switch opens it; only Memory, which an
 * approval may change (decision §2), is left out.
 *
 * Known names are protected before they exist (`absent: true`): a command must
 * not plant a config file, a SQLite WAL that rewrites the store on next open, a
 * lock or a temp file Chili would follow.
 */
const STATE_FILES = ["auth.json", "mcp.json", "config.toml", "review-settings.json", "providers.json", "skills.json", "last-model.json", ".env.local"] as const;
/** What Chili writes next to a state file: a fixed-name temp, a lock, the cross-process lock database. */
const FILE_COMPANIONS = ["", ".tmp", ".lock", ".coord.sqlite", ".coord.sqlite-wal", ".coord.sqlite-shm", ".coord.sqlite-journal"] as const;
const DATABASES = ["chili.sqlite", "memory.sqlite"] as const;
const DATABASE_COMPANIONS = ["", "-wal", "-shm", "-journal"] as const;
const STATE_TREES = ["bin", "run", "mcp-auth", "sessions", "snapshots", "skills", "backups"] as const;
/** The only top-level entry an approval may change. */
const MEMORY = "memory";

export function chiliHomeStateNames(): string[] {
  return [...new Set([
    ...STATE_FILES.flatMap((name) => FILE_COMPANIONS.map((suffix) => name + suffix)),
    ...DATABASES.flatMap((name) => DATABASE_COMPANIONS.map((suffix) => name + suffix)),
    ...STATE_TREES,
  ])].sort();
}

/**
 * Every protected object under `chiliHome`.
 *
 * - Outside every write root: the existing top-level entries except Memory, plus
 *   the known names before they exist (nothing else under it is writable anyway).
 * - Inside a write root (`writeRoots`, tree roots): the whole of `CHILI_HOME`
 *   except `memory/`, so a link cannot be replaced and a temp file Chili creates
 *   after the launch cannot be written (4th review §6); plus where its top-level
 *   symlinks lead, so writing through a link is refused too.
 */
export function chiliHomeProtectedObjects(chiliHome: string, options: { writeRoots?: readonly string[] } = {}): SandboxProtectedObject[] {
  const home = canonical(chiliHome);
  let entries: string[] = [];
  try { entries = readdirSync(home); } catch { /* Not created yet: the known names still apply. */ }
  if (options.writeRoots?.some((root) => sameOrInside(canonical(root), home))) {
    const linked = entries.filter((name) => name !== MEMORY).flatMap((name) => {
      const path = join(home, name);
      try { return lstatSync(path).isSymbolicLink() ? [realpathSync(path)] : []; } catch { return []; }
    }).filter((target) => !sameOrInside(home, target));
    return [
      { path: home, kind: "tree", reason: "agent-metadata", except: [join(home, MEMORY)], ...(existsSync(home) ? {} : { absent: true }) },
      ...linked.map((path) => ({ path, kind: "tree" as const, reason: "agent-metadata" as const })),
    ];
  }
  return [...new Set([...entries, ...chiliHomeStateNames()])].filter((name) => name !== MEMORY).sort().map((name) => {
    const path = join(home, name);
    return { path, kind: "tree" as const, reason: "agent-metadata" as const, ...(existsSync(path) ? {} : { absent: true }) };
  });
}

/** `realpath` of the path, or of its nearest existing ancestor plus the rest. */
function canonical(path: string): string {
  try { return realpathSync(path); } catch {
    const parent = join(path, "..");
    return parent === path ? path : join(canonical(parent), relative(parent, path));
  }
}

/**
 * Why `path` (canonical, absolute) can never be opened by a write approval, or
 * `undefined`: inside Chili's state, or inside the workspace root's own agent
 * metadata (`<workspace>/.chili`, `.agents`, `.codex`). Same-named directories
 * nested deeper in the workspace are ordinary workspace content, and outside it
 * ordinary files an approval may open, such as `~/.codex` or `~/.agents/skills`.
 * Memory under `CHILI_HOME` is the one exception to the state.
 */
export function protectedStateRefusal(path: string, options: { chiliHome?: string; state?: readonly SandboxProtectedObject[]; workspace?: string } = {}): string | undefined {
  // Memory stays approvable (decision §2), also when CHILI_HOME is the default `~/.chili`.
  if (options.chiliHome && sameOrInside(join(options.chiliHome, MEMORY), path)) return undefined;
  const state = options.state ?? (options.chiliHome ? chiliHomeProtectedObjects(options.chiliHome) : []);
  const object = state.find((candidate) => sameOrInside(candidate.path, path) && !candidate.except?.some((kept) => sameOrInside(kept, path)));
  if (object) return `Chili's own state (${object.path})`;
  // Only the workspace root's own metadata, exactly what the sandbox protects (Git topology).
  if (options.workspace && sameOrInside(options.workspace, path)) {
    const first = relative(options.workspace, path).split(/[\\/]/u)[0];
    if (first && (AGENT_METADATA_DIRECTORIES as readonly string[]).includes(first)) return `agent metadata (${first})`;
  }
  return undefined;
}

function sameOrInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}
