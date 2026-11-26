//! Seccomp user-notification broker (runs in the outer supervisor).
//!
//! The sandboxed command's `connect()` (and `bind()` when listening is granted)
//! is delivered here. The broker never answers with
//! `SECCOMP_USER_NOTIF_FLAG_CONTINUE`: the kernel would re-read the
//! caller-controlled sockaddr, so a second thread could swap an approved
//! address for any path socket after the check. Instead the broker
//!
//! 1. reads the sockaddr from `/proc/<pid>/mem` and confirms with
//!    `SECCOMP_IOCTL_NOTIF_ID_VALID` that the pid was not recycled meanwhile,
//! 2. takes a duplicate of the caller's socket with `pidfd_getfd(2)`,
//! 3. performs `connect()`/`bind()` itself on that same open file description,
//!    using an address the broker constructed from the approved policy,
//! 4. returns the result (0, `EINPROGRESS`, `ECONNREFUSED`, ...) to the caller.
//!
//! Because the caller's own socket is connected in place, non-blocking clients,
//! socket options and existing epoll registrations keep working (the spike
//! showed that replacing the descriptor with `SECCOMP_IOCTL_NOTIF_ADDFD`
//! silently breaks clients that register with epoll before connecting).
//!
//! Requires Linux >= 5.6 (pidfd_getfd, openat2); Ubuntu 24.04 ships 6.8.

use std::collections::BTreeSet;
use std::ffi::CString;
use std::fs::File;
use std::io;
use std::mem;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use crate::sys;

