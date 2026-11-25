#!/usr/bin/env bash
# Spike 4: seccomp user-notify proxy for one approved AF_UNIX path.
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="${SPIKE_ROOT:-$(mktemp -d /var/tmp/chili-spike-notify.XXXXXX)}"; rm -rf "$ROOT"; mkdir -p "$ROOT/bin" "$ROOT/socks"
gcc -O1 -Wall -o "$ROOT/bin/notify_spike" "$DIR/notify_spike.c" || exit 1
BIN="$ROOT/bin/notify_spike"
ALLOWED="$ROOT/socks/allowed.sock"; DENIED="$ROOT/socks/denied.sock"; DGRAM="$ROOT/socks/dgram.sock"
python3 - "$ALLOWED" "$DENIED" "$DGRAM" <<'PY' &
import os, socket, sys, threading
def serve(path, tag):
    s = socket.socket(socket.AF_UNIX); s.bind(path); s.listen(16)
    while True:
        c, _ = s.accept(); c.sendall(f"{tag}\n".encode()); c.close()
threading.Thread(target=serve, args=(sys.argv[1], "allowed-server"), daemon=True).start()
threading.Thread(target=serve, args=(sys.argv[2], "denied-server"), daemon=True).start()
d = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM); d.bind(sys.argv[3])
def dgram():
    while True:
        data = d.recv(256); print(f"[host dgram server] RECEIVED {data!r}", flush=True)
threading.Thread(target=dgram, daemon=True).start()
threading.Event().wait()
PY
SRV=$!
sleep 0.5
cat > "$ROOT/client.py" <<'PY'
import os, socket, sys
allowed, denied = sys.argv[1], sys.argv[2]
def get(path):
    s = socket.socket(socket.AF_UNIX)
    try:
        s.connect(path); return "ok " + s.recv(64).decode().strip()
    except OSError as e:
        return f"fail errno={e.errno} {e.strerror}"
    finally:
        s.close()
for i in range(2):
    print(f"connect allowed #{i}:", get(allowed))
print("connect denied :", get(denied))
print("connect allowed via ../ alias:", get(os.path.dirname(allowed) + "/../socks/" + os.path.basename(allowed)))
s = socket.socket(socket.AF_UNIX)
try:
    s.connect("\0abstract-name"); print("abstract: ok")
except OSError as e:
    print(f"abstract: fail errno={e.errno} {e.strerror}")
pid = os.fork()
if pid == 0:
    print("child connect allowed:", get(allowed), flush=True); os._exit(0)
os.waitpid(pid, 0)
for fam, name in ((socket.AF_INET, "AF_INET"), (socket.AF_INET6, "AF_INET6"), (40, "AF_VSOCK")):
    try:
        socket.socket(fam, socket.SOCK_STREAM); print(f"socket({name}): created")
    except OSError as e:
        print(f"socket({name}): fail errno={e.errno} {e.strerror}")
PY
BW=(bwrap --ro-bind / / --dev /dev --proc /proc --unshare-user --unshare-pid --unshare-net --die-with-parent --new-session --cap-drop ALL)
for MODE in inplace addfd; do
  echo "== mode=$MODE"
  "$BIN" outer "$MODE" "$ALLOWED" -- "${BW[@]}" -- "$BIN" inner "$MODE" -- bash -c "
    python3 $ROOT/client.py $ALLOWED $DENIED
    $BIN epoll-client $ALLOWED
    $BIN dgram-send $DGRAM
    grep -E 'Seccomp|NoNewPrivs' /proc/self/status | tr -s '\t' ' ' | tr '\n' ' '; echo"
done
echo "== mode=restricted (Codex-style: connect EPERM, sendmsg allowed)"
"$BIN" outer restricted "$ALLOWED" -- "${BW[@]}" -- "$BIN" inner restricted -- bash -c "
  python3 $ROOT/client.py $ALLOWED $DENIED 2>&1 | head -3
  $BIN dgram-send $DGRAM"
sleep 0.3
kill $SRV
