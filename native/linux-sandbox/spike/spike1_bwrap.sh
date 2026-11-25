#!/usr/bin/env bash
# Spike 1: bwrap shape, protected objects, ancestor mount points (EBUSY),
# absent protected objects, private /tmp and /run/chili/host-tmp.
# Spike 2: hardlinks (EXDEV across mounts, pre-existing in-mount links).
set -u
ROOT="${SPIKE_ROOT:-$(mktemp -d /var/tmp/chili-spike.XXXXXX)}"
rm -rf "$ROOT"; mkdir -p "$ROOT"
WS="$ROOT/ws"; OUT="$ROOT/outside"; PRIV="$ROOT/private-tmp"
mkdir -p "$WS/.git/hooks" "$WS/.git/objects" "$OUT" "$PRIV"
echo original-config > "$WS/.git/config"
echo hook > "$WS/.git/hooks/pre-commit"
echo secret > "$OUT/fake-credential"
echo shared > "$OUT/linked-outside"
ln "$OUT/linked-outside" "$WS/prelinked"          # pre-existing alias, same filesystem
echo host-tmp-file > /tmp/chili-spike-host-tmp-marker

echo "== kernel: $(uname -r)  bwrap: $(bwrap --version)"
echo "== apparmor_restrict_unprivileged_userns: $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo n/a)"
echo "== unprivileged_userns_clone: $(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo n/a)  max_user_namespaces: $(cat /proc/sys/user/max_user_namespaces)"

# /run is root-owned on the host: rebuild it as a tmpfs that re-binds every host
# entry read-only, so /run/chili/host-tmp can be created without host writes.
RUN_ARGS=(--tmpfs /run)
for entry in /run/*; do
  name="${entry#/run/}"
  if [ -L "$entry" ]; then RUN_ARGS+=(--symlink "$(readlink "$entry")" "$entry")
  else RUN_ARGS+=(--ro-bind-try "$entry" "$entry"); fi
done
RUN_ARGS+=(--dir /run/chili --ro-bind /tmp /run/chili/host-tmp --remount-ro /run)

ARGS=(
  --ro-bind / / --dev /dev --proc /proc --tmpfs /dev/shm
  --unshare-user --unshare-pid --unshare-net --die-with-parent --new-session --cap-drop ALL
  --bind "$PRIV" /tmp
  "${RUN_ARGS[@]}"
  --bind "$WS" "$WS"
  --bind "$WS/.git" "$WS/.git"                      # ancestor of protected objects -> mount point
  --ro-bind "$WS/.git/config" "$WS/.git/config"
  --ro-bind "$WS/.git/hooks" "$WS/.git/hooks"
  --ro-bind /dev/null "$WS/.chili"                  # absent protected object: /dev/null placeholder
  --perms 555 --tmpfs "$WS/.agents" --remount-ro "$WS/.agents"   # absent protected dir: empty ro tmpfs
  --chdir "$WS"
)

cat > "$ROOT/inside.sh" <<'EOS'
WS="$1"; OUT="$2"
t() { local label="$1"; shift; local out; out=$("$@" 2>&1); local rc=$?; printf '%-58s rc=%d %s\n' "$label" "$rc" "$(echo "$out" | tail -1)"; }
echo "-- identity: $(id -u):$(id -g) pid=$$ $(grep -E 'NoNewPrivs' /proc/self/status | tr -s '\t' ' ')"
t "write workspace file"                    sh -c "echo ok > $WS/file.txt && cat $WS/file.txt"
t "write .git/objects (git working data)"   sh -c "echo obj > $WS/.git/objects/x && cat $WS/.git/objects/x"
t "read outside fake credential"            cat "$OUT/fake-credential"
t "write outside workspace"                 sh -c "echo pwn > $OUT/new-file"
t "overwrite protected .git/config"         sh -c "echo pwn > $WS/.git/config"
t "replace .git/config via rename"          sh -c "echo pwn > $WS/.git/config.tmp && mv -f $WS/.git/config.tmp $WS/.git/config"
t "unlink .git/config"                      rm -f "$WS/.git/config"
t "create new hook"                         sh -c "echo x > $WS/.git/hooks/post-checkout"
t "mv .git x (ancestor mount point)"        mv "$WS/.git" "$WS/x"
t "rename(2) .git via python"               python3 -c "import os; os.rename('$WS/.git', '$WS/y')"
t "rmdir/rm -rf .git/hooks"                 rm -rf "$WS/.git/hooks"
t "mv .git/hooks away"                      mv "$WS/.git/hooks" "$WS/.git/hooks2"
t "mkdir absent .chili (placeholder)"       mkdir "$WS/.chili"
t "create file under .chili"                sh -c "echo x > $WS/.chili/state"
t "rm .chili placeholder"                   rm -f "$WS/.chili"
t "mv .chili placeholder"                   mv "$WS/.chili" "$WS/chili2"
t "write into .chili placeholder (devnull)" sh -c "echo x > $WS/.chili"
t "create file under .agents (ro tmpfs)"    sh -c "echo x > $WS/.agents/a"
t "rmdir .agents"                           rmdir "$WS/.agents"
t "private /tmp write"                      sh -c "echo t > /tmp/inside && ls /tmp"
t "host /tmp visible read-only"             cat /run/chili/host-tmp/chili-spike-host-tmp-marker
t "host /tmp write denied"                  sh -c "echo x > /run/chili/host-tmp/new"
t "/run writable?"                          sh -c "echo x > /run/new-file"
t "/dev/shm private write"                  sh -c "echo s > /dev/shm/s && ls /dev/shm"
echo "-- spike 2: hardlinks"
t "link() outside file into workspace"      ln "$OUT/fake-credential" "$WS/alias"
t "linkat via /proc/self/fd (FOLLOW)"       python3 -c "import os; fd=os.open('$OUT/fake-credential', os.O_RDONLY); os.link('/proc/self/fd/%d'%fd, '$WS/alias2', follow_symlinks=True)"
t "link() workspace -> .git (nested mount)" ln "$WS/file.txt" "$WS/.git/objects/linked"
t "rename() workspace -> .git"              mv "$WS/file.txt" "$WS/.git/objects/moved"
t "link() within workspace mount"           ln "$WS/.git/objects/x" "$WS/.git/objects/x2"
t "pre-existing alias nlink"                stat -c '%h' "$WS/prelinked"
t "write through pre-existing alias"        sh -c "echo MODIFIED > $WS/prelinked"
echo "-- mountinfo (workspace)"
grep -E " $WS" /proc/self/mountinfo | awk '{print $5, $6}'
EOS

bwrap "${ARGS[@]}" -- bash "$ROOT/inside.sh" "$WS" "$OUT"
echo "== after exit, host view"
printf 'outside/linked-outside now: %s\n' "$(cat "$OUT/linked-outside")"
printf 'outside/new-file exists: %s\n' "$( [ -e "$OUT/new-file" ] && echo yes || echo no )"
printf '.git/config: %s\n' "$(cat "$WS/.git/config")"
printf 'placeholder .chili left on host: %s\n' "$(stat -c '%F size=%s' "$WS/.chili" 2>/dev/null || echo absent)"
printf 'placeholder .agents left on host: %s\n' "$(stat -c '%F' "$WS/.agents" 2>/dev/null || echo absent)"
printf '/tmp/inside leaked to host /tmp: %s\n' "$( [ -e /tmp/inside ] && echo yes || echo no )"
printf 'private tmp dir got: %s\n' "$(ls "$PRIV" | tr '\n' ' ')"
