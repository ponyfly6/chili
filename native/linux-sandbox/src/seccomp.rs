//! Seccomp filter for the sandboxed command.
//!
//! Derived from Codex's `linux-sandbox/src/seccomp.rs` (Apache-2.0,
//! https://github.com/openai/codex) and hand-assembled here so the filter can
//! use `SECCOMP_RET_USER_NOTIF`.
//!
//! Differences from Codex's Restricted mode, motivated by the spike
//! (native/linux-sandbox/SPIKE.md §4):
//! - `socket()`/`socketpair()` refuse `AF_UNIX` + `SOCK_DGRAM`: an unconnected
//!   (or socketpair) datagram socket can `sendmsg()` to any host path socket
//!   without calling `connect()`, which Codex's Restricted mode allows.
//! - With any network grant, `connect()` (and `bind()` for listen grants) is
//!   delivered to the outer supervisor instead of failing, so one approved
//!   Unix socket path or bridged loopback port can be connected.

use std::io;
use std::os::fd::{FromRawFd, OwnedFd};

use crate::sys;

const SECCOMP_SET_MODE_FILTER: libc::c_uint = 1;
const SECCOMP_FILTER_FLAG_NEW_LISTENER: libc::c_uint = 1 << 3;

const RET_KILL_PROCESS: u32 = 0x8000_0000;
const RET_ERRNO: u32 = 0x0005_0000;
const RET_USER_NOTIF: u32 = 0x7fc0_0000;
const RET_ALLOW: u32 = 0x7fff_0000;

const BPF_LD_W_ABS: u16 = 0x00 | 0x00 | 0x20;
const BPF_JMP_JEQ_K: u16 = 0x05 | 0x10 | 0x00;
const BPF_JMP_JSET_K: u16 = 0x05 | 0x40 | 0x00;
const BPF_ALU_AND_K: u16 = 0x04 | 0x50 | 0x00;
const BPF_RET_K: u16 = 0x06 | 0x00;

const OFFSET_NR: u32 = 0;
const OFFSET_ARCH: u32 = 4;
const fn offset_arg_low(index: u32) -> u32 {
    16 + 8 * index
}

#[cfg(target_arch = "x86_64")]
const AUDIT_ARCH: u32 = 0xC000_003E;
#[cfg(target_arch = "aarch64")]
const AUDIT_ARCH: u32 = 0xC000_00B7;

const SOCK_TYPE_MASK: u32 = 0xf;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetworkMode {
    /// No network authority: no connect/bind/listen/accept at all.
    Offline,
    /// Some grant exists: connect (and bind when listening) go to the supervisor.
    Brokered { inet: bool, listen: bool },
}

impl NetworkMode {
    pub fn needs_listener(self) -> bool {
        matches!(self, Self::Brokered { .. })
    }
}

#[derive(Clone, Copy)]
enum Target {
    Label(usize),
    Next,
}

enum Insn {
    Stmt(u16, u32),
    Jump { code: u16, k: u32, jt: Target, jf: Target },
    Label(usize),
}

struct Program {
    insns: Vec<Insn>,
    labels: usize,
}

impl Program {
    fn new() -> Self {
        Self { insns: Vec::new(), labels: 0 }
    }
    fn label(&mut self) -> usize {
        self.labels += 1;
        self.labels - 1
    }
    fn place(&mut self, label: usize) {
        self.insns.push(Insn::Label(label));
    }
    fn stmt(&mut self, code: u16, k: u32) {
        self.insns.push(Insn::Stmt(code, k));
    }
    fn jeq(&mut self, k: u32, jt: Target, jf: Target) {
        self.insns.push(Insn::Jump { code: BPF_JMP_JEQ_K, k, jt, jf });
    }
    fn ret(&mut self, value: u32) {
        self.stmt(BPF_RET_K, value);
    }
    /// `if nr == syscall { return action }`
    fn syscall_action(&mut self, nr: libc::c_long, action: u32) {
        let skip = self.label();
        self.jeq(nr as u32, Target::Next, Target::Label(skip));
        self.ret(action);
        self.place(skip);
    }