#[repr(C)]
#[derive(Clone, Copy)]
struct SeccompData {
    nr: libc::c_int,
    arch: u32,
    instruction_pointer: u64,
    args: [u64; 6],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct SeccompNotif {
    id: u64,
    pid: u32,
    flags: u32,
    data: SeccompData,
}

#[repr(C)]
struct SeccompNotifResp {
    id: u64,
    val: i64,
    error: i32,
    flags: u32,
}

const fn ioc(dir: u64, nr: u64, size: usize) -> u64 {
    (dir << 30) | ((size as u64) << 16) | ((b'!' as u64) << 8) | nr
}
const IOC_WRITE: u64 = 1;
const IOC_READ: u64 = 2;
const NOTIF_RECV: u64 = ioc(IOC_READ | IOC_WRITE, 0, mem::size_of::<SeccompNotif>());
const NOTIF_SEND: u64 = ioc(IOC_READ | IOC_WRITE, 1, mem::size_of::<SeccompNotifResp>());
const NOTIF_ID_VALID: u64 = ioc(IOC_WRITE, 2, mem::size_of::<u64>());

const MAX_IN_FLIGHT: usize = 64;

#[derive(Default)]
pub struct BrokerPolicy {
    /// Approved socket paths in the host view.
    pub unix_sockets: Vec<PathBuf>,
    /// Loopback ports whose in-namespace bridge listeners may be connected.
    pub connect_ports: BTreeSet<u16>,
    /// Ports the command may bind (and therefore connect to from inside).
    pub listen_ports: BTreeSet<u16>,
    /// Session loopback: any loopback TCP port outside the excluded set.
    pub session: Option<Arc<crate::bridge::SessionPorts>>,
}

pub fn spawn(listener: OwnedFd, policy: Arc<BrokerPolicy>) -> io::Result<std::thread::JoinHandle<()>> {
    std::thread::Builder::new().name("chili-notify".into()).spawn(move || serve(listener, policy))
}

fn serve(listener: OwnedFd, policy: Arc<BrokerPolicy>) {
    let listener = Arc::new(listener);
    let in_flight = Arc::new(AtomicUsize::new(0));
    loop {
        let mut pfd = libc::pollfd { fd: listener.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        let ready = unsafe { libc::poll(&mut pfd, 1, -1) };
        if ready < 0 {
            if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return;
        }
        if pfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 && pfd.revents & libc::POLLIN == 0 {
            return; // every filtered task has exited
        }
        let mut req: SeccompNotif = unsafe { mem::zeroed() };
        if unsafe { libc::ioctl(listener.as_raw_fd(), NOTIF_RECV as _, &mut req) } != 0 {
            match io::Error::last_os_error().raw_os_error() {
                Some(libc::EINTR) | Some(libc::ENOENT) => continue,
                _ => return,
            }
        }
        // A blocking connect to a full Unix backlog must not stall every other
        // request, so each notification gets its own short-lived thread.
        if in_flight.fetch_add(1, Ordering::SeqCst) < MAX_IN_FLIGHT {
            let worker_listener = Arc::clone(&listener);
            let worker_policy = Arc::clone(&policy);
            let counter = Arc::clone(&in_flight);
            let spawned = std::thread::Builder::new().name("chili-notify-req".into()).spawn(move || {
                handle(worker_listener.as_raw_fd(), &req, &worker_policy);
                counter.fetch_sub(1, Ordering::SeqCst);
            });
            if spawned.is_err() {
                in_flight.fetch_sub(1, Ordering::SeqCst);
                respond(listener.as_raw_fd(), req.id, Err(libc::EAGAIN));
            }
        } else {
            in_flight.fetch_sub(1, Ordering::SeqCst);
            handle(listener.as_raw_fd(), &req, &policy);
        }
    }
}

fn id_valid(listener: RawFd, id: u64) -> bool {
    unsafe { libc::ioctl(listener, NOTIF_ID_VALID as _, &id) == 0 }
}

fn respond(listener: RawFd, id: u64, result: Result<(), i32>) {
    let resp = SeccompNotifResp {
        id,
        val: 0,
        error: match result {
            Ok(()) => 0,
            Err(errno) => -errno,
        },
        flags: 0,
    };
    // ENOENT: the caller was interrupted or killed; nothing to report.
    unsafe { libc::ioctl(listener, NOTIF_SEND as _, &resp) };
}

fn handle(listener: RawFd, req: &SeccompNotif, policy: &BrokerPolicy) {
    let result = decide(listener, req, policy);
    respond(listener, req.id, result);
}

enum Request {
    Unix(Vec<u8>),
    UnixAbstract,
    Inet4(Ipv4Addr, u16),
    Inet6(Ipv6Addr, u16),
    Unspec,
    Other(i32),
}

fn decide(listener: RawFd, req: &SeccompNotif, policy: &BrokerPolicy) -> Result<(), i32> {
    let nr = req.data.nr as libc::c_long;
    let is_connect = nr == libc::SYS_connect;
    let is_bind = nr == libc::SYS_bind;
    if !is_connect && !is_bind {
        return Err(libc::ENOSYS);
    }
    let pid = req.pid as libc::pid_t;
    let target_fd = req.data.args[0] as RawFd;
    let addr_ptr = req.data.args[1];
    let addr_len = (req.data.args[2] as usize).min(mem::size_of::<libc::sockaddr_storage>());
    let raw = read_tracee(pid, addr_ptr, addr_len);
    // Only trust bytes read from /proc/<pid>/mem if the notification is still
    // pending: otherwise the pid may already belong to a different process.
    if !id_valid(listener, req.id) {
        return Err(libc::EINTR);
    }
    let raw = raw.map_err(|_| libc::EFAULT)?;
    let request = parse_sockaddr(&raw)?;

    let pidfd = open_caller_pidfd(pid)?;
    if !id_valid(listener, req.id) {
        return Err(libc::EINTR);
    }

    if is_bind {
        let session_listen = policy.session.as_ref().filter(|session| session.listen);
        let allowed = |port: u16| bind_port_allowed(policy, port) || session_listen.is_some_and(|session| session.allows(port));
        let (v6, result, socket) = match request {
            Request::Inet4(ip, port) if (ip.is_loopback() || ip.is_unspecified()) && allowed(port) => {
                if let Some(session) = session_listen {
                    session.release_for_bind(port);
                }
                let socket = sys::pidfd_getfd(&pidfd, target_fd).map_err(|err| sys::errno_of(&err))?;
                (false, bind_inet4(&socket, ip, port), socket)
            }
            Request::Inet6(ip, port) if (ip.is_loopback() || ip.is_unspecified()) && allowed(port) => {
                if let Some(session) = session_listen {
                    session.release_for_bind(port);
                }
                let socket = sys::pidfd_getfd(&pidfd, target_fd).map_err(|err| sys::errno_of(&err))?;
                (true, bind_inet6(&socket, ip, port), socket)
            }
            Request::Other(errno) => return Err(errno),
            _ => return Err(libc::EACCES),
        };
        if result.is_ok() {
            if let (Some(session), Some(port)) = (policy.session.as_ref(), bound_port(&socket)) {
                // Ephemeral ports too: the host's way in follows the port actually bound.
                if session.allows(port) {
                    session.after_bind(v6, port);
                }
            }
        }
        return result;
    }

    match request {
        Request::Unix(path) => {
            let approved = match_unix_socket(pid, &path, policy).ok_or(libc::EACCES)?;
            let socket = sys::pidfd_getfd(&pidfd, target_fd).map_err(|err| sys::errno_of(&err))?;
            connect_unix(&socket, &approved)
        }
        Request::UnixAbstract => Err(libc::EACCES),
        Request::Inet4(ip, port) => {
            if !ip.is_loopback() {
                return Err(libc::ENETUNREACH);
            }
            if ip != Ipv4Addr::LOCALHOST {
                return Err(libc::ECONNREFUSED);
            }
            if connect_port_allowed(policy, port) {
                let socket = sys::pidfd_getfd(&pidfd, target_fd).map_err(|err| sys::errno_of(&err))?;
                return connect_inet4(&socket, ip, port);
            }
            session_connect(policy, &pidfd, target_fd, false, port, |socket| connect_inet4(socket, ip, port))
        }
        Request::Inet6(ip, port) => {
            let mapped = ip.to_ipv4_mapped();
            let loopback = ip.is_loopback() || mapped.is_some_and(|v4| v4.is_loopback());
            if !loopback {
                return Err(libc::ENETUNREACH);
            }
            let exact = ip == Ipv6Addr::LOCALHOST || mapped == Some(Ipv4Addr::LOCALHOST);
            if !exact {
                return Err(libc::ECONNREFUSED);
            }
            if connect_port_allowed(policy, port) {
                let socket = sys::pidfd_getfd(&pidfd, target_fd).map_err(|err| sys::errno_of(&err))?;
                return connect_inet6(&socket, ip, port);
            }
            // A v4-mapped destination reaches the IPv4 listener inside the namespace.
            session_connect(policy, &pidfd, target_fd, mapped.is_none(), port, |socket| connect_inet6(socket, ip, port))
        }
        Request::Unspec => {
            // connect(AF_UNSPEC) dissolves an association; harmless.
            let socket = sys::pidfd_getfd(&pidfd, target_fd).map_err(|err| sys::errno_of(&err))?;
            let addr = libc::sockaddr { sa_family: libc::AF_UNSPEC as libc::sa_family_t, sa_data: [0; 14] };
            raw_connect(&socket, &addr as *const _ as *const libc::sockaddr, mem::size_of::<libc::sockaddr>())
        }
        Request::Other(errno) => Err(errno),
    }
}

/// The notification names the calling *thread*. Without `PIDFD_THREAD`
/// (Linux 6.9+) `pidfd_open` only accepts a thread-group leader, so a connect
/// from any other thread (Bun's fetch, Go, multi-threaded runtimes) failed with
/// that error instead of reaching the granted port. Fall back to the group's
/// leader: threads share the descriptor table, and the caller re-checks that
/// the notification is still pending right after this.
fn open_caller_pidfd(tid: libc::pid_t) -> Result<std::os::fd::OwnedFd, i32> {
    match sys::pidfd_open(tid) {
        Ok(pidfd) => Ok(pidfd),
        Err(first) => {
            let leader = thread_group_leader(tid).ok_or_else(|| sys::errno_of(&first))?;
            if leader == tid {
                return Err(sys::errno_of(&first));
            }
            sys::pidfd_open(leader).map_err(|err| sys::errno_of(&err))
        }
    }
}

fn thread_group_leader(tid: libc::pid_t) -> Option<libc::pid_t> {
    let status = std::fs::read_to_string(format!("/proc/{tid}/status")).ok()?;
    parse_tgid(&status)
}

fn parse_tgid(status: &str) -> Option<libc::pid_t> {
    status.lines().find_map(|line| line.strip_prefix("Tgid:")).and_then(|value| value.trim().parse().ok())
}

/// Session loopback connect: only after the host port answered does the caller's socket get connected.
fn session_connect(
    policy: &BrokerPolicy,
    pidfd: &OwnedFd,
    target_fd: RawFd,
    v6: bool,
    port: u16,
    connect: impl FnOnce(&OwnedFd) -> Result<(), i32>,
) -> Result<(), i32> {
    let Some(session) = policy.session.as_ref().filter(|session| session.connect && session.allows(port)) else {
        return Err(libc::ECONNREFUSED);
    };
    session.prepare_connect(v6, port)?;
    let socket = sys::pidfd_getfd(pidfd, target_fd).map_err(|err| sys::errno_of(&err))?;
    let result = connect(&socket);
    if matches!(result, Err(errno) if errno != libc::EINPROGRESS) {
        session.abandon_connect(v6, port);
    }
    result
}

/// The local port a socket is bound to.
fn bound_port(socket: &OwnedFd) -> Option<u16> {
    let mut storage: libc::sockaddr_storage = unsafe { mem::zeroed() };
    let mut len = mem::size_of::<libc::sockaddr_storage>() as libc::socklen_t;
    if unsafe { libc::getsockname(socket.as_raw_fd(), &mut storage as *mut _ as *mut libc::sockaddr, &mut len) } != 0 {
        return None;
    }
    let raw = unsafe { std::slice::from_raw_parts(&storage as *const _ as *const u8, len as usize) };
    match parse_sockaddr(raw) {
        Ok(Request::Inet4(_, port)) | Ok(Request::Inet6(_, port)) => Some(port),
        _ => None,
    }
}

fn connect_port_allowed(policy: &BrokerPolicy, port: u16) -> bool {
    policy.connect_ports.contains(&port) || policy.listen_ports.contains(&port)
}

fn bind_port_allowed(policy: &BrokerPolicy, port: u16) -> bool {
    port == 0 || policy.listen_ports.contains(&port)
}

fn read_tracee(pid: libc::pid_t, addr: u64, len: usize) -> io::Result<Vec<u8>> {
    if len < mem::size_of::<libc::sa_family_t>() {
        return Err(io::Error::from_raw_os_error(libc::EINVAL));
    }
    let mem_file = File::open(format!("/proc/{pid}/mem"))?;
    let mut buf = vec![0u8; len];
    let n = mem_file.read_at(&mut buf, addr)?;
    buf.truncate(n);
    Ok(buf)
}

fn parse_sockaddr(raw: &[u8]) -> Result<Request, i32> {
    if raw.len() < 2 {
        return Err(libc::EINVAL);
    }
    let family = u16::from_ne_bytes([raw[0], raw[1]]) as i32;
    match family {
        libc::AF_UNIX => {
            let path = &raw[2..];
            if path.is_empty() {
                return Err(libc::EINVAL);
            }
            if path[0] == 0 {
                return Ok(Request::UnixAbstract);
            }
            let end = path.iter().position(|b| *b == 0).unwrap_or(path.len());
            Ok(Request::Unix(path[..end].to_vec()))
        }
        libc::AF_INET => {
            if raw.len() < mem::size_of::<libc::sockaddr_in>() {
                return Err(libc::EINVAL);
            }
            let port = u16::from_be_bytes([raw[2], raw[3]]);
            Ok(Request::Inet4(Ipv4Addr::new(raw[4], raw[5], raw[6], raw[7]), port))
        }
        libc::AF_INET6 => {
            if raw.len() < mem::size_of::<libc::sockaddr_in6>() {
                return Err(libc::EINVAL);
            }
            let port = u16::from_be_bytes([raw[2], raw[3]]);
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&raw[8..24]);
            Ok(Request::Inet6(Ipv6Addr::from(octets), port))
        }
        libc::AF_UNSPEC => Ok(Request::Unspec),
        _ => Ok(Request::Other(libc::EAFNOSUPPORT)),
    }
}

/// Resolve the caller's path inside the caller's own mount namespace and
/// compare the resulting inode with each approved socket. The broker then
/// connects to the *approved* host path, never to the caller's string.
fn match_unix_socket(pid: libc::pid_t, path: &[u8], policy: &BrokerPolicy) -> Option<PathBuf> {
    if policy.unix_sockets.is_empty() {
        return None;
    }
    // The approved host path itself, spelled exactly. Host `/tmp` is private
    // inside the sandbox, so `$SSH_AUTH_SOCK=/tmp/ssh-XXXX/agent.N` only
    // resolves on the host side; naming the approved path is the grant.
    if let Some(approved) = policy.unix_sockets.iter().find(|approved| approved.as_os_str().as_bytes() == path) {
        return Some(approved.clone());
    }
    let resolved = open_in_tracee_view(pid, path).ok()?;
    let mut st: libc::stat = unsafe { mem::zeroed() };
    if unsafe { libc::fstat(resolved.as_raw_fd(), &mut st) } != 0 || st.st_mode & libc::S_IFMT != libc::S_IFSOCK {
        return None;
    }
    policy.unix_sockets.iter().find_map(|approved| {
        let meta = std::fs::metadata(approved).ok()?;
        use std::os::unix::fs::MetadataExt;
        (meta.dev() == st.st_dev as u64 && meta.ino() == st.st_ino as u64).then(|| approved.clone())
    })
}

#[repr(C)]
struct OpenHow {
    flags: u64,
    mode: u64,
    resolve: u64,
}
const RESOLVE_NO_MAGICLINKS: u64 = 0x02;
const RESOLVE_IN_ROOT: u64 = 0x10;

fn openat2(dirfd: RawFd, path: &CString, resolve: u64) -> io::Result<OwnedFd> {
    let how = OpenHow { flags: (libc::O_PATH | libc::O_CLOEXEC) as u64, mode: 0, resolve };
    let fd = unsafe { libc::syscall(libc::SYS_openat2, dirfd, path.as_ptr(), &how as *const OpenHow, mem::size_of::<OpenHow>()) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd as RawFd) })
}

