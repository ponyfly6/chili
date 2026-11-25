# chili-linux-sandbox

Chili's Linux sandbox helper (design §8.3). The CLI runs restricted Bash, the
fixed `rg`/Git helpers and local MCP servers through it. It builds the
bubblewrap mount plan from a `SandboxPolicy`, installs `no_new_privs` and
seccomp, bridges granted loopback ports into the network namespace, and brokers
the one approved Unix socket. `SPIKE.md` records the measurements behind the
design. There is no Landlock fallback: if the probe fails, the restricted
permission modes cannot run shell commands, and Full access is the only way
to run them.

## Build

Release builds are static musl binaries. The helper's host-side stage runs
outside the sandbox, and a static binary has no dynamic loader that an
`LD_*` variable could steer. They are linked with `rust-lld`, which ships with
every rustup toolchain, so the same command works on Linux and macOS hosts:

```sh
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
cd native/linux-sandbox
CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld \
  cargo build --release --locked --target x86_64-unknown-linux-musl
CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld \
  cargo build --release --locked --target aarch64-unknown-linux-musl
cargo test --release --locked
```

`bun run release:build` does this for every Linux target in
`scripts/release/config.ts`. It puts the helper, mode 0755, beside `chili` in
the same `chili-<version>-linux-<arch>.tar.gz`. A missing Rust toolchain, musl
target or `rust-lld` stops the build with the command to fix it. A dynamically
linked or wrong-CPU helper is also refused.

## Where Chili looks for it

Chili only takes the helper from install locations that no sandbox can write:

1. `$CHILI_LINUX_SANDBOX_HELPER`, if set. It is read from the environment that
   starts Chili, never from a tool call. This is the only way to use a cargo
   build (`target/.../chili-linux-sandbox`); development checkouts are not
   searched.
2. Next to the `chili` executable. The release tarball, `install.sh`
   (`~/.local/bin/chili-linux-sandbox`) and the npm package
   (`<package>/bin/chili-linux-sandbox`, beside `chili-native`) all use this
   layout.
3. `$CHILI_HOME/bin/chili-linux-sandbox` (default `~/.chili/bin`).

Every probe and every launch checks the chosen file again:

- It is a regular executable, mode 0755 or stricter, owned by you or root.
- None of its parent directories is writable by others, unless it is sticky,
  like `/tmp`.
- No symlink on its path is owned by anyone but root.
- It is not inside a write root, the private temp directory or the workspace
  of that launch.

Its device, inode, size and mtime are pinned at the first successful check. A
replaced helper is never run again: restricted Bash stays unavailable until
the sandbox is probed again explicitly (restart Chili after reinstalling).

Inside the sandbox the helper is always available read-only at
`/run/chili/bin/chili-linux-sandbox`, because its host path may be hidden
there (host `/tmp` is replaced by a private one).

## Requirements

- Linux 5.6 or newer, which provides `pidfd_getfd`, `openat2` and seccomp user
  notification. Ubuntu 24.04 ships 6.8.
- bubblewrap installed as a root-owned binary in `/usr/bin`, `/usr/local/bin`
  or `/bin` (`sudo apt install bubblewrap`). A copy on `PATH` inside a
  workspace is ignored.
- Unprivileged user namespaces.

Check a machine with the probe Chili itself runs:

```sh
chili --chili-sandbox-probe   # JSON report; exit 0 = available, 3 = unavailable
```

## When the probe fails

**Ubuntu 23.10+/24.04: AppArmor restricts unprivileged user namespaces**
(`kernel.apparmor_restrict_unprivileged_userns=1`; bwrap reports "No
permissions to create new namespace" or "setting up uid map: Permission
denied"). Allow only bwrap. Create `/etc/apparmor.d/bwrap` with:

```
abi <abi/4.0>,
include <tunables/global>
profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
```

then run `sudo apparmor_parser -r /etc/apparmor.d/bwrap`. Turning the
restriction off for everything (`sudo sysctl -w
kernel.apparmor_restrict_unprivileged_userns=0`) also works, but is less safe.

**Containers (Docker, devcontainers, CI runners).** The default seccomp and
AppArmor profiles forbid creating user namespaces. Start the container with
`--security-opt seccomp=unconfined --security-opt apparmor=unconfined`, or run
Chili on the host. If the container also masks `/proc` ("Can't mount proc on
/newroot/proc"), the probe retries without a fresh `/proc` on its own. The PID
namespace still isolates the process tree, and seccomp blocks nested user
namespaces instead of bwrap's `--disable-userns`.

**Other kernels.** If `kernel.unprivileged_userns_clone=0`, run `sudo sysctl -w
kernel.unprivileged_userns_clone=1`. If `user.max_user_namespaces=0`, raise it
(for example to 15000).

**WSL1** cannot create user namespaces. Use WSL2, where the helper also hides
`/run/WSL`.

**"the helper … is writable by other users / is inside … / goes through a
symlink / changed after it was checked".** Reinstall the helper with mode
0755 into one of the locations above, outside any workspace, then restart
Chili. Docker bind mounts on some hosts show files as 0777. Copy the helper
into the container (`install -m 755`) instead of running it from the mount.

## Tests

```sh
export CHILI_LINUX_SANDBOX_HELPER=/path/to/chili-linux-sandbox   # 0755, trusted location
CHILI_REQUIRE_LINUX_SANDBOX=1 bun test packages/tools/src/sandbox/linux
bun test scripts/release            # packaging: helper beside the CLI, npm and install.sh
bun run release:smoke linux-x64     # on Linux: helper static, found, and the real probe passes
```

Without `CHILI_REQUIRE_LINUX_SANDBOX=1`, the real-process tests skip when no
trusted helper is configured. On macOS the release smoke runs Linux targets in
a minimal container and skips the probe, printing why. Set
`CHILI_RELEASE_SMOKE_SANDBOX_IMAGE` to an image with bwrap to run the probe
there too. CI: `.github/workflows/linux-sandbox.yml`, called from `ci.yml`.
