#!/usr/bin/env bash
# Spike 1b: what happens to a running sandbox's placeholder mount when the
# host (e.g. another helper's cleanup) unlinks the placeholder file?
set -u
ROOT="${SPIKE_ROOT:-$(mktemp -d /var/tmp/chili-spike-race.XXXXXX)}"; rm -rf "$ROOT"; mkdir -p "$ROOT/ws"
WS="$ROOT/ws"
bwrap --ro-bind / / --dev /dev --unshare-user --unshare-net --die-with-parent --cap-drop ALL \
  --bind "$WS" "$WS" --ro-bind /dev/null "$WS/.chili" \
  --perms 555 --tmpfs "$WS/.agents" --remount-ro "$WS/.agents" \
  -- bash -c "
    mkdir $WS/.chili 2>&1 | sed 's/^/before host unlink: /'
    touch $WS/ready; while [ ! -e $WS/unlinked ]; do sleep 0.05; done
    mkdir $WS/.chili && echo 'after host unlink: mkdir .chili SUCCEEDED (protection lost)' || echo 'after host unlink: mkdir .chili still blocked'
    mkdir $WS/.agents/x 2>/dev/null && echo 'after host rmdir: .agents writable (protection lost)' || echo 'after host rmdir: .agents still blocked'
    grep -c \"$WS/.chili\" /proc/self/mountinfo | sed 's/^/placeholder mounts left in sandbox: /'
  " &
while [ ! -e "$WS/ready" ]; do sleep 0.05; done
rm -f "$WS/.chili"; rmdir "$WS/.agents"; echo "host: unlink .chili rc=$? (rmdir .agents)"; touch "$WS/unlinked"
wait