fn open_in_tracee_view(pid: libc::pid_t, path: &[u8]) -> io::Result<OwnedFd> {
    let (base, rel, resolve) = if path.first() == Some(&b'/') {
        (format!("/proc/{pid}/root"), &path[1..], RESOLVE_IN_ROOT | RESOLVE_NO_MAGICLINKS)
    } else {
        (format!("/proc/{pid}/cwd"), path, RESOLVE_NO_MAGICLINKS)
    };
    let base = CString::new(base).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    let dirfd = unsafe { libc::open(base.as_ptr(), libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC) };
    if dirfd < 0 {
        return Err(io::Error::last_os_error());
    }
    let dirfd = unsafe { OwnedFd::from_raw_fd(dirfd) };
    let rel = if rel.is_empty() { b".".as_slice() } else { rel };
    let rel = CString::new(rel).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    openat2(dirfd.as_raw_fd(), &rel, resolve)
}

fn raw_connect(socket: &OwnedFd, addr: *const libc::sockaddr, len: usize) -> Result<(), i32> {
    loop {
        if unsafe { libc::connect(socket.as_raw_fd(), addr, len as libc::socklen_t) } == 0 {
            return Ok(());
        }
        let errno = io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO);
        if errno != libc::EINTR {
            return Err(errno);
        }
    }
}

