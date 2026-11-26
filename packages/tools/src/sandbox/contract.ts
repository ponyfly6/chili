/**
 * Shared contract between the host execution plan and the per-platform sandbox
 * backends (docs/permission-modes-design-2026-11-25.md §2, §3.1, §5, §8).
 *
 * Workstreams may ADD optional fields here. Do not rename or repurpose existing
 * fields without updating every backend and the acceptance suite.
 */

/** A boundary-crossing grant requested by the model via Bash `permission_targets`. */
export type SandboxNetworkTarget =
  | { kind: "loopback"; protocol: "tcp" | "udp"; port: number; operation: "connect" | "listen" }
  | { kind: "unix_socket"; path: string }
  | { kind: "lan"; address: string; protocol: "tcp" | "udp"; port: number; operation: "connect" | "listen" }
  /** Public-internet egress through the host managed proxy. Domains only explain intent. */
  | { kind: "internet"; purpose?: string; domains?: readonly string[] };

export interface SandboxWriteTarget {
  /** Absolute, canonical path once normalized by the host. */
  path: string;
  kind: "file" | "tree";
  /**
   * Where the authority comes from. `grant` marks a per-command increment
   * outside the shared roots; backends refuse hard links into or out of it so
   * its inodes cannot gain names inside roots that other sessions share.
   * Omitted means a shared root (workspace, Git work data).
   */
  origin?: "workspace" | "git" | "grant";
  /**
   * Object identity the approval is bound to (design §2.1): an existing object's
   * device and inode, or a pending object's nearest real parent plus the
   * remaining names. A replaced or recreated object no longer matches.
   */
  identity?: SandboxObjectIdentity;
}

export type SandboxObjectIdentity =
  | { state: "existing"; dev: number; ino: number; nlink: number; type: "file" | "directory" | "symlink" | "other" }
  | { state: "pending"; parent: { path: string; dev: number; ino: number }; remaining: string[] };

export interface PermissionTargets {
  network: readonly SandboxNetworkTarget[];
  write: readonly SandboxWriteTarget[];
}

export const EMPTY_PERMISSION_TARGETS: PermissionTargets = Object.freeze({ network: Object.freeze([]), write: Object.freeze([]) });

export type BashSandboxRequest = "use_default" | "require_escalated";

/** A path the backend must keep read-only (or absent) even inside a write root. */
export interface SandboxProtectedObject {
  path: string;
  kind: "file" | "tree";
  /** The object does not exist yet; the backend must refuse its creation. */
  absent?: boolean;
  /**
   * Trees only: paths inside the object that keep the access they would have
   * without it (CHILI_HOME's `memory/`). Backends that cannot express this get
   * the exception as its own write root as well (Linux mounts it over the
   * read-only tree).
   */
  except?: readonly string[];
  /** Why it is protected; shown in diagnostics only. */
  reason: "git-control" | "git-hooks" | "git-pointer" | "agent-metadata" | "hardlink-alias" | "package-store-link" | "explicit-deny";
}

/** Effective filesystem authority after D ∩ … − X − protected (design §2.1). */
export interface SandboxFilesystemPolicy {
  /** Phase one: the current user's whole-disk read access, minus `denyRead`. */
  readAll: true;
  denyRead: readonly string[];
  writeRoots: readonly SandboxWriteTarget[];
  /** Host-created private temp directory owned by this process tree. */
  privateTmp?: string;
  protectedObjects: readonly SandboxProtectedObject[];
  /** Directories whose rename/unlink/replace must be refused (ancestors of write roots and protected objects). */
  protectedAncestors: readonly string[];
}

export interface SandboxLoopbackGrant {
  protocol: "tcp" | "udp";
  port: number;
  operation: "connect" | "listen";
}

export interface SandboxLanGrant {
  address: string;
  protocol: "tcp" | "udp";
  port: number;
  operation: "connect" | "listen";
}

export interface SandboxEgressProxyGrant {
  /** Loopback port of the per-grant managed egress proxy (HTTP CONNECT + SOCKS5). */
  port: number;
  leaseId: string;
  /** `lan`: only approved LAN targets through the proxy; `internet` (default) also any public address. */
  mode?: "internet" | "lan";
  /** Display labels of the approved LAN targets (`address:port`). */
  lanTargets?: readonly string[];
}

/** Effective network authority; empty means fully offline (design §5). */
export interface SandboxNetworkPolicy {
  loopback: readonly SandboxLoopbackGrant[];
  unixSockets: readonly string[];
  lan: readonly SandboxLanGrant[];
  egressProxy?: SandboxEgressProxyGrant;
  /**
   * Session loopback (design §5, N4): TCP to any loopback port except
   * `excludePorts` (Chili's own listeners and the egress proxy pool); `listen`
   * also binds loopback ports. Never public internet, LAN or Unix sockets.
   * A backend that cannot honor `listen` must refuse the launch.
   */
  sessionLoopback?: SandboxSessionLoopback;
}

