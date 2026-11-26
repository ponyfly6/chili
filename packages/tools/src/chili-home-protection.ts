import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { AGENT_METADATA_DIRECTORIES } from "./git-topology/topology.js";
import type { SandboxProtectedObject } from "./sandbox/contract.js";

/**
 * Chili's own state under `CHILI_HOME` (design §2.1, §6.2): settings, credentials,
 * the store (denial corrections, review history), `run/` leases and ports. The
 * one rule the approvals, the direct file tools and the OS sandbox enforce: no
 * approval, grant root, MCP declaration or session switch opens any of it; only
 * Memory, which an approval may change (decision §2), is left out. Protecting the
 * whole tree also covers names that do not exist yet (a planted config, a SQLite
 * WAL, a lock, a temp file Chili creates later).
 */
/** The only top-level entry an approval may change. */
const MEMORY = "memory";

/**
 * Every protected object of `chiliHome`, wherever it lies (round 6 §1): the
 * whole tree except `memory/`, the same for approvals, direct writes and the
 * sandbox. A top-level link is protected as a path by the tree itself (also
 * when it dangles or leads into `memory/`, whose targets stay Memory); where a
 * link leads outside `CHILI_HOME`, the target is protected too, so writing
 * through it is refused. `writeRoots` is accepted for callers that pass it; the
 * answer no longer depends on it.
 */
export function chiliHomeProtectedObjects(chiliHome: string, _options: { writeRoots?: readonly string[] } = {}): SandboxProtectedObject[] {
  const home = canonical(chiliHome);
  let entries: string[] = [];
  try { entries = readdirSync(home); } catch { /* Not created yet: the tree is protected before it exists. */ }
  const linked = entries.filter((name) => name !== MEMORY).flatMap((name) => {
    const path = join(home, name);
    try { return lstatSync(path).isSymbolicLink() ? [realpathSync(path)] : []; } catch { return []; }
  }).filter((target) => !sameOrInside(home, target));
  return [
    { path: home, kind: "tree", reason: "agent-metadata", except: [join(home, MEMORY)], ...(existsSync(home) ? {} : { absent: true }) },
    ...[...new Set(linked)].map((path) => ({ path, kind: "tree" as const, reason: "agent-metadata" as const })),
  ];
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
