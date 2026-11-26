//! Inner stage: runs inside bubblewrap as PID 1 of the sandbox PID namespace.
//!
//! 1. Verifies that no capabilities survived `--cap-drop ALL`.
//! 2. Binds the bridge listeners for connect grants inside the network
//!    namespace and hands them to the outer supervisor.
//! 3. Forks the command. The child installs `no_new_privs` + seccomp (and
//!    sends the user-notification listener to the supervisor) and execs.
//! 4. Stays as an undumpable init: reaps every process in the namespace,
//!    forwards termination signals to all of them, creates namespace sockets
//!    for reverse ingress, and exits when the command's process tree is done.
//!    Exiting PID 1 makes the kernel SIGKILL whatever is left.

use std::ffi::{CString, OsString};
use std::io;
use std::net::{Ipv4Addr, Ipv6Addr, TcpListener};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::seccomp::{self, NetworkMode};
use crate::sys;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TreeExit {
    /// After the command exits, SIGTERM the rest, wait `kill_grace_ms`, exit.
    Main,
    /// Wait until every process in the namespace has exited.
    All,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InnerSpec {
    /// Sealed memfd with the command's environment as a JSON object.
    #[serde(default)]
    pub env_fd: Option<RawFd>,
    pub ctl_fd: RawFd,
    pub factory_fd: Option<RawFd>,
    pub connect_ports: Vec<u16>,
    pub inet: bool,
    pub listen: bool,
    pub brokered: bool,
    pub tree_exit: TreeExit,
    pub kill_grace_ms: u64,
}

const FORWARDED: [libc::c_int; 4] = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP, libc::SIGQUIT];

extern "C" fn noop_handler(_: libc::c_int) {}

fn take_fd(fd: RawFd, what: &str) -> Result<OwnedFd> {
    if fd <= 2 {
        return Err(Error::setup(format!("{what} must not be a standard descriptor")));
    }
    sys::cvt(unsafe { libc::fcntl(fd, libc::F_GETFD) }).map_err(|err| Error::io(format!("inherited {what}"), err))?;
    let owned = unsafe { OwnedFd::from_raw_fd(fd) };
    sys::set_cloexec(owned.as_raw_fd(), true).map_err(|err| Error::io("set cloexec", err))?;
    Ok(owned)
}

fn verify_no_capabilities() -> Result<()> {
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    for key in ["CapEff:", "CapPrm:"] {
        if let Some(line) = status.lines().find(|line| line.starts_with(key)) {
            let value = line[key.len()..].trim();
            if u64::from_str_radix(value, 16).unwrap_or(1) != 0 {
                return Err(Error::setup(format!("sandbox retained capabilities ({key} {value})")));
            }
        }
    }
    Ok(())
}

fn bind_bridge(ctl: &OwnedFd, port: u16) -> Result<()> {
    let v4 = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).map_err(|err| Error::io(format!("bind 127.0.0.1:{port} in sandbox"), err))?;
    sys::send_tagged(ctl.as_raw_fd(), format!("B4:{port}").as_bytes(), Some(v4.as_raw_fd())).map_err(|err| Error::io("hand off bridge", err))?;
    // IPv6 may be disabled; the v4 bridge is enough then.
    if let Ok(v6) = TcpListener::bind((Ipv6Addr::LOCALHOST, port)) {
        sys::send_tagged(ctl.as_raw_fd(), format!("B6:{port}").as_bytes(), Some(v6.as_raw_fd())).map_err(|err| Error::io("hand off bridge", err))?;
    }
    Ok(())
}

pub fn run(spec: InnerSpec, argv: Vec<OsString>) -> ! {
    match run_inner(spec, argv) {
        Ok(code) => std::process::exit(code),
        Err(err) => crate::error::report_and_exit(&err),
    }
}

