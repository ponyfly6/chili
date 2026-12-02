/**
 * Rules shared by every Chili Seatbelt profile: deny by default, whole-disk
 * read (design §8.1), and the minimum runtime services shells, Bun, Node,
 * Python and common build tools need. No file writes and no network here.
 */
export const SEATBELT_BASE_POLICY = String.raw`(version 1)

(deny default)

; Child processes inherit this profile, so nested sandbox-exec cannot relax it.
(allow process-exec)
(allow process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))

; Phase one intentionally permits reads while restricting all writes below.
(allow file-read*)
(allow file-write-data
  (require-all
    (path "/dev/null")
    (vnode-type CHARACTER-DEVICE)))
; /dev/fd/N re-opens an existing descriptor; fdesc refuses to widen a
; read-only one (EACCES), so this only enables "> /dev/stderr" and the like.
(allow file-write-data (regex #"^/dev/fd/[0-9]+$"))

; Runtime discovery used by shells, Bun, Node, Python, and common build tools.
(allow sysctl-read)
(allow sysctl-write (sysctl-name "kern.grade_cputype"))
(allow iokit-open (iokit-registry-entry-class "RootDomainUserClient"))
(allow ipc-posix-sem)
(allow ipc-posix-shm-read-data
  ipc-posix-shm-write-create
  ipc-posix-shm-write-unlink
  (ipc-posix-name-regex #"^/__KMP_REGISTERED_LIB_[0-9]+$"))
(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))
(allow mach-lookup
  (global-name "com.apple.PowerManagement.control")
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.cfprefsd.daemon")
  (global-name "com.apple.cfprefsd.agent")
  (local-name "com.apple.cfprefsd.agent"))
(allow user-preference-read)
`;

/**
 * Fcntls that mutate an inode through a read-only descriptor, bypassing
 * file-write*: F_SETPROTECTIONCLASS (64), F_MAKECOMPRESSED (80) and
 * F_TRANSFEREXTENTS (110). 64 is not covered by Codex; see hardlink-spike.test.ts.
 * Seatbelt cannot scope system-fcntl by path, so the deny is global.
 */
export const SEATBELT_MUTATING_FCNTL_DENY = "(deny system-fcntl (fcntl-command 64 80 110))";

/** Match conventional store paths at any depth, including paths that appear after launch. */
export const SEATBELT_PNPM_STORE_DENY = String.raw`(deny file-write* (regex #"/node_modules/\.pnpm(/.*)?$"))`;
