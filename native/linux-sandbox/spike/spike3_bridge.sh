#!/usr/bin/env bash
# Spike 3: loopback connect bridge + reverse ingress for a listen grant.
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="${SPIKE_ROOT:-$(mktemp -d /var/tmp/chili-spike-bridge.XXXXXX)}"; rm -rf "$ROOT"; mkdir -p "$ROOT/ws"
P=${P:-43100}; L=${L:-43200}
# Host services: P on v4+v6, P+1 on v4 (must stay unreachable from the sandbox).
python3 - "$P" <<'PY' &
import socket, sys, threading
P = int(sys.argv[1])
def serve(fam, addr, port, tag):
    s = socket.socket(fam); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind((addr, port)); s.listen(16)
    while True:
        c, _ = s.accept(); c.sendall(f"{tag}\n".encode()); c.close()
for args in ((socket.AF_INET, "127.0.0.1", P, f"host-v4-{P}"), (socket.AF_INET6, "::1", P, f"host-v6-{P}"), (socket.AF_INET, "127.0.0.1", P + 1, f"host-v4-{P+1}")):
    threading.Thread(target=serve, args=args, daemon=True).start()
threading.Event().wait()
PY
HOSTSRV=$!
sleep 0.5
cat > "$ROOT/ws/client.py" <<'PY'
import os, socket, sys, time
P, L, WS = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
def get(fam, addr, port):
    try:
        s = socket.create_connection((addr, port), timeout=2); data = s.recv(64).decode().strip(); s.close(); return f"ok {data}"
    except OSError as e:
        return f"fail {e.__class__.__name__}: {e.strerror or e}"
for i in range(3):
    print(f"connect 127.0.0.1:{P} #{i}:", get(socket.AF_INET, "127.0.0.1", P))
print(f"connect [::1]:{P}:", get(socket.AF_INET6, "::1", P))
pid = os.fork()
if pid == 0:
    print(f"child connect 127.0.0.1:{P}:", get(socket.AF_INET, "127.0.0.1", P)); sys.stdout.flush(); os._exit(0)
os.waitpid(pid, 0)
print(f"connect 127.0.0.1:{P+1}:", get(socket.AF_INET, "127.0.0.1", P + 1))
print("connect 10.0.0.1:80 (lan/public):", get(socket.AF_INET, "10.0.0.1", 80))
srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); srv.bind(("127.0.0.1", L)); srv.listen(4)
open(f"{WS}/listening", "w").close()
srv.settimeout(10)
for _ in range(2):
    c, _ = srv.accept(); c.sendall(b"hello-from-sandbox\n"); c.close()
print("sandbox server served 2 reverse connections")
PY
python3 "$DIR/bridge_spike.py" outer --connect "$P" --listen "$L" -- \
  bwrap --ro-bind / / --dev /dev --proc /proc --unshare-user --unshare-pid --unshare-net --die-with-parent --new-session --cap-drop ALL \
    --bind "$ROOT/ws" "$ROOT/ws" -- python3 "$DIR/bridge_spike.py" inner -- python3 "$ROOT/ws/client.py" "$P" "$L" "$ROOT/ws" &
OUTER=$!
for _ in $(seq 100); do [ -e "$ROOT/ws/listening" ] && break; sleep 0.05; done
for i in 1 2; do echo "host -> 127.0.0.1:$L #$i: $(python3 -c "import socket;s=socket.create_connection(('127.0.0.1',$L),timeout=3);print(s.recv(64).decode().strip())" 2>&1)"; done
wait $OUTER; echo "outer exit=$?"
echo "host -> 127.0.0.1:$L after sandbox exit: $(python3 -c "import socket;socket.create_connection(('127.0.0.1',$L),timeout=1)" 2>&1 | tail -1)"
kill $HOSTSRV
