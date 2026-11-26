//! Outer stage: the supervisor that stays in the host namespaces.
//!
//! Builds the bubblewrap command, starts it with the inner stage as PID 1,
//! receives the in-namespace bridge listeners and the seccomp notification
//! listener, runs the brokers, watches the protective mounts, forwards
//! termination signals and cleans up placeholders when the tree is gone.

use std::collections::HashSet;
use std::ffi::OsString;
use std::io::Read;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use crate::bridge;
use crate::cgroup;
use crate::error::{Error, Result};
use crate::inner::{InnerSpec, TreeExit};
use crate::mounts::{self, MountOptions};
use crate::notify::{self, BrokerPolicy};
use crate::policy::SandboxPolicy;
use crate::sys;

pub struct RunOptions {
    pub policy: SandboxPolicy,
    /// The complete environment of the sandboxed command (never the helper's own).
    pub command_env: Vec<(String, String)>,
    pub cwd: PathBuf,
    pub argv: Vec<OsString>,
    pub bwrap: PathBuf,
    pub mount_proc: bool,
    pub tree_exit: TreeExit,
    pub kill_grace_ms: u64,
    pub hardlink_prescan: bool,
}

static INNER_PID: AtomicI32 = AtomicI32::new(0);

pub fn bwrap_supports(bwrap: &Path, flag: &str) -> bool {
    Command::new(bwrap)
        .arg("--help")
        .output()
        .map(|out| String::from_utf8_lossy(&out.stdout).contains(flag) || String::from_utf8_lossy(&out.stderr).contains(flag))
        .unwrap_or(false)
}

pub fn is_wsl() -> (bool, bool) {
    let version = std::fs::read_to_string("/proc/version").unwrap_or_default().to_ascii_lowercase();
    let wsl = version.contains("microsoft") || version.contains("wsl");
    let wsl1 = wsl && !version.contains("microsoft-standard") && !version.contains("wsl2");
    (wsl, wsl1)
}

pub fn run(options: RunOptions) -> ! {
    match run_outer(options) {
        Ok(code) => std::process::exit(code),
        Err(err) => crate::error::report_and_exit(&err),
    }
}

