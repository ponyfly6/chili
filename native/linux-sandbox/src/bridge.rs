//! Loopback bridges between the sandbox network namespace and the host.
//!
//! Connect grants: the inner stage binds `127.0.0.1:P` / `[::1]:P` inside the
//! namespace and hands the listening sockets to this supervisor (SCM_RIGHTS).
//! The supervisor accepts on them and dials the host's loopback port. Same
//! technique as Codex `linux-sandbox/src/proxy_routing.rs` (Apache-2.0).
//!
//! Listen grants (reverse ingress): the supervisor listens on the host's
//! loopback port. For every host connection it asks the inner stage for a
//! fresh TCP socket created inside the namespace and connects that socket to
//! the sandboxed server (the socket keeps routing in its own namespace).

use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::os::fd::{AsRawFd, OwnedFd};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::sys;

const MAX_CONNECTIONS: usize = 256;

pub struct Limits {
    active: AtomicUsize,
}

impl Limits {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { active: AtomicUsize::new(0) })
    }

    fn try_acquire(self: &Arc<Self>) -> Option<Permit> {
        if self.active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
            self.active.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some(Permit(Arc::clone(self)))
    }
}

struct Permit(Arc<Limits>);
impl Drop for Permit {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Accept on a listener that lives in the sandbox namespace, dial the host.
pub fn spawn_connect_bridge(listener: OwnedFd, family_v6: bool, port: u16, limits: Arc<Limits>, stopping: Arc<AtomicBool>) -> io::Result<()> {
    let listener = TcpListener::from(listener);
    std::thread::Builder::new().name(format!("chili-bridge-{port}")).spawn(move || {
        for client in listener.incoming() {
            if stopping.load(Ordering::SeqCst) {
                return;
            }
            let client = match client {
                Ok(client) => client,
                Err(err) if matches!(err.raw_os_error(), Some(libc::EMFILE | libc::ENFILE | libc::ENOBUFS)) => {
                    std::thread::sleep(Duration::from_millis(50));
                    continue;
                }
                Err(_) => return,
            };
            let Some(permit) = limits.try_acquire() else { continue };
            let _ = std::thread::Builder::new().spawn(move || {
                let _permit = permit;
                let primary: SocketAddr = if family_v6 { (Ipv6Addr::LOCALHOST, port).into() } else { (Ipv4Addr::LOCALHOST, port).into() };
                let fallback: SocketAddr = if family_v6 { (Ipv4Addr::LOCALHOST, port).into() } else { (Ipv6Addr::LOCALHOST, port).into() };
                let upstream = TcpStream::connect_timeout(&primary, Duration::from_secs(10))
                    .or_else(|_| TcpStream::connect_timeout(&fallback, Duration::from_secs(10)));
                if let Ok(upstream) = upstream {
                    pump(client, upstream);
                }
            });
        }
    })?;
    Ok(())
}

/// Serializes socket-factory requests to the inner stage.
pub struct Factory {
    channel: Mutex<OwnedFd>,
}

impl Factory {
    pub fn new(channel: OwnedFd) -> Arc<Self> {
        Arc::new(Self { channel: Mutex::new(channel) })
    }

    /// A loopback listener on `port` inside the sandbox namespace, or the bind errno.
    fn namespace_listener(&self, v6: bool, port: u16) -> Result<OwnedFd, i32> {
        let channel = self.channel.lock().map_err(|_| libc::EIO)?;
        let tag = format!("{}:{port}", if v6 { "L6" } else { "L4" });
        sys::send_tagged(channel.as_raw_fd(), tag.as_bytes(), None).map_err(|err| sys::errno_of(&err))?;
        match sys::recv_tagged(channel.as_raw_fd()) {
            Ok(Some((tag, Some(fd)))) if tag == b"OK" => Ok(fd),
            Ok(Some((tag, _))) => Err(std::str::from_utf8(&tag).ok().and_then(|t| t.strip_prefix("E:")).and_then(|e| e.parse().ok()).unwrap_or(libc::EIO)),
            _ => Err(libc::EIO),
        }
    }

