import { existsSync, readdirSync } from "node:fs";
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

/** Every protected object under `chiliHome`: existing top-level entries except Memory, plus the known names. */
export function chiliHomeProtectedObjects(chiliHome: string): SandboxProtectedObject[] {
  let entries: string[] = [];
  try { entries = readdirSync(chiliHome); } catch { /* Not created yet: the known names still apply. */ }
  return [...new Set([...entries, ...chiliHomeStateNames()])].filter((name) => name !== MEMORY).sort().map((name) => {
    const path = join(chiliHome, name);
    return { path, kind: "tree" as const, reason: "agent-metadata" as const, ...(existsSync(path) ? {} : { absent: true }) };
  });
}

/**
 * Why `path` (canonical, absolute) can never be opened by a write approval, or
 * `undefined`: inside Chili's state, or inside any `.chili`, `.agents` or `.codex`
 * directory outside the workspace (design §4.1: increments outside the workspace
 * never open agent metadata either), or the workspace's own top-level ones.
 * Memory under `CHILI_HOME` is the one exception.
 */
export function protectedStateRefusal(path: string, options: { chiliHome?: string; state?: readonly SandboxProtectedObject[]; workspace?: string } = {}): string | undefined {
  // Memory stays approvable (decision §2), also when CHILI_HOME is the default `~/.chili`.
  if (options.chiliHome && sameOrInside(join(options.chiliHome, MEMORY), path)) return undefined;
  const state = options.state ?? (options.chiliHome ? chiliHomeProtectedObjects(options.chiliHome) : []);
  const object = state.find((candidate) => sameOrInside(candidate.path, path));
  if (object) return `Chili's own state (${object.path})`;
  // Inside the workspace only its own top-level metadata is protected (the Git topology); nested
  // directories of the same name stay ordinary workspace content there.
  if (options.workspace && sameOrInside(options.workspace, path)) {
    const first = relative(options.workspace, path).split(/[\\/]/u)[0];
    return first && (AGENT_METADATA_DIRECTORIES as readonly string[]).includes(first) ? `agent metadata (${first})` : undefined;
  }
  const segment = path.split(/[\\/]/u).find((part) => (AGENT_METADATA_DIRECTORIES as readonly string[]).includes(part));
  if (segment) return `agent metadata (${segment})`;
  return undefined;
}

function sameOrInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}