export interface SandboxSessionLoopback {
  connect: boolean;
  listen: boolean;
  excludePorts: readonly number[];
}

export interface SandboxPolicy {
  filesystem: SandboxFilesystemPolicy;
  network: SandboxNetworkPolicy;
}

export type SandboxBackendId = "macos-seatbelt" | "linux-bwrap" | "windows-helper";

export type SandboxFeatureStatus = "supported" | "partial" | "unsupported" | "unknown";

export interface SandboxCapabilities {
  backend: SandboxBackendId;
  /** Backend implementation + OS build; used as the capability version in plans. */
  version: string;
  /** False when any mandatory feature is not `supported`; restricted Bash is then disabled. */
  available: boolean;
  disabledReason?: string;
  features: {
    readAll: SandboxFeatureStatus;
    writeRoots: SandboxFeatureStatus;
    protectedObjects: SandboxFeatureStatus;
    hardlinkPrescan: SandboxFeatureStatus;
    runtimeHardlinkBlock: SandboxFeatureStatus;
    offlineByDefault: SandboxFeatureStatus;
    /** TCP connect to one approved loopback port (required, see sandbox/gate.ts). */
    loopbackConnect: SandboxFeatureStatus;
    loopbackListen: SandboxFeatureStatus;
    /**
     * UDP to an approved loopback port (optional). Absent means `unsupported`:
     * UDP loopback targets are then refused as `unsupported_target` before any card.
     */
    loopbackUdp?: SandboxFeatureStatus;
    unixSocketPath: SandboxFeatureStatus;
    lan: SandboxFeatureStatus;
    internetViaProxy: SandboxFeatureStatus;
    processTree: SandboxFeatureStatus;
  };
  /** Why a feature is `partial`/`unsupported`, for diagnostics and settings UI. */
  featureNotes?: Partial<Record<keyof SandboxCapabilities["features"], string>>;
}

/** One human-readable statement of what the compiled launch actually opens. */
export interface SandboxGrantSummary {
  kind: "write" | "loopback" | "unix_socket" | "lan" | "internet";
  label: string;
}

export interface SandboxLaunchRequest {
  argv: readonly string[];
  cwd: string;
  /** Canonical workspace root of the issuing session (Git and metadata protections are relative to it). */
  workspaceRoot?: string;
  env: Readonly<Record<string, string>>;
  policy: SandboxPolicy;
  signal?: AbortSignal;
}

/** A ready-to-spawn command line; foreground and managed background launches share it. */
export interface PreparedSandboxLaunch {
  backend: SandboxBackendId;
  executable: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd: string;
  grants: readonly SandboxGrantSummary[];
  /** Release backend resources (temp profiles, bridges, ACLs) after the whole process tree ends. */
  cleanup(): Promise<void>;
  /**
   * Present when the backend authorizes some objects by path only (macOS
   * Seatbelt single-file grants). Starts watching at once; reports the first
   * object replaced outside the sandbox, after which the Host must end the
   * whole tree (design §2.1). Returns a stop function. Call before spawning.
   */
  watchGrantedObjects?(onViolation: (violation: SandboxGrantViolation) => void): () => void;
  /**
   * Absent protected files this launch does not block from being created,
   * because the program reads them as soon as they exist and a placeholder
   * would break it (Linux: Git's `commondir`, `gitdir`, `config.worktree` and
   * missing include files). They were absent at launch. After the whole tree
   * ends, the Host must quarantine any that now exist and warn the user and
   * the model (defect D5).
   */
  watchAbsentAfterExit?: readonly string[];
}

export interface SandboxGrantViolation {
  path: string;
  reason: string;
}

export interface SandboxProbeOptions {
  signal?: AbortSignal;
  writeRoots?: readonly SandboxWriteTarget[];
  workspaceRoot?: string;
}

export interface SandboxBackend {
  readonly id: SandboxBackendId;
  /**
   * `writeRoots` additionally checks workspace-specific preconditions (for
   * example the hard-link scan limit) and reports them through `available`.
   * `workspaceRoot` runs the functional file cases on the volume that holds
   * this workspace (second enablement gate, sandbox/gate.ts); results are
   * cached per volume.
   */
  probe(options?: SandboxProbeOptions): Promise<SandboxCapabilities>;
  prepareLaunch(request: SandboxLaunchRequest): Promise<PreparedSandboxLaunch>;
}

/** Attached to Bash results so the model can re-request with explicit targets (design §6.1). */
export interface BashDenial {
  kind: "suspected_sandbox" | "launcher_failed" | "backend_unavailable";
  hint: string;
}

/** Structured refusal before any review or side effect (design §2.1 "无法授权"). */
export type PlanRefusalKind = "not_authorizable" | "backend_unavailable" | "unsupported_target" | "hard_deny";

/** Thrown by `prepareLaunch` when the policy cannot be enforced exactly as requested. */
export class SandboxLaunchRefusedError extends Error {
  override readonly name = "SandboxLaunchRefusedError";
  constructor(readonly kind: PlanRefusalKind, message: string) {
    super(message);
  }
}
