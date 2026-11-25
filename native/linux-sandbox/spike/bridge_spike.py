#!/usr/bin/env python3
"""Spike 3: loopback port bridging into a bwrap network namespace.

outer:  bridge_spike.py outer --connect P[,P2] --listen L -- <bwrap ...> -- python3 bridge_spike.py inner -- <cmd...>
inner:  runs inside the netns before the command. For every connect grant it binds
        127.0.0.1:P and [::1]:P, hands the *listening* sockets to the outer
        supervisor over fd 3 (SCM_RIGHTS) and closes its copies. It then forks the
        command and stays as an undumpable socket factory: for reverse ingress the
        outer asks for a fresh AF_INET socket created inside the netns, and
        connects it itself to the sandboxed server.
"""
import ctypes
import os
import socket
import sys
import threading

PR_SET_DUMPABLE = 4


def splice(a: socket.socket, b: socket.socket) -> None:
    def pump(src, dst):
        try:
            while True:
                data = src.recv(65536)
                if not data:
                    break
                dst.sendall(data)
        except OSError:
            pass
        finally:
            try:
                dst.shutdown(socket.SHUT_WR)
            except OSError:
                pass

    t = threading.Thread(target=pump, args=(b, a), daemon=True)
    t.start()
    pump(a, b)
    t.join(2)
    a.close()
    b.close()


def inner(cmd):
    ctl = socket.socket(fileno=3)
    ports = [int(p) for p in os.environ.get("SPIKE_CONNECT", "").split(",") if p]
    for port in ports:
        for family, addr in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
            s = socket.socket(family, socket.SOCK_STREAM)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind((addr, port))
            s.listen(128)
            socket.send_fds(ctl, [f"C{family}:{port}".encode()], [s.fileno()])
            s.close()
    ctl.sendall(b"R")
    pid = os.fork()
    if pid == 0:
        ctl.close()
        os.execvp(cmd[0], cmd)
    ctypes.CDLL(None).prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)
    ctl.settimeout(0.2)
    while True:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            os._exit(os.waitstatus_to_exitcode(status) & 0xFF)
        try:
            req = ctl.recv(1)
        except socket.timeout:
            continue
        if not req:
            continue
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        socket.send_fds(ctl, [b"S"], [s.fileno()])
        s.close()


def outer(connect_ports, listen_ports, argv):
    host_ctl, sandbox_ctl = socket.socketpair()
    pid = os.fork()
    if pid == 0:
        host_ctl.close()
        os.dup2(sandbox_ctl.fileno(), 3)
        os.environ["SPIKE_CONNECT"] = ",".join(map(str, connect_ports))
        os.execvp(argv[0], argv)
    sandbox_ctl.close()
    listeners = []
    while True:
        msg, fds, _flags, _addr = socket.recv_fds(host_ctl, 64, 1)
        if msg == b"R" or not msg:
            break
        family, port = msg[1:].decode().split(":")
        listeners.append((int(family), int(port), socket.socket(fileno=fds[0])))
    print(f"[outer] received {len(listeners)} netns listeners", file=sys.stderr)

    def serve_connect(family, port, listener):
        while True:
            try:
                client, _ = listener.accept()
            except OSError:
                return
            upstream_addr = ("127.0.0.1", port) if family == socket.AF_INET else ("::1", port)
            try:
                upstream = socket.create_connection(upstream_addr, timeout=2)
            except OSError as e:
                print(f"[outer] upstream {upstream_addr} failed: {e}", file=sys.stderr)
                client.close()
                continue
            threading.Thread(target=splice, args=(client, upstream), daemon=True).start()

    for family, port, listener in listeners:
        threading.Thread(target=serve_connect, args=(family, port, listener), daemon=True).start()

    factory_lock = threading.Lock()

    def netns_socket():
        with factory_lock:
            host_ctl.sendall(b"S")
            _msg, fds, _f, _a = socket.recv_fds(host_ctl, 8, 1)
            return socket.socket(fileno=fds[0])

    def serve_listen(port):
        ingress = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        ingress.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        ingress.bind(("127.0.0.1", port))
        ingress.listen(64)
        while True:
            host_client, _ = ingress.accept()
            inside = netns_socket()
            try:
                inside.connect(("127.0.0.1", port))  # routed in the sandbox netns
            except OSError as e:
                print(f"[outer] reverse connect failed: {e}", file=sys.stderr)
                host_client.close()
                inside.close()
                continue
            threading.Thread(target=splice, args=(host_client, inside), daemon=True).start()

    for port in listen_ports:
        threading.Thread(target=serve_listen, args=(port,), daemon=True).start()

    _, status = os.waitpid(pid, 0)
    sys.exit(os.waitstatus_to_exitcode(status) & 0xFF)


def main():
    args = sys.argv[1:]
    if args[0] == "inner":
        inner(args[args.index("--") + 1:])
    connect_ports, listen_ports = [], []
    i = 1
    while args[i] != "--":
        if args[i] == "--connect":
            connect_ports = [int(p) for p in args[i + 1].split(",") if p]
        elif args[i] == "--listen":
            listen_ports = [int(p) for p in args[i + 1].split(",") if p]
        i += 2
    outer(connect_ports, listen_ports, args[i + 1:])


if __name__ == "__main__":
    main()