fn run_outer(options: RunOptions) -> Result<i32> {
    // Die with the caller (Chili's process guardian). PDEATHSIG fires on the
    // death of the thread that forked us, which is the caller's main thread.
    let caller = unsafe { libc::getppid() };
    sys::set_pdeathsig(libc::SIGKILL).map_err(|err| Error::io("PR_SET_PDEATHSIG", err))?;
    if unsafe { libc::getppid() } != caller {
        return Err(Error::setup("caller exited before the sandbox started"));
    }
    // The supervisor holds host sockets for the sandbox; keep it out of reach.
    let _ = sys::set_dumpable(false);

    let (wsl, wsl1) = is_wsl();
    if wsl1 {
        return Err(Error::setup("WSL1 cannot create the user namespaces the Linux sandbox needs; use WSL2"));
    }
    let network = options.policy.network_plan()?;
    let mount_options = MountOptions {
        mount_proc: options.mount_proc,
        // bwrap implements this through the fresh /proc; seccomp covers the rest.
        disable_userns: options.mount_proc && bwrap_supports(&options.bwrap, "--disable-userns"),
        mask_wsl: wsl,
        hardlink_prescan: options.hardlink_prescan,
        helper_exe: std::fs::read_link("/proc/self/exe").ok(),
    };
    let plan = mounts::plan(&options.policy, &options.cwd, &mount_options)?;

    // Bind host-side ingress first so a busy port fails before anything runs.
    let mut ingress = Vec::new();
    for port in &network.listen_ports {
        let listeners = bridge::bind_host_ingress(*port).map_err(|err| Error::io(format!("listen grant: host 127.0.0.1:{port}"), err))?;
        ingress.push((*port, listeners));
    }

    let (ctl_host, ctl_sandbox) = sys::socketpair().map_err(|err| Error::io("socketpair", err))?;
    // In-namespace sockets for reverse ingress and session-loopback bridges.
    let needs_factory = network.listening() || network.session_connect;
    let factory = if needs_factory { Some(sys::socketpair().map_err(|err| Error::io("socketpair", err))?) } else { None };
    let (info_read, info_write) = sys::pipe().map_err(|err| Error::io("pipe", err))?;

    // The command's environment crosses into the sandbox in a sealed memfd,
    // never through the helper's or bubblewrap's own environment.
    let env_fd = command_env_memfd(&options.command_env)?;
    // Re-enter exactly this binary inside the sandbox through an inherited fd,
    // whatever path it was started from.
    let exe = std::fs::File::open("/proc/self/exe").map_err(|err| Error::io("open helper executable", err))?;

    let spec = InnerSpec {
        env_fd: Some(env_fd.as_raw_fd()),
        ctl_fd: ctl_sandbox.as_raw_fd(),
        factory_fd: factory.as_ref().map(|(_, sandbox)| sandbox.as_raw_fd()),
        connect_ports: network.connect_ports.iter().copied().collect(),
        inet: network.inet_allowed(),
        listen: network.listening(),
        brokered: !network.is_offline(),
        tree_exit: options.tree_exit,
        kill_grace_ms: options.kill_grace_ms,
    };
    let mut args = plan.args.clone();
    args.push("--info-fd".into());
    args.push(info_write.as_raw_fd().to_string().into());
    args.push("--".into());
    args.push(format!("/proc/self/fd/{}", exe.as_raw_fd()).into());
    args.push("inner".into());
    args.push("--spec".into());
    args.push(serde_json::to_string(&spec).map_err(|err| Error::setup(err.to_string()))?.into());
    args.push("--".into());
    args.extend(options.argv.iter().cloned());

    let cgroup = cgroup::Cgroup::create();
    let inherit: Vec<RawFd> = [Some(ctl_sandbox.as_raw_fd()), spec.factory_fd, Some(info_write.as_raw_fd()), Some(env_fd.as_raw_fd()), Some(exe.as_raw_fd())]
        .into_iter()
        .flatten()
        .collect();
    let cgroup_procs = cgroup.as_ref().map(|group| group.procs_path());
    let mut command = Command::new(&options.bwrap);
    // bubblewrap is dynamically linked: start it with a fixed environment so
    // nothing the caller controls (LD_PRELOAD, LD_LIBRARY_PATH, ...) loads into it.
    command.args(&args).env_clear().env("PATH", SAFE_PATH).current_dir("/");
    unsafe {
        command.pre_exec(move || {
            for fd in &inherit {
                sys::set_cloexec(*fd, false)?;
            }
            if let Some(procs) = &cgroup_procs {
                let _ = std::fs::write(procs, b"0");
            }
            sys::unblock_all_signals();
            Ok(())
        });
    }
    // Block forwarded signals before spawning threads; a dedicated thread
    // consumes them with sigwait.
    let forwarded = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP, libc::SIGQUIT];
    sys::block_signals(&forwarded);
    let mut child = command.spawn().map_err(|err| Error::io(format!("spawn {}", options.bwrap.display()), err))?;
    drop(ctl_sandbox);
    drop(info_write);
    drop(env_fd);
    drop(exe);
    let factory_host = factory.map(|(host, sandbox)| {
        drop(sandbox);
        host
    });

    let inner_pid = read_child_pid(info_read);
    if let Some(pid) = inner_pid {
        INNER_PID.store(pid, Ordering::SeqCst);
    }
    spawn_signal_forwarder(&forwarded, options.kill_grace_ms);

    let stopping = Arc::new(AtomicBool::new(false));
    let limits = bridge::Limits::new();
    let handoff = receive_setup(&ctl_host).and_then(|bridges| {
        // The command has not started yet. Every write root must show exactly
        // the inode that was checked (and approved) before bubblewrap mounted it.
        match inner_pid {
            Some(pid) => verify_root_identities(pid, &plan.root_identities)?,
            None => return Err(Error::setup("bubblewrap did not report the sandbox pid")),
        }
        if let Some(pid) = inner_pid {
            spawn_mount_watchdog(pid, plan.expected_mounts.clone());
        }
        sys::send_tagged(ctl_host.as_raw_fd(), b"G", None).map_err(|err| Error::io("start sandboxed command", err))?;
        let notify = if spec.brokered { Some(receive_notify(&ctl_host)?) } else { None };
        Ok(Handoff { bridges, notify })
    });
    match handoff {
        Ok(handoff) => {
            for (listener, v6, port) in handoff.bridges {
                let _ = bridge::spawn_connect_bridge(listener, v6, port, Arc::clone(&limits), Arc::clone(&stopping));
            }
            let mut session = None;
            if let Some(factory_host) = factory_host {
                let factory = bridge::Factory::new(factory_host);
                for (port, listeners) in ingress {
                    for (listener, v6) in listeners {
                        let _ = bridge::spawn_ingress(listener, v6, port, Arc::clone(&factory), Arc::clone(&limits), Arc::clone(&stopping));
                    }
                }
                if network.session_connect || network.session_listen {
                    session = Some(bridge::SessionPorts::new(
                        Arc::clone(&factory),
                        Arc::clone(&limits),
                        Arc::clone(&stopping),
                        network.session_connect,
                        network.session_listen,
                        network.excluded_ports.clone(),
                    ));
                }
            }
            if let Some(listener) = handoff.notify {
                let broker = BrokerPolicy {
                    unix_sockets: network.unix_sockets.clone(),
                    connect_ports: network.connect_ports.clone(),
                    listen_ports: network.listen_ports.clone(),
                    session,
                };
                let _ = notify::spawn(listener, Arc::new(broker));
            }
        }
        Err(err) => {
            // The inner stage failed (its own error is already on stderr) or
            // the handoff is incomplete: never let the command run unbrokered.
            if let Some(pid) = inner_pid {
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
            let _ = child.kill();
            let _ = child.wait();
            mounts_cleanup(plan.placeholders, plan.created, cgroup);
            return Err(err);
        }
    }

    let status = child.wait().map_err(|err| Error::io("wait for bubblewrap", err))?;
    stopping.store(true, Ordering::SeqCst);
    mounts_cleanup(plan.placeholders, plan.created, cgroup);
    use std::os::unix::process::ExitStatusExt;
    Ok(match (status.code(), status.signal()) {
        (Some(code), _) => code,
        (None, Some(signal)) => 128 + signal,
        _ => 1,
    })
}

