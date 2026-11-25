import { createHash } from "node:crypto";
import type { RuntimePermissionProfileId, SessionId, ToolCallId, TurnId } from "@chili/protocol";
import type { BashSandboxRequest, PermissionTargets } from "../sandbox/contract.js";
import { EMPTY_PERMISSION_TARGETS } from "../sandbox/contract.js";
import { intersectSemanticCaps } from "./caps.js";
import type { ToolAccessPolicy, ToolResourceDenials, ToolResourceSpecWithDefaults } from "../types.js";

/**
 * One immutable description of an operation and its effective authority
 * (design §2). The executor builds it from frozen arguments, the trusted tool
 * definition and the Host-resolved identity. The model can only *request*
 * targets; nothing in a plan is supplied as a grant by the model.
 */
export interface ExecutionPlanIdentity {
  readonly rootSessionId: SessionId;
  readonly callSeq?: number;
  /** The root session's current human input; nested and child calls share it. */
  readonly rootTurnId: TurnId;
  readonly actorSessionId: SessionId;
  /** Root first, actor last. */
  readonly delegationChain: readonly SessionId[];
  /** Display label for a sub-agent actor (name and path). */
  readonly actorLabel?: string;
  readonly turnId: TurnId;
  readonly callId: ToolCallId;
  readonly parentCallId?: ToolCallId;
  readonly attemptId: string;
}

export interface ExecutionPlanShellAction {
  /** The exact command text; never normalized. */
  readonly command: string;
  readonly background: boolean;
  /** Digest of the exact env overrides (keys and values). */
  readonly envDigest: string;
  readonly envKeys: readonly string[];
}

export interface ExecutionPlanAction {
  readonly toolName: string;
  /** Host-registered built-in definitions only. */
  readonly builtin: boolean;
  readonly toolRevision?: string;
  readonly invocation: "direct" | "code";
  readonly input: unknown;
  /** Canonical working directory of the operation. */
  readonly cwd: string;
  /** Canonical authoritative workspace root of the session. */
  readonly workspaceRoot: string;
  readonly shell?: ExecutionPlanShellAction;
  readonly resources?: ToolResourceSpecWithDefaults;
}

/** `D` (§2.1): conservative intersection of every ancestor's delegated caps. */
export interface ExecutionDelegation {
  readonly allowedTools?: readonly string[];
  readonly deniedTools?: readonly string[];
  /** Delegated read upper bound (files workstream); undefined inherits. */
  readonly read?: readonly string[];
  readonly writeScope?: readonly string[];
  readonly executeScope?: readonly string[];
  /** Delegable network targets (`networkTargetKey`, kind names or `*`). Undefined inherits. */
  readonly network?: readonly string[];
  /** Delegable writes outside the workspace (absolute canonical paths or `*`). Undefined inherits. */
  readonly extraWrite?: readonly string[];
}

export interface ExecutionPlanAuthority {
  readonly sandbox: BashSandboxRequest | "not_applicable";
  /** Model-supplied explanation; never grants anything. */
  readonly justification?: string;
  /** What the model asked for ("可以申请"). */
  readonly requested: PermissionTargets;
  readonly delegation: ExecutionDelegation;
  /** `X` (§2.1): explicit denials from every level. */
  readonly denials: ToolResourceDenials;
  /** Backend-enforced resource scope derived from `D`. */
  readonly executionPolicy?: ToolAccessPolicy;
}

/** The permission mode and revisions a call was prepared under (design §2 `version`). */
export interface ExecutionPermissionBinding {
  readonly profile: RuntimePermissionProfileId;
  readonly revision: number;
  readonly globalRevision?: number;
}

export interface ExecutionPlanVersion {
  readonly registryRevision?: number;
  /** Bound at preparation, before the call queues; any later mode or revision change voids the plan. */
  readonly permission?: ExecutionPermissionBinding;
  /** Digest of `D` and `X`; any change invalidates the plan. */
  readonly delegation: string;
}