fn run_inner(spec: InnerSpec, argv: Vec<OsString>) -> Result<i32> {
    if argv.is_empty() {
        return Err(Error::setup("no command"));
    }
    let ctl = take_fd(spec.ctl_fd, "control channel")?;
    let command_env = match spec.env_fd {
        Some(fd) => read_command_env(take_fd(fd, "command environment")?)?,
        None => Vec::new(),
    };
    let factory = spec.factory_fd.map(|fd| take_fd(fd, "socket factory")).transpose()?;
    verify_no_capabilities()?;
    sys::set_dumpable(false).map_err(|err| Error::io("PR_SET_DUMPABLE", err))?;

    for port in &spec.connect_ports {
        bind_bridge(&ctl, *port)?;
    }
    sys::send_tagged(ctl.as_raw_fd(), b"R", None).map_err(|err| Error::io("signal readiness", err))?;
    // Wait for the supervisor to verify the mounts before anything untrusted runs.
    match sys::recv_tagged(ctl.as_raw_fd()) {
        Ok(Some((tag, None))) if tag == b"G" => {}
        _ => return Err(Error::setup("the supervisor did not release the sandbox")),
    }

    // PID 1 only receives signals it has handlers for; install no-op handlers,
    // block them, and consume them through a signalfd.
    let mut forwarded_and_child = FORWARDED.to_vec();
    forwarded_and_child.push(libc::SIGCHLD);
    for signal in &forwarded_and_child {
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = noop_handler as extern "C" fn(libc::c_int) as libc::sighandler_t;
            libc::sigemptyset(&mut action.sa_mask);
            libc::sigaction(*signal, &action, std::ptr::null_mut());
        }
    }
    let mask = sys::sigset(&forwarded_and_child);
    unsafe { libc::sigprocmask(libc::SIG_BLOCK, &mask, std::ptr::null_mut()) };
    let sigfd = unsafe { libc::signalfd(-1, &mask, libc::SFD_CLOEXEC | libc::SFD_NONBLOCK) };
    if sigfd < 0 {
        return Err(Error::last_os("signalfd"));
    }
    let sigfd = unsafe { OwnedFd::from_raw_fd(sigfd) };

    let mode = if spec.brokered { NetworkMode::Brokered { inet: spec.inet, listen: spec.listen } } else { NetworkMode::Offline };
    let c_argv: Vec<CString> = argv
        .iter()
        .map(|arg| CString::new(arg.as_bytes()).map_err(|_| Error::setup("argument contains NUL")))
        .collect::<Result<_>>()?;

    let child = unsafe { libc::fork() };
    if child < 0 {
        return Err(Error::last_os("fork command"));
    }
    if child == 0 {
        exec_command(mode, ctl.as_raw_fd(), &c_argv, &command_env);
    }
    drop(ctl);
    supervise(child, sigfd, factory, &spec)
}

/// Child side of the fork: never returns.
fn exec_command(mode: NetworkMode, ctl: RawFd, argv: &[CString], env: &[(CString, CString)]) -> ! {
    sys::reset_signal_dispositions();
    sys::unblock_all_signals();
    let fail = |what: &str, err: io::Error| -> ! {
        eprintln!("chili-linux-sandbox: error[setup]: {what}: {err}");
        unsafe { libc::_exit(125) };
    };
    match seccomp::install(mode) {
        Ok(Some(listener)) => {
            if let Err(err) = sys::send_tagged(ctl, b"N", Some(listener.as_raw_fd())) {
                fail("hand off seccomp listener", err);
            }
            drop(listener);
        }
        Ok(None) => {}
        Err(err) => fail("install seccomp filter", err),
    }
    // Nothing but stdio crosses into the command.
    sys::close_from(3);
    // The command sees exactly the environment the caller supplied (plus the
    // private TMPDIR); execvp then searches the command's own PATH.
    unsafe {
        libc::clearenv();
        for (key, value) in env {
            libc::setenv(key.as_ptr(), value.as_ptr(), 1);
        }
        libc::setenv(c"TMPDIR".as_ptr(), c"/tmp".as_ptr(), 1);
    }
    let mut ptrs: Vec<*const libc::c_char> = argv.iter().map(|arg| arg.as_ptr()).collect();
    ptrs.push(std::ptr::null());
    unsafe { libc::execvp(ptrs[0], ptrs.as_ptr()) };
    let err = io::Error::last_os_error();
    eprintln!("chili-linux-sandbox: exec {}: {err}", argv[0].to_string_lossy());
    unsafe { libc::_exit(if err.raw_os_error() == Some(libc::ENOENT) { 127 } else { 126 }) };
}

fn read_command_env(fd: OwnedFd) -> Result<Vec<(CString, CString)>> {
    use std::os::unix::fs::FileExt;
    let file = std::fs::File::from(fd);
    let mut bytes = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let n = file.read_at(&mut chunk, bytes.len() as u64).map_err(|err| Error::io("read command environment", err))?;
        if n == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..n]);
    }
    let map: std::collections::BTreeMap<String, String> = serde_json::from_slice(&bytes).map_err(|err| Error::setup(format!("command environment: {err}")))?;
    map.into_iter()
        .map(|(key, value)| Ok((CString::new(key).map_err(|_| Error::setup("env key contains NUL"))?, CString::new(value).map_err(|_| Error::setup("env value contains NUL"))?)))
        .collect()
}