    fn assemble(&self) -> io::Result<Vec<libc::sock_filter>> {
        let mut positions = vec![usize::MAX; self.labels];
        let mut pc = 0usize;
        for insn in &self.insns {
            match insn {
                Insn::Label(label) => positions[*label] = pc,
                _ => pc += 1,
            }
        }
        let mut out = Vec::with_capacity(pc);
        for insn in &self.insns {
            match insn {
                Insn::Label(_) => {}
                Insn::Stmt(code, k) => out.push(libc::sock_filter { code: *code, jt: 0, jf: 0, k: *k }),
                Insn::Jump { code, k, jt, jf } => {
                    let here = out.len();
                    let resolve = |target: &Target| -> io::Result<u8> {
                        let dest = match target {
                            Target::Next => here + 1,
                            Target::Label(label) => positions[*label],
                        };
                        let offset = dest.checked_sub(here + 1).ok_or_else(|| io::Error::other("backward BPF jump"))?;
                        u8::try_from(offset).map_err(|_| io::Error::other("BPF jump too far"))
                    };
                    out.push(libc::sock_filter { code: *code, jt: resolve(jt)?, jf: resolve(jf)?, k: *k });
                }
            }
        }
        Ok(out)
    }
}

fn errno(value: i32) -> u32 {
    RET_ERRNO | (value as u32 & 0xffff)
}

/// Build the classic BPF program for `mode`.
pub fn build(mode: NetworkMode) -> io::Result<Vec<libc::sock_filter>> {
    let mut p = Program::new();
    let kill = p.label();
    let deny = p.label();
    let allow = p.label();

    p.stmt(BPF_LD_W_ABS, OFFSET_ARCH);
    p.jeq(AUDIT_ARCH, Target::Next, Target::Label(kill));
    p.stmt(BPF_LD_W_ABS, OFFSET_NR);
    #[cfg(target_arch = "x86_64")]
    {
        // x32 shares AUDIT_ARCH_X86_64; refuse the whole x32 ABI.
        p.insns.push(Insn::Jump { code: BPF_JMP_JSET_K, k: 0x4000_0000, jt: Target::Label(deny), jf: Target::Next });
    }

    // Always: no tracing other processes, no io_uring (it can create and
    // connect sockets without the syscalls filtered below), no stealing
    // descriptors, no kernel-initiated key upcalls.
    for nr in [
        libc::SYS_ptrace,
        libc::SYS_process_vm_readv,
        libc::SYS_process_vm_writev,
        libc::SYS_io_uring_setup,
        libc::SYS_io_uring_enter,
        libc::SYS_io_uring_register,
        libc::SYS_pidfd_getfd,
        libc::SYS_request_key,
    ] {
        p.syscall_action(nr, errno(libc::EPERM));
    }

    // No nested user namespaces (they reopen kernel attack surface and are
    // only partly blocked by `--disable-userns`, which needs a fresh /proc).
    // clone3 passes its flags in memory, so it reports ENOSYS and libc falls
    // back to clone(2), whose flags are visible here.
    for nr in [libc::SYS_unshare, libc::SYS_clone] {
        let skip = p.label();
        p.jeq(nr as u32, Target::Next, Target::Label(skip));
        p.stmt(BPF_LD_W_ABS, offset_arg_low(0));
        p.insns.push(Insn::Jump { code: BPF_JMP_JSET_K, k: libc::CLONE_NEWUSER as u32, jt: Target::Label(deny), jf: Target::Label(allow) });
        p.place(skip);
    }
    p.syscall_action(libc::SYS_clone3, errno(libc::ENOSYS));

    let (connect, bind, listen_accept, inet) = match mode {
        NetworkMode::Offline => (errno(libc::EPERM), errno(libc::EPERM), errno(libc::EPERM), false),
        NetworkMode::Brokered { inet, listen } => (
            RET_USER_NOTIF,
            if listen { RET_USER_NOTIF } else { errno(libc::EPERM) },
            if listen { RET_ALLOW } else { errno(libc::EPERM) },
            inet,
        ),
    };
    p.syscall_action(libc::SYS_connect, connect);
    p.syscall_action(libc::SYS_bind, bind);
    for nr in [libc::SYS_listen, libc::SYS_accept, libc::SYS_accept4] {
        p.syscall_action(nr, listen_accept);
    }

    // socket(domain, type, protocol)
    {
        let skip = p.label();
        let unix = p.label();
        let inet_check = p.label();
        p.jeq(libc::SYS_socket as u32, Target::Next, Target::Label(skip));
        p.stmt(BPF_LD_W_ABS, offset_arg_low(0));
        p.jeq(libc::AF_UNIX as u32, Target::Label(unix), Target::Next);
        if inet {
            p.jeq(libc::AF_INET as u32, Target::Label(inet_check), Target::Next);
            p.jeq(libc::AF_INET6 as u32, Target::Label(inet_check), Target::Next);
        }
        p.ret(errno(libc::EPERM));
        p.place(unix);
        p.stmt(BPF_LD_W_ABS, offset_arg_low(1));
        p.stmt(BPF_ALU_AND_K, SOCK_TYPE_MASK);
        p.jeq(libc::SOCK_DGRAM as u32, Target::Label(deny), Target::Label(allow));
        p.place(inet_check);
        if inet {
            p.stmt(BPF_LD_W_ABS, offset_arg_low(1));
            p.stmt(BPF_ALU_AND_K, SOCK_TYPE_MASK);
            p.jeq(libc::SOCK_STREAM as u32, Target::Label(allow), Target::Label(deny));
        }
        p.place(skip);
    }
    // socketpair(domain, type, protocol, sv): AF_UNIX stream/seqpacket only.
    {
        let skip = p.label();
        p.jeq(libc::SYS_socketpair as u32, Target::Next, Target::Label(skip));
        p.stmt(BPF_LD_W_ABS, offset_arg_low(0));
        p.jeq(libc::AF_UNIX as u32, Target::Next, Target::Label(deny));
        p.stmt(BPF_LD_W_ABS, offset_arg_low(1));
        p.stmt(BPF_ALU_AND_K, SOCK_TYPE_MASK);
        p.jeq(libc::SOCK_DGRAM as u32, Target::Label(deny), Target::Label(allow));
        p.place(skip);
    }

    p.place(allow);
    p.ret(RET_ALLOW);
    p.place(deny);
    p.ret(errno(libc::EPERM));
    p.place(kill);
    p.ret(RET_KILL_PROCESS);
    p.assemble()
}

