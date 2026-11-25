/**
 * Pure helpers for the Linux backend: environment classification and the
 * mapping from known helper/bubblewrap failures to repair hints (design §8.3).
 */

/** Output of `chili-linux-sandbox info`. */
export interface LinuxHelperInfo {
  helperVersion: string;
  kernel: string;
  arch: string;
  bwrap: string | null;
  bwrapVersion: string | null;
  disableUserns: boolean | null;
  wsl: boolean;
  wsl1: boolean;
  apparmorRestrictUnprivilegedUserns: string | null;
  unprivilegedUsernsClone: string | null;
  maxUserNamespaces: string | null;
  cgroupDelegated: boolean;
}

export type LinuxEnvironmentKind = "native" | "wsl1" | "wsl2";

/** Same heuristic as Codex `sandboxing/src/bwrap.rs` (`proc_version_indicates_wsl1`). */
export function classifyProcVersion(procVersion: string): LinuxEnvironmentKind {
  const text = procVersion.toLowerCase();
  const marker = /wsl(\d+)/.exec(text);
  if (marker) return marker[1] === "1" ? "wsl1" : "wsl2";
  if (text.includes("microsoft")) return text.includes("microsoft-standard") ? "wsl2" : "wsl1";
  return "native";
}

/** Messages bubblewrap prints when it may not create the namespaces (Codex `USER_NAMESPACE_FAILURES`). */
const USER_NAMESPACE_FAILURES = [
  "No permissions to create new namespace",
  "No permissions to create a new namespace",
  "setting up uid map: Permission denied",
  "loopback: Failed RTM_NEWADDR",
  "loopback: Failed RTM_NEWLINK",
  "Creating new namespace failed",
  "unshare failed",
];

export const PROC_MOUNT_FAILURE = "Can't mount proc";

export type LinuxFailureKind =
  | "userns_denied"
  | "proc_mount_denied"
  | "bwrap_missing"
  | "wsl1"
  | "unsupported_target"
  | "policy"
  | "protection_lost"
  | "helper_failed";

export interface LinuxFailure {
  kind: LinuxFailureKind;
  hint: string;
}

export interface FailureContext {
  info?: Pick<LinuxHelperInfo, "apparmorRestrictUnprivilegedUserns" | "unprivilegedUsernsClone" | "maxUserNamespaces"> | undefined;
  inContainer?: boolean;
}

/** The profile Ubuntu 24.04 documents for programs that need unprivileged user namespaces. */
export const BWRAP_APPARMOR_PROFILE = [
  "abi <abi/4.0>,",
  "include <tunables/global>",
  "profile bwrap /usr/bin/bwrap flags=(unconfined) {",
  "  userns,",
  "  include if exists <local/bwrap>",
  "}",
].join("\n");

const FULL_ACCESS_FALLBACK = "Until then, restricted Bash stays disabled; switching this session to Full access runs commands without the sandbox.";

export function userNamespaceHint(context: FailureContext = {}): string {
  const info = context.info;
  if (info?.apparmorRestrictUnprivilegedUserns === "1") {
    return [
      "Ubuntu's AppArmor policy blocks unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns=1), which bubblewrap needs.",
      "Fix: allow bwrap with an AppArmor profile. Create /etc/apparmor.d/bwrap with:\n",
      `${BWRAP_APPARMOR_PROFILE}\n`,
      "then run `sudo apparmor_parser -r /etc/apparmor.d/bwrap`. (Less safe alternative: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.)",
      FULL_ACCESS_FALLBACK,
    ].join(" ");
  }
  if (info?.unprivilegedUsernsClone === "0") {
    return `This kernel disables unprivileged user namespaces. Fix: \`sudo sysctl -w kernel.unprivileged_userns_clone=1\`. ${FULL_ACCESS_FALLBACK}`;
  }
  if (info?.maxUserNamespaces === "0") {
    return `User namespaces are disabled (user.max_user_namespaces=0). Fix: \`sudo sysctl -w user.max_user_namespaces=15000\`. ${FULL_ACCESS_FALLBACK}`;
  }
  if (context.inContainer) {
    return [
      "This container does not allow creating user namespaces, which the Linux sandbox needs (common in devcontainers and CI runners).",
      "Fix: start the container with a seccomp/AppArmor profile that permits unshare(CLONE_NEWUSER), e.g. `--security-opt seccomp=unconfined --security-opt apparmor=unconfined`, or run Chili on the host.",
      FULL_ACCESS_FALLBACK,
    ].join(" ");
  }
  return `bubblewrap could not create the user/network namespaces the sandbox needs. Check that unprivileged user namespaces are enabled. ${FULL_ACCESS_FALLBACK}`;
}

export function classifyLinuxFailure(stderr: string, context: FailureContext = {}): LinuxFailure {
  const helperError = /chili-linux-sandbox: error\[([a-z_]+)\]: (.*)/.exec(stderr);
  if (USER_NAMESPACE_FAILURES.some((needle) => stderr.includes(needle))) {
    return { kind: "userns_denied", hint: userNamespaceHint(context) };
  }
  if (stderr.includes(PROC_MOUNT_FAILURE)) {
    return { kind: "proc_mount_denied", hint: "bubblewrap could not mount a fresh /proc (restricted container); the sandbox retries without it." };
  }
  if (stderr.includes("WSL1")) {
    return { kind: "wsl1", hint: "WSL1 cannot create the user namespaces the Linux sandbox needs. Use WSL2 for sandboxed commands." };
  }
  if (stderr.includes("bubblewrap (bwrap) is not installed")) {
    return { kind: "bwrap_missing", hint: `Install bubblewrap from the system package manager (for example \`sudo apt install bubblewrap\`). ${FULL_ACCESS_FALLBACK}` };
  }
  if (helperError) {
    const [, category, message] = helperError;
    if (category === "unsupported_target") return { kind: "unsupported_target", hint: message ?? "unsupported target" };
    if (category === "policy") return { kind: "policy", hint: message ?? "invalid sandbox policy" };
    if (category === "protection_lost") return { kind: "protection_lost", hint: message ?? "a protected path changed outside the sandbox" };
    return { kind: "helper_failed", hint: message ?? "the Linux sandbox helper failed" };
  }
  const lastLine = stderr.trim().split("\n").at(-1) ?? "";
  return { kind: "helper_failed", hint: lastLine || "the Linux sandbox helper failed without output" };
}