fn supervise(main: libc::pid_t, sigfd: OwnedFd, mut factory: Option<OwnedFd>, spec: &InnerSpec) -> Result<i32> {
    let mut exit_code: Option<i32> = None;
    let mut deadline: Option<Instant> = None;
    loop {
        // Reap everything that has exited.
        loop {
            let mut status = 0;
            let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
            if pid > 0 {
                if pid == main {
                    exit_code = Some(sys::wait_status_to_exit_code(status));
                    if spec.tree_exit == TreeExit::Main && deadline.is_none() {
                        unsafe { libc::kill(-1, libc::SIGTERM) };
                        deadline = Some(Instant::now() + Duration::from_millis(spec.kill_grace_ms));
                    }
                }
                continue;
            }
            if pid < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD) {
                if let Some(code) = exit_code {
                    return Ok(code);
                }
            }
            break;
        }
        if let (Some(code), Some(limit)) = (exit_code, deadline) {
            if Instant::now() >= limit {
                return Ok(code); // PID 1 exit: the kernel kills the rest
            }
        }
        let timeout_ms = deadline.map(|limit| limit.saturating_duration_since(Instant::now()).as_millis().min(i32::MAX as u128) as i32).unwrap_or(-1);
        let mut fds = vec![libc::pollfd { fd: sigfd.as_raw_fd(), events: libc::POLLIN, revents: 0 }];
        if let Some(factory) = &factory {
            fds.push(libc::pollfd { fd: factory.as_raw_fd(), events: libc::POLLIN, revents: 0 });
        }
        let ready = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) };
        if ready < 0 {
            continue;
        }
        if fds[0].revents & libc::POLLIN != 0 {
            loop {
                let mut info: libc::signalfd_siginfo = unsafe { std::mem::zeroed() };
                let n = unsafe { libc::read(sigfd.as_raw_fd(), &mut info as *mut _ as *mut libc::c_void, std::mem::size_of::<libc::signalfd_siginfo>()) };
                if n <= 0 {
                    break;
                }
                let signal = info.ssi_signo as libc::c_int;
                if FORWARDED.contains(&signal) {
                    unsafe { libc::kill(-1, signal) };
                }
            }
        }
        if fds.len() > 1 && fds[1].revents != 0 {
            // EOF means the supervisor is tearing the sandbox down.
            if factory.as_ref().is_some_and(|channel| !serve_factory(channel)) {
                factory = None;
            }
        }
    }
}

/// Requests from the supervisor, answered from inside the namespace:
/// `S4`/`S6` a new TCP socket (reverse ingress), `L4:<port>`/`L6:<port>` a
/// loopback listener on that port (session-loopback connect bridges).
fn serve_factory(channel: &OwnedFd) -> bool {
    match sys::recv_tagged(channel.as_raw_fd()) {
        Ok(Some((tag, _))) if tag.starts_with(b"L4:") || tag.starts_with(b"L6:") => {
            let port = std::str::from_utf8(&tag[3..]).ok().and_then(|p| p.parse::<u16>().ok());
            let bound = match (port, tag.starts_with(b"L6:")) {
                (Some(port), false) => TcpListener::bind((Ipv4Addr::LOCALHOST, port)),
                (Some(port), true) => TcpListener::bind((Ipv6Addr::LOCALHOST, port)),
                (None, _) => Err(io::Error::from_raw_os_error(libc::EINVAL)),
            };
            match bound {
                Ok(listener) => {
                    let _ = sys::send_tagged(channel.as_raw_fd(), b"OK", Some(listener.as_raw_fd()));
                }
                Err(err) => {
                    let _ = sys::send_tagged(channel.as_raw_fd(), format!("E:{}", sys::errno_of(&err)).as_bytes(), None);
                }
            }
            true
        }
        Ok(Some((tag, _))) => {
            let family = if tag == b"S6" { libc::AF_INET6 } else { libc::AF_INET };
            let fd = unsafe { libc::socket(family, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0) };
            if fd < 0 {
                let _ = sys::send_tagged(channel.as_raw_fd(), b"ERR", None);
                return true;
            }
            let socket = unsafe { OwnedFd::from_raw_fd(fd) };
            let _ = sys::send_tagged(channel.as_raw_fd(), b"OK", Some(socket.as_raw_fd()));
            true
        }
        _ => false,
    }
}