fn mounts_cleanup(placeholders: Vec<crate::placeholders::Registration>, created: Vec<crate::write_targets::Created>, cgroup: Option<cgroup::Cgroup>) {
    if let Some(group) = cgroup {
        group.kill_and_remove();
    }
    crate::placeholders::release(placeholders);
    crate::write_targets::remove_untouched(created);
}

pub const SAFE_PATH: &str = "/usr/sbin:/usr/bin:/sbin:/bin";

fn command_env_memfd(env: &[(String, String)]) -> Result<OwnedFd> {
    let map: serde_json::Map<String, serde_json::Value> = env.iter().map(|(key, value)| (key.clone(), serde_json::Value::String(value.clone()))).collect();
    let bytes = serde_json::to_vec(&map).map_err(|err| Error::setup(err.to_string()))?;
    let name = std::ffi::CString::new("chili-command-env").unwrap();
    let fd = unsafe { libc::memfd_create(name.as_ptr(), libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING) };
    if fd < 0 {
        return Err(Error::last_os("memfd_create"));
    }
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    let mut file = std::fs::File::from(fd.try_clone().map_err(|err| Error::io("dup memfd", err))?);
    use std::io::Write;
    file.write_all(&bytes).map_err(|err| Error::io("write command env", err))?;
    unsafe { libc::lseek(fd.as_raw_fd(), 0, libc::SEEK_SET) };
    unsafe {
        libc::fcntl(fd.as_raw_fd(), libc::F_ADD_SEALS, libc::F_SEAL_WRITE | libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_SEAL);
    }
    Ok(fd)
}

/// `stat` each write root through the sandbox's own root: the mounted object
/// must be the one checked before launch (closes the check-then-mount race).
fn verify_root_identities(pid: libc::pid_t, roots: &[(PathBuf, u64, u64)]) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    for (path, dev, ino) in roots {
        let inside = PathBuf::from(format!("/proc/{pid}/root")).join(path.strip_prefix("/").unwrap_or(path));
        let meta = std::fs::symlink_metadata(&inside).map_err(|err| Error::io(format!("verify write root {} inside the sandbox", path.display()), err))?;
        if (meta.dev(), meta.ino()) != (*dev, *ino) {
            return Err(Error::policy(format!(
                "write root {} changed between its check and the sandbox mount; refusing to start",
                path.display()
            )));
        }
    }
    Ok(())
}

struct Handoff {
    bridges: Vec<(OwnedFd, bool, u16)>,
    notify: Option<OwnedFd>,
}

fn set_recv_timeout(ctl: &OwnedFd) {
    let timeout = libc::timeval { tv_sec: 30, tv_usec: 0 };
    unsafe {
        libc::setsockopt(ctl.as_raw_fd(), libc::SOL_SOCKET, libc::SO_RCVTIMEO, &timeout as *const _ as *const libc::c_void, std::mem::size_of::<libc::timeval>() as u32);
    }
}