export interface ExecutionPlan {
  readonly identity: ExecutionPlanIdentity;
  readonly action: ExecutionPlanAction;
  readonly authority: ExecutionPlanAuthority;
  readonly version: ExecutionPlanVersion;
  /** Display-safe digest of everything above. */
  readonly digest: string;
}

export interface CreateExecutionPlanInput {
  identity: ExecutionPlanIdentity;
  action: ExecutionPlanAction;
  authority: Omit<ExecutionPlanAuthority, "requested" | "denials"> & {
    requested?: PermissionTargets;
    denials?: ToolResourceDenials;
  };
  registryRevision?: number;
  permission?: ExecutionPermissionBinding;
}

const EMPTY_DENIALS: ToolResourceDenials = Object.freeze({ readPaths: Object.freeze([]), writePaths: Object.freeze([]) });

export function createExecutionPlan(input: CreateExecutionPlanInput): ExecutionPlan {
  const denials = input.authority.denials ?? EMPTY_DENIALS;
  const authority: ExecutionPlanAuthority = {
    sandbox: input.authority.sandbox,
    ...(input.authority.justification !== undefined ? { justification: input.authority.justification } : {}),
    requested: input.authority.requested ?? EMPTY_PERMISSION_TARGETS,
    delegation: input.authority.delegation,
    denials: { readPaths: [...new Set(denials.readPaths)].sort(), writePaths: [...new Set(denials.writePaths)].sort() },
    ...(input.authority.executionPolicy ? { executionPolicy: input.authority.executionPolicy } : {}),
  };
  const version: ExecutionPlanVersion = {
    ...(input.registryRevision === undefined ? {} : { registryRevision: input.registryRevision }),
    ...(input.permission ? { permission: { ...input.permission } } : {}),
    delegation: digestOf({ delegation: authority.delegation, denials: authority.denials, executionPolicy: authority.executionPolicy ?? null }),
  };
  const body = { identity: input.identity, action: input.action, authority, version };
  return deepFreeze({ ...body, digest: `plan_${digestOf(body)}` });
}

export function shellEnvDigest(env: Readonly<Record<string, string>> | undefined): string {
  return digestOf(Object.entries(env ?? {}).sort(([left], [right]) => left.localeCompare(right)));
}

/** Canonical JSON (sorted keys) for digests and HMAC inputs. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

export function digestOf(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 32);
}

/** Mirrors `intersectAgentPolicies` (core/agent-control.ts) and adds the network and extra-write caps. */
export function intersectToolAccessPolicies(policies: readonly (ToolAccessPolicy | undefined)[]): ExecutionDelegation {
  const result: Record<string, string[]> = {};
  for (const key of ["allowedTools", "read", "writeScope", "executeScope", "network", "extraWrite"] as const) {
    const sets = policies.flatMap((policy) => policy?.[key] === undefined ? [] : [policy[key]!.map((value) =>
      key === "allowedTools" ? value.trim().toLowerCase() : value.trim())]);
    if (key === "read" || key === "network" || key === "extraWrite") {
      const caps = intersectSemanticCaps(key, sets);
      if (caps) result[key] = caps;
      continue;
    }
    const restricted = sets.filter((set) => !set.includes("*"));
    if (restricted.length) result[key] = [...new Set(restricted[0]!)].filter((value) => restricted.every((set) => set.includes(value))).sort();
    else if (sets.length) result[key] = ["*"];
  }
  const denied = policies.flatMap((policy) => policy?.deniedTools?.map((value) => value.trim().toLowerCase()) ?? []);
  if (denied.length) result.deniedTools = [...new Set(denied)].sort();
  return result as ExecutionDelegation;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().flatMap((key) => {
      const item = (value as Record<string, unknown>)[key];
      return item === undefined ? [] : [[key, sortKeys(item)]];
    }));
  }
  return value;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item, seen);
  }
  return value;
}
