//! Outer stage: the supervisor that stays in the host namespaces.
//!
//! Builds the bubblewrap command, starts it with the inner stage as PID 1,
//! receives the in-namespace bridge listeners and the seccomp notification
//! listener, runs the brokers, watches the protective mounts, forwards
//! termination signals and cleans up placeholders when the tree is gone.

use std::collections::HashSet;
use std::ffi::OsString;
use std::io::Read;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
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
    };
    let plan = mounts::plan(&options.policy, &options.cwd, &mount_options)?;

    // Bind host-side ingress first so a busy port fails before anything runs.
    let mut ingress = Vec::new();
    for port in &network.listen_ports {
        let listeners = bridge::bind_host_ingress(*port).map_err(|err| Error::io(format!("listen grant: host 127.0.0.1:{port}"), err))?;
        ingress.push((*port, listeners));
    }

    let (ctl_host, ctl_sandbox) = sys::socketpair().map_err(|err| Error::io("socketpair", err))?;
    let factory = if network.listen_ports.is_empty() { None } else { Some(sys::socketpair().map_err(|err| Error::io("socketpair", err))?) };
    let (info_read, info_write) = sys::pipe().map_err(|err| Error::io("pipe", err))?;

    let spec = InnerSpec {
        ctl_fd: ctl_sandbox.as_raw_fd(),
        factory_fd: factory.as_ref().map(|(_, sandbox)| sandbox.as_raw_fd()),
        connect_ports: network.connect_ports.iter().copied().collect(),
        inet: network.inet_allowed(),
        listen: !network.listen_ports.is_empty(),
        brokered: !network.is_offline(),
        tree_exit: options.tree_exit,
        kill_grace_ms: options.kill_grace_ms,
    };
    let self_exe = std::fs::read_link("/proc/self/exe").map_err(|err| Error::io("locate helper", err))?;
    let mut args = plan.args.clone();
    args.push("--info-fd".into());
    args.push(info_write.as_raw_fd().to_string().into());
    args.push("--".into());
    args.push(self_exe.into_os_string());
    args.push("inner".into());
    args.push("--spec".into());
    args.push(serde_json::to_string(&spec).map_err(|err| Error::setup(err.to_string()))?.into());
    args.push("--".into());
    args.extend(options.argv.iter().cloned());

    let cgroup = cgroup::Cgroup::create();
    let inherit: Vec<RawFd> = [Some(ctl_sandbox.as_raw_fd()), spec.factory_fd, Some(info_write.as_raw_fd())].into_iter().flatten().collect();
    let cgroup_procs = cgroup.as_ref().map(|group| group.procs_path());
    let mut command = Command::new(&options.bwrap);
    command.args(&args);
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
    let handoff = receive_handoff(&ctl_host, spec.brokered);
    match handoff {
        Ok(handoff) => {
            for (listener, v6, port) in handoff.bridges {
                let _ = bridge::spawn_connect_bridge(listener, v6, port, Arc::clone(&limits), Arc::clone(&stopping));
            }
            if let Some(factory_host) = factory_host {
                let factory = bridge::Factory::new(factory_host);
                for (port, listeners) in ingress {
                    for (listener, v6) in listeners {
                        let _ = bridge::spawn_ingress(listener, v6, port, Arc::clone(&factory), Arc::clone(&limits), Arc::clone(&stopping));
                    }
                }
            }
            if let Some(listener) = handoff.notify {
                let broker = BrokerPolicy {
                    unix_sockets: network.unix_sockets.clone(),
                    connect_ports: network.connect_ports.clone(),
                    listen_ports: network.listen_ports.clone(),
                };
                let _ = notify::spawn(listener, Arc::new(broker));
            }
            if let Some(pid) = inner_pid {
                spawn_mount_watchdog(pid, plan.expected_mounts.clone());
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
            mounts_cleanup(plan.placeholders, cgroup);
            return Err(err);
        }
    }

    let status = child.wait().map_err(|err| Error::io("wait for bubblewrap", err))?;
    stopping.store(true, Ordering::SeqCst);
    mounts_cleanup(plan.placeholders, cgroup);
    use std::os::unix::process::ExitStatusExt;
    Ok(match (status.code(), status.signal()) {
        (Some(code), _) => code,
        (None, Some(signal)) => 128 + signal,
        _ => 1,
    })
}

fn mounts_cleanup(placeholders: Vec<crate::placeholders::Registration>, cgroup: Option<cgroup::Cgroup>) {
    if let Some(group) = cgroup {
        group.kill_and_remove();
    }
    crate::placeholders::release(placeholders);
}

struct Handoff {
    bridges: Vec<(OwnedFd, bool, u16)>,
    notify: Option<OwnedFd>,
}

fn receive_handoff(ctl: &OwnedFd, brokered: bool) -> Result<Handoff> {
    let timeout = libc::timeval { tv_sec: 30, tv_usec: 0 };
    unsafe {
        libc::setsockopt(ctl.as_raw_fd(), libc::SOL_SOCKET, libc::SO_RCVTIMEO, &timeout as *const _ as *const libc::c_void, std::mem::size_of::<libc::timeval>() as u32);
    }
    let mut handoff = Handoff { bridges: Vec::new(), notify: None };
    let mut ready = false;
    loop {
        let message = sys::recv_tagged(ctl.as_raw_fd()).map_err(|err| Error::io("sandbox handoff", err))?;
        let Some((tag, fd)) = message else {
            return Err(Error::setup("sandbox exited during setup"));
        };
        match (tag.as_slice(), fd) {
            (b"R", None) => {
                ready = true;
                if !brokered {
                    break;
                }
            }
            (b"N", Some(fd)) if ready => {
                handoff.notify = Some(fd);
                break;
            }
            (tag, Some(fd)) if tag.starts_with(b"B4:") || tag.starts_with(b"B6:") => {
                let port = std::str::from_utf8(&tag[3..]).ok().and_then(|p| p.parse::<u16>().ok()).ok_or_else(|| Error::setup("bad bridge tag"))?;
                handoff.bridges.push((fd, tag.starts_with(b"B6:"), port));
            }
            _ => return Err(Error::setup("unexpected sandbox handoff message")),
        }
    }
    Ok(handoff)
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