fn connect_unix(socket: &OwnedFd, path: &Path) -> Result<(), i32> {
    let mut addr: libc::sockaddr_un = unsafe { mem::zeroed() };
    addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
    let bytes = path.as_os_str().as_bytes();
    if bytes.len() >= addr.sun_path.len() {
        return Err(libc::ENAMETOOLONG);
    }
    for (dst, src) in addr.sun_path.iter_mut().zip(bytes) {
        *dst = *src as libc::c_char;
    }
    raw_connect(socket, &addr as *const _ as *const libc::sockaddr, mem::size_of::<libc::sockaddr_un>())
}

fn sockaddr_in(ip: Ipv4Addr, port: u16) -> libc::sockaddr_in {
    libc::sockaddr_in {
        sin_family: libc::AF_INET as libc::sa_family_t,
        sin_port: port.to_be(),
        sin_addr: libc::in_addr { s_addr: u32::from_ne_bytes(ip.octets()) },
        sin_zero: [0; 8],
    }
}

fn sockaddr_in6(ip: Ipv6Addr, port: u16) -> libc::sockaddr_in6 {
    let mut addr: libc::sockaddr_in6 = unsafe { mem::zeroed() };
    addr.sin6_family = libc::AF_INET6 as libc::sa_family_t;
    addr.sin6_port = port.to_be();
    addr.sin6_addr = libc::in6_addr { s6_addr: ip.octets() };
    addr
}

