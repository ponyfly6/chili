import type { SandboxProtectedObject } from "../sandbox/contract.js";
import { isSameOrInside } from "./fs-utils.js";
import type { GitTopology } from "./types.js";

export interface ProtectedPathMatch {
  object: SandboxProtectedObject;
  /** `path`: the target is the object or inside a protected tree; `ancestor`: renaming/deleting it would move protected objects; `identity`: a hard-link alias of a protected file. */
  via: "path" | "ancestor" | "identity";
}

export interface ProtectedPathQuery {
  /** Every spelling of the target: logical, canonical, canonical parent plus remaining components. */
  paths: readonly string[];
  /** `${dev}:${ino}` of the existing target, if any. */
  identity?: string;
}

/** Match a target against the protected objects of a topology, honoring case-insensitive volumes. */
export function findProtectedMatch(topology: GitTopology, query: ProtectedPathQuery): ProtectedPathMatch | undefined {
  const caseInsensitive = topology.caseInsensitive;
  for (const object of topology.protectedObjects) {
    for (const path of query.paths) {
      if (object.kind === "tree" ? isSameOrInside(object.path, path, caseInsensitive) : samePath(object.path, path, caseInsensitive)) {
        // A tree's exceptions keep their own access (CHILI_HOME's memory/).
        if (object.except?.some((kept) => isSameOrInside(kept, path, caseInsensitive))) continue;
        return { object, via: "path" };
      }
    }
  }
  if (query.identity && topology.protectedIdentities.includes(query.identity)) {
    return { object: { path: query.paths[0] ?? "", kind: "file", reason: "hardlink-alias" }, via: "identity" };
  }
  for (const ancestor of topology.protectedAncestors) {
    for (const path of query.paths) {
      // Writing a file where a protected ancestor directory is would replace it.
      if (samePath(ancestor, path, caseInsensitive)) {
        return { object: { path: ancestor, kind: "tree", reason: "git-control" }, via: "ancestor" };
      }
    }
  }
  return undefined;
}

function samePath(left: string, right: string, caseInsensitive: boolean): boolean {
  return caseInsensitive ? left.toLowerCase() === right.toLowerCase() : left === right;
}