    /// A new, unconnected TCP socket created inside the sandbox namespace.
    fn namespace_socket(&self, v6: bool) -> io::Result<OwnedFd> {
        let channel = self.channel.lock().map_err(|_| io::Error::other("factory poisoned"))?;
        sys::send_tagged(channel.as_raw_fd(), if v6 { b"S6" } else { b"S4" }, None)?;
        match sys::recv_tagged(channel.as_raw_fd())? {
            Some((tag, Some(fd))) if tag == b"OK" => Ok(fd),
            Some((tag, _)) => Err(io::Error::other(format!("factory refused: {}", String::from_utf8_lossy(&tag)))),
            None => Err(io::Error::other("factory closed")),
        }
    }
}

/// Bind the host side of a listen grant early, so a busy port fails the launch.
pub fn bind_host_ingress(port: u16) -> io::Result<Vec<(TcpListener, bool)>> {
    let mut listeners = vec![(TcpListener::bind((Ipv4Addr::LOCALHOST, port))?, false)];
    if let Ok(v6) = TcpListener::bind((Ipv6Addr::LOCALHOST, port)) {
        listeners.push((v6, true));
    }
    Ok(listeners)
}

pub fn spawn_ingress(listener: TcpListener, v6: bool, port: u16, factory: Arc<Factory>, limits: Arc<Limits>, stopping: Arc<AtomicBool>) -> io::Result<()> {
    std::thread::Builder::new().name(format!("chili-ingress-{port}")).spawn(move || {
        for host_client in listener.incoming() {
            if stopping.load(Ordering::SeqCst) {
                return;
            }
            let Ok(host_client) = host_client else {
                std::thread::sleep(Duration::from_millis(50));
                continue;
            };
            let Some(permit) = limits.try_acquire() else { continue };
            let factory = Arc::clone(&factory);
            let _ = std::thread::Builder::new().spawn(move || {
                let _permit = permit;
                let Ok(socket) = factory.namespace_socket(v6) else { return };
                let inside = TcpStream::from(socket);
                let target: SocketAddr = if v6 { (Ipv6Addr::LOCALHOST, port).into() } else { (Ipv4Addr::LOCALHOST, port).into() };
                if connect_stream(&inside, target).is_ok() {
                    pump(host_client, inside);
                }
            });
        }
    })?;
    Ok(())
}

fn connect_stream(stream: &TcpStream, target: SocketAddr) -> io::Result<()> {
    let (storage, len) = match target {
        SocketAddr::V4(v4) => {
            let addr = libc::sockaddr_in {
                sin_family: libc::AF_INET as libc::sa_family_t,
                sin_port: v4.port().to_be(),
                sin_addr: libc::in_addr { s_addr: u32::from_ne_bytes(v4.ip().octets()) },
                sin_zero: [0; 8],
            };
            let mut storage: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
            unsafe { std::ptr::write(&mut storage as *mut _ as *mut libc::sockaddr_in, addr) };
            (storage, std::mem::size_of::<libc::sockaddr_in>())
        }
        SocketAddr::V6(v6) => {
            let mut addr: libc::sockaddr_in6 = unsafe { std::mem::zeroed() };
            addr.sin6_family = libc::AF_INET6 as libc::sa_family_t;
            addr.sin6_port = v6.port().to_be();
            addr.sin6_addr = libc::in6_addr { s6_addr: v6.ip().octets() };
            let mut storage: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
            unsafe { std::ptr::write(&mut storage as *mut _ as *mut libc::sockaddr_in6, addr) };
            (storage, std::mem::size_of::<libc::sockaddr_in6>())
        }
    };
    loop {
        if unsafe { libc::connect(stream.as_raw_fd(), &storage as *const _ as *const libc::sockaddr, len as libc::socklen_t) } == 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::EINTR) {
            return Err(err);
        }
    }
}