fn connect_inet4(socket: &OwnedFd, ip: Ipv4Addr, port: u16) -> Result<(), i32> {
    let addr = sockaddr_in(ip, port);
    raw_connect(socket, &addr as *const _ as *const libc::sockaddr, mem::size_of::<libc::sockaddr_in>())
}

fn connect_inet6(socket: &OwnedFd, ip: Ipv6Addr, port: u16) -> Result<(), i32> {
    let addr = sockaddr_in6(ip, port);
    raw_connect(socket, &addr as *const _ as *const libc::sockaddr, mem::size_of::<libc::sockaddr_in6>())
}

fn raw_bind(socket: &OwnedFd, addr: *const libc::sockaddr, len: usize) -> Result<(), i32> {
    if unsafe { libc::bind(socket.as_raw_fd(), addr, len as libc::socklen_t) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO))
    }
}

fn bind_inet4(socket: &OwnedFd, ip: Ipv4Addr, port: u16) -> Result<(), i32> {
    let addr = sockaddr_in(ip, port);
    raw_bind(socket, &addr as *const _ as *const libc::sockaddr, mem::size_of::<libc::sockaddr_in>())
}

fn bind_inet6(socket: &OwnedFd, ip: Ipv6Addr, port: u16) -> Result<(), i32> {
    let addr = sockaddr_in6(ip, port);
    raw_bind(socket, &addr as *const _ as *const libc::sockaddr, mem::size_of::<libc::sockaddr_in6>())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ioctl_numbers_match_uapi() {
        assert_eq!(mem::size_of::<SeccompNotif>(), 80);
        assert_eq!(mem::size_of::<SeccompNotifResp>(), 24);
        assert_eq!(NOTIF_RECV, 0xC050_2100);
        assert_eq!(NOTIF_SEND, 0xC018_2101);
        assert_eq!(NOTIF_ID_VALID, 0x4008_2102);
    }

    #[test]
    fn parses_the_thread_group_leader() {
        assert_eq!(parse_tgid("Name:\tbun\nUmask:\t0022\nState:\tS (sleeping)\nTgid:\t4242\nNgid:\t0\nPid:\t4250\n"), Some(4242));
        assert_eq!(parse_tgid("Name:\tx\n"), None);
    }

    #[test]
    fn parses_socket_addresses() {
        let mut unix = vec![1u8, 0];
        unix.extend_from_slice(b"/run/x.sock\0junk");
        assert!(matches!(parse_sockaddr(&unix), Ok(Request::Unix(path)) if path == b"/run/x.sock"));
        assert!(matches!(parse_sockaddr(&[1, 0, 0, b'a']), Ok(Request::UnixAbstract)));
        let v4 = sockaddr_in(Ipv4Addr::LOCALHOST, 3000);
        let bytes = unsafe { std::slice::from_raw_parts(&v4 as *const _ as *const u8, mem::size_of::<libc::sockaddr_in>()) };
        assert!(matches!(parse_sockaddr(bytes), Ok(Request::Inet4(ip, 3000)) if ip == Ipv4Addr::LOCALHOST));
        assert!(parse_sockaddr(&bytes[..8]).is_err());
    }
}