/// Install the filter on the calling thread. Returns the notification listener
/// when the mode needs one. The caller must already be single-threaded.
pub fn install(mode: NetworkMode) -> io::Result<Option<OwnedFd>> {
    let program = build(mode)?;
    let prog = libc::sock_fprog { len: program.len() as u16, filter: program.as_ptr() as *mut libc::sock_filter };
    sys::set_no_new_privs()?;
    let flags = if mode.needs_listener() { SECCOMP_FILTER_FLAG_NEW_LISTENER } else { 0 };
    let ret = unsafe { libc::syscall(libc::SYS_seccomp, SECCOMP_SET_MODE_FILTER, flags, &prog as *const libc::sock_fprog) };
    if ret < 0 {
        return Err(io::Error::last_os_error());
    }
    if mode.needs_listener() {
        Ok(Some(unsafe { OwnedFd::from_raw_fd(ret as i32) }))
    } else {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn programs_assemble_for_every_mode() {
        for mode in [
            NetworkMode::Offline,
            NetworkMode::Brokered { inet: false, listen: false },
            NetworkMode::Brokered { inet: true, listen: false },
            NetworkMode::Brokered { inet: true, listen: true },
        ] {
            let program = build(mode).unwrap();
            assert!(program.len() > 20 && program.len() < 200, "{mode:?}: {}", program.len());
            assert_eq!(program.last().unwrap().k, RET_KILL_PROCESS);
        }
    }
}