/// Copy both directions until each side closes; half-close is propagated.
fn pump(a: TcpStream, b: TcpStream) {
    let (Ok(a2), Ok(b2)) = (a.try_clone(), b.try_clone()) else { return };
    let upload = std::thread::Builder::new().spawn(move || copy_half(a2, b2));
    copy_half(b, a);
    if let Ok(handle) = upload {
        let _ = handle.join();
    }
}

fn copy_half(mut from: TcpStream, mut to: TcpStream) {
    let mut buf = [0u8; 32 * 1024];
    loop {
        match from.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if to.write_all(&buf[..n]).is_err() {
                    let _ = from.shutdown(Shutdown::Read);
                    break;
                }
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    let _ = to.shutdown(Shutdown::Write);
}

/// Session loopback (design §5 N4): any loopback TCP port outside the
/// excluded set, opened per connection instead of per grant.
///
/// connect: the broker first dials the host port itself. Only if that works
/// does the namespace get a listener on the same port (created on demand by
/// the inner stage, then reused), so a closed host port still looks closed
/// (`ECONNREFUSED`) to the caller. The caller's own socket is then connected
/// in place to that listener, and the accepted connection is paired with the
/// upstream socket dialled for it.
///
/// listen: after the broker binds the caller's socket, the host gets a
/// loopback-only reverse ingress on the same port.
///
/// Everything lives in the supervisor and closes with it when the process tree ends.
pub struct SessionPorts {
    factory: Arc<Factory>,
    limits: Arc<Limits>,
    stopping: Arc<AtomicBool>,
    pub excluded: std::collections::BTreeSet<u16>,
    pub connect: bool,
    pub listen: bool,
    bridges: Mutex<std::collections::HashMap<(bool, u16), DynamicBridge>>,
    ingress: Mutex<std::collections::HashSet<u16>>,
    /// Ports the sandbox itself listens on: connecting there stays inside the namespace.
    sandbox_bound: Mutex<std::collections::HashSet<(bool, u16)>>,
}

struct DynamicBridge {
    /// A handle on the listener, to shut it down when the sandbox wants the port itself.
    listener: TcpListener,
    pending: Arc<Mutex<std::collections::VecDeque<TcpStream>>>,
}

fn upstream(v6: bool, port: u16) -> io::Result<TcpStream> {
    let primary: SocketAddr = if v6 { (Ipv6Addr::LOCALHOST, port).into() } else { (Ipv4Addr::LOCALHOST, port).into() };
    let fallback: SocketAddr = if v6 { (Ipv4Addr::LOCALHOST, port).into() } else { (Ipv6Addr::LOCALHOST, port).into() };
    TcpStream::connect_timeout(&primary, Duration::from_secs(5)).or_else(|first| TcpStream::connect_timeout(&fallback, Duration::from_secs(5)).map_err(|_| first))
}

impl SessionPorts {
    pub fn new(factory: Arc<Factory>, limits: Arc<Limits>, stopping: Arc<AtomicBool>, connect: bool, listen: bool, excluded: std::collections::BTreeSet<u16>) -> Arc<Self> {
        Arc::new(Self {
            factory,
            limits,
            stopping,
            excluded,
            connect,
            listen,
            bridges: Mutex::new(Default::default()),
            ingress: Mutex::new(Default::default()),
            sandbox_bound: Mutex::new(Default::default()),
        })
    }

    pub fn allows(&self, port: u16) -> bool {
        port != 0 && !self.excluded.contains(&port)
    }

    /// Make `127.0.0.1:port` (or `[::1]:port`) inside the namespace lead to the
    /// host port. Returns the host's errno when the host port cannot be reached.
    pub fn prepare_connect(&self, v6: bool, port: u16) -> Result<(), i32> {
        if self.sandbox_bound.lock().map_err(|_| libc::EIO)?.contains(&(v6, port)) {
            return Ok(()); // the sandbox's own listener
        }
        let stream = upstream(v6, port).map_err(|err| sys::errno_of(&err))?;
        let mut bridges = self.bridges.lock().map_err(|_| libc::EIO)?;
        if !bridges.contains_key(&(v6, port)) {
            match self.factory.namespace_listener(v6, port) {
                Ok(fd) => {
                    let listener = TcpListener::from(fd);
                    let handle = listener.try_clone().map_err(|err| sys::errno_of(&err))?;
                    let pending: Arc<Mutex<std::collections::VecDeque<TcpStream>>> = Arc::new(Mutex::new(Default::default()));
                    self.spawn_dynamic_bridge(listener, v6, port, Arc::clone(&pending)).map_err(|err| sys::errno_of(&err))?;
                    bridges.insert((v6, port), DynamicBridge { listener: handle, pending });
                }
                // Someone in the namespace already listens there: connect to it directly.
                Err(libc::EADDRINUSE) => return Ok(()),
                Err(errno) => return Err(errno),
            }
        }
        if let Some(bridge) = bridges.get(&(v6, port)) {
            bridge.pending.lock().map_err(|_| libc::EIO)?.push_back(stream);
        }
        Ok(())
    }

    /// The in-place connect after `prepare_connect` failed: drop its upstream socket.
    pub fn abandon_connect(&self, v6: bool, port: u16) {
        if let Ok(bridges) = self.bridges.lock() {
            if let Some(bridge) = bridges.get(&(v6, port)) {
                if let Ok(mut pending) = bridge.pending.lock() {
                    pending.pop_back();
                }
            }
        }
    }

    /// Before the sandbox binds `port` itself: a connect bridge holding it gives way.
    pub fn release_for_bind(&self, port: u16) {
        if let Ok(mut bridges) = self.bridges.lock() {
            for v6 in [false, true] {
                if let Some(bridge) = bridges.remove(&(v6, port)) {
                    unsafe { libc::shutdown(bridge.listener.as_raw_fd(), libc::SHUT_RDWR) };
                }
            }
        }
    }

    /// After the sandbox bound `port`: remember it, and open the host's way in.
    pub fn after_bind(&self, v6: bool, port: u16) {
        if let Ok(mut bound) = self.sandbox_bound.lock() {
            bound.insert((v6, port));
        }
        if !self.listen {
            return;
        }
        let Ok(mut ingress) = self.ingress.lock() else { return };
        if !ingress.insert(port) {
            return;
        }
        // Loopback only. A host port already in use stays the host's; the sandbox server is then reachable from inside only.
        if let Ok(listeners) = bind_host_ingress(port) {
            for (listener, family_v6) in listeners {
                let _ = spawn_ingress(listener, family_v6, port, Arc::clone(&self.factory), Arc::clone(&self.limits), Arc::clone(&self.stopping));
            }
        }
    }

    fn spawn_dynamic_bridge(&self, listener: TcpListener, v6: bool, port: u16, pending: Arc<Mutex<std::collections::VecDeque<TcpStream>>>) -> io::Result<()> {
        let limits = Arc::clone(&self.limits);
        let stopping = Arc::clone(&self.stopping);
        std::thread::Builder::new().name(format!("chili-session-{port}")).spawn(move || {
            for client in listener.incoming() {
                if stopping.load(Ordering::SeqCst) {
                    return;
                }
                let Ok(client) = client else { return }; // shut down: the sandbox took the port
                let Some(permit) = limits.try_acquire() else { continue };
                let dialled = pending.lock().ok().and_then(|mut queue| queue.pop_front());
                let _ = std::thread::Builder::new().spawn(move || {
                    let _permit = permit;
                    if let Some(remote) = dialled.map(Ok).unwrap_or_else(|| upstream(v6, port)).ok() {
                        pump(client, remote);
                    }
                });
            }
        })?;
        Ok(())
    }
}