/// Bridge listeners, then `R`: the namespace is set up, the command not started.
fn receive_setup(ctl: &OwnedFd) -> Result<Vec<(OwnedFd, bool, u16)>> {
    set_recv_timeout(ctl);
    let mut bridges = Vec::new();
    loop {
        let message = sys::recv_tagged(ctl.as_raw_fd()).map_err(|err| Error::io("sandbox handoff", err))?;
        let Some((tag, fd)) = message else {
            return Err(Error::setup("sandbox exited during setup"));
        };
        match (tag.as_slice(), fd) {
            (b"R", None) => return Ok(bridges),
            (tag, Some(fd)) if tag.starts_with(b"B4:") || tag.starts_with(b"B6:") => {
                let port = std::str::from_utf8(&tag[3..]).ok().and_then(|p| p.parse::<u16>().ok()).ok_or_else(|| Error::setup("bad bridge tag"))?;
                bridges.push((fd, tag.starts_with(b"B6:"), port));
            }
            _ => return Err(Error::setup("unexpected sandbox handoff message")),
        }
    }
}

/// The command child's seccomp notification listener, sent before it execs.
fn receive_notify(ctl: &OwnedFd) -> Result<OwnedFd> {
    match sys::recv_tagged(ctl.as_raw_fd()).map_err(|err| Error::io("sandbox handoff", err))? {
        Some((tag, Some(fd))) if tag == b"N" => Ok(fd),
        None => Err(Error::setup("sandbox exited during setup")),
        _ => Err(Error::setup("unexpected sandbox handoff message")),
    }
}

fn read_child_pid(info: OwnedFd) -> Option<libc::pid_t> {
    let mut file = std::fs::File::from(info);
    let mut buf = Vec::new();
    let mut chunk = [0u8; 256];
    // bubblewrap writes `{ "child-pid": N ... }` and keeps the fd open.
    while !buf.contains(&b'}') {
        match file.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let value: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
    value.get("child-pid")?.as_i64().map(|pid| pid as libc::pid_t)
}

fn spawn_signal_forwarder(signals: &[libc::c_int], grace_ms: u64) {
    let set = sys::sigset(signals);
    let _ = std::thread::Builder::new().name("chili-signals".into()).spawn(move || {
        let mut escalation_armed = false;
        loop {
            let mut signal: libc::c_int = 0;
            if unsafe { libc::sigwait(&set, &mut signal) } != 0 {
                return;
            }
            let pid = INNER_PID.load(Ordering::SeqCst);
            if pid <= 0 {
                continue;
            }
            unsafe { libc::kill(pid, signal) };
            if !escalation_armed {
                escalation_armed = true;
                let _ = std::thread::Builder::new().spawn(move || {
                    std::thread::sleep(Duration::from_millis(grace_ms + 1000));
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                });
            }
        }
    });
}

/// Host-side unlink/rename of a placeholder or protected file detaches the
/// corresponding mount inside the sandbox (Linux >= 3.18). Watch the
/// sandbox's mount table and kill the tree if any protection disappears.
fn spawn_mount_watchdog(pid: libc::pid_t, expected: Vec<PathBuf>) {
    if expected.is_empty() {
        return;
    }
    let _ = std::thread::Builder::new().name("chili-mounts".into()).spawn(move || {
        let path = format!("/proc/{pid}/mountinfo");
        let Ok(file) = std::fs::File::open(&path) else { return };
        let expected: HashSet<PathBuf> = expected.into_iter().collect();
        loop {
            let Ok(content) = std::fs::read_to_string(&path) else { return };
            let present: HashSet<PathBuf> = content.lines().filter_map(mount_point).collect();
            if let Some(missing) = expected.iter().find(|mount| !present.contains(*mount)) {
                eprintln!(
                    "chili-linux-sandbox: error[protection_lost]: {} was replaced or removed outside the sandbox; terminating the sandboxed process tree",
                    missing.display()
                );
                unsafe { libc::kill(pid, libc::SIGKILL) };
                return;
            }
            let mut pfd = libc::pollfd { fd: file.as_raw_fd(), events: libc::POLLPRI, revents: 0 };
            unsafe { libc::poll(&mut pfd, 1, 1000) };
        }
    });
}

fn mount_point(line: &str) -> Option<PathBuf> {
    let raw = line.split(' ').nth(4)?;
    let mut out = Vec::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 3 < bytes.len() {
            if let Ok(value) = u8::from_str_radix(&raw[i + 1..i + 4], 8) {
                out.push(value);
                i += 4;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    use std::os::unix::ffi::OsStringExt;
    Some(PathBuf::from(OsString::from_vec(out)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_mountinfo_points() {
        let line = r"36 35 98:0 /mnt1 /home/u/my\040ws rw,noatime master:1 - ext3 /dev/root rw";
        assert_eq!(mount_point(line), Some(PathBuf::from("/home/u/my ws")));
    }
}
