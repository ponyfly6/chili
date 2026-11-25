import { posix } from "node:path";

/** Delegated caps whose values are compared by meaning, not by string (design §2.1). */
export const SEMANTIC_CAP_KEYS = ["read", "network", "extraWrite"] as const;
export type SemanticCapKey = (typeof SEMANTIC_CAP_KEYS)[number];

const NETWORK_KINDS = new Set(["loopback", "lan", "unix_socket", "internet"]);

/** True when `value` grants no more than `cap` (a path inside a root, a target of a kind). */
export function capWithin(key: SemanticCapKey, value: string, cap: string): boolean {
  if (cap === "*") return true;
  if (value === "*") return false;
  if (value === cap) return true;
  if (key === "network") return NETWORK_KINDS.has(cap) && value.startsWith(`${cap}:`);
  if (!posix.isAbsolute(value) || !posix.isAbsolute(cap)) return false;
  const root = posix.normalize(cap).replace(/\/+$/, "");
  const path = posix.normalize(value);
  return root === "" ? true : path === root || path.startsWith(`${root}/`);
}

/**
 * The narrowest common cap of several (each a list or `["*"]`): for every pair
 * of values the one inside the other is kept, so `/repo` ∩ `/repo/src` is
 * `/repo/src` and `loopback` ∩ `loopback:tcp:3000:connect` is the target.
 * Disjoint values grant nothing; an explicit `[]` stays empty.
 */
export function intersectSemanticCaps(key: SemanticCapKey, sets: readonly (readonly string[])[]): string[] | undefined {
  if (!sets.length) return undefined;
  let result: string[] = ["*"];
  for (const set of sets) {
    const next = new Set<string>();
    for (const left of result) {
      for (const right of set) {
        if (capWithin(key, right, left)) next.add(right);
        else if (capWithin(key, left, right)) next.add(left);
      }
    }
    result = [...next];
  }
  return result.includes("*") ? ["*"] : result.sort();
}

/** Values of `requested` that the `parent` cap does not cover (a spawn can only narrow). */
export function capsBeyond(key: SemanticCapKey, requested: readonly string[], parent: readonly string[] | undefined): string[] {
  if (parent === undefined) return [];
  return requested.filter((value) => !parent.some((cap) => capWithin(key, value, cap)));
}
