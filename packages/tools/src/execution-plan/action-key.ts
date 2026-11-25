import { createHmac, randomBytes } from "node:crypto";
import type { PermissionTargets } from "../sandbox/contract.js";
import type { ExecutionPlan } from "./plan.js";
import { canonicalJson } from "./plan.js";

/**
 * Keyed digest of a normalized action for "allow for this session" memory
 * (design §6.1). It covers the tool identity, the exact command bytes, cwd,
 * the effective env, foreground/background, normalized increments, target
 * identities and the actor's delegation. It excludes per-call ids, does not
 * normalize shell whitespace or quoting, and never matches prefixes.
 */
export class ActionKeyer {
  private readonly key: Buffer;

  constructor(key?: Uint8Array) {
    this.key = Buffer.from(key ?? randomBytes(32));
    if (this.key.byteLength < 16) throw new Error("Action key secret must be at least 16 bytes");
  }

  /** `increments` are the assessed Δ including object identities (direct writes carry none in the plan). */
  keyFor(plan: ExecutionPlan, increments: PermissionTargets = plan.authority.requested): string {
    const { action, authority, identity } = plan;
    const material = canonicalJson({
      v: 1,
      tool: { name: action.toolName, builtin: action.builtin, revision: action.toolRevision ?? null },
      // Shell actions are keyed by the exact command text; other tools by their full frozen input.
      command: action.shell ? { text: action.shell.command, background: action.shell.background } : null,
      input: action.shell ? null : action.input,
      cwd: action.cwd,
      workspace: action.workspaceRoot,
      // The digest covers every env override key and value exactly.
      env: action.shell ? { digest: action.shell.envDigest, keys: action.shell.envKeys } : null,
      sandbox: authority.sandbox,
      requested: increments,
      resources: action.resources ? { permission: action.resources.permission, patterns: action.resources.patterns } : null,
      actor: { session: identity.actorSessionId, chain: identity.delegationChain, delegation: plan.version.delegation },
    });
    return `action_${createHmac("sha256", this.key).update(material).digest("hex")}`;
  }

  /**
   * One-time correction fingerprint (design §6.2): the action key plus every
   * normalized argument and the stated justification, so only a call identical
   * in all of them matches.
   */
  correctionKeyFor(plan: ExecutionPlan, increments: PermissionTargets = plan.authority.requested): string {
    const material = canonicalJson({ v: 1, action: this.keyFor(plan, increments), input: plan.action.input,
      justification: plan.authority.justification ?? null, invocation: plan.action.invocation });
    return `correction_${createHmac("sha256", this.key).update(material).digest("hex")}`;
  }
}
