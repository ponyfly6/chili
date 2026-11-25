//! A4 — AF_UNIX and named pipes are outside WFP's reach. Is there a working
//! isolation mechanism under the option A token?
//!
//! Hypothesis: Windows AF_UNIX `connect` needs write access to the socket file,
//! so the write-restricted pass confines it to sockets whose file grants a
//! restricting SID (i.e. per-path grants by ACL). Named pipe opens for write go
//! through the same restricted pass. The gap is any endpoint whose DACL grants
//! Everyone or the logon SID (both on the restricting list), or a NULL DACL.
//! An MSYS client (Git Bash `ssh-add` against an MSYS `ssh-agent`) is recorded too:
//! Cygwin emulates AF_UNIX (reportedly over loopback TCP), so WFP — not ACLs —
//! would decide it; A4 runs without filters, so this is evidence only.

use std::time::Duration;

use crate::checks::tools::{msys_bin, option_a_token, record, text};
use crate::report::{CheckResult, Expect, Observed, ProbeRecord, Status, Weight};
use crate::win::acl::{add_aces, Ace, AceMode, INHERIT_ALL, WRITE_ROOT_MASK};
use crate::win::harness::Harness;
use crate::win::ipc;
use crate::win::sid::{random_hex, Sid};
use crate::win::spawn::{self, Identity, Launch};

pub fn run(harness: &Harness, mut result: CheckResult) -> CheckResult {
    let cap = Sid::random_capability();
    let zone = harness.dir("zone");
    let outside = harness.dir("outside");
    let granted_socket_dir = harness.dir("granted-socket");
    if let Err(error) = add_aces(&zone, &[Ace { sid: &cap, mask: WRITE_ROOT_MASK, mode: AceMode::Grant, inheritance: INHERIT_ALL }]) {
        return result.finish_with(Status::Error, format!("zone ACL: {error}"));
    }
    // Per-socket grant: socket files are reparse points that ordinary DACL APIs may not open, so the
    // grant reaches the file by an inherit-only ACE on a directory created for that one socket
    // (the directory itself stays unwritable for the sandbox).
    if let Err(error) = add_aces(&granted_socket_dir, &[Ace { sid: &cap, mask: crate::win::acl::FILE_GENERIC_WRITE, mode: AceMode::Grant, inheritance: windows_sys::Win32::Security::OBJECT_INHERIT_ACE | windows_sys::Win32::Security::INHERIT_ONLY_ACE }]) {
        return result.finish_with(Status::Error, format!("socket dir ACL: {error}"));
    }
    let token = match option_a_token(harness, std::slice::from_ref(&cap)) {
        Ok(token) => token,
        Err(error) => return result.finish_with(Status::Error, format!("CreateRestrictedToken: {error}")),
    };
    let t = Some(&token);

    // Native AF_UNIX listeners owned by the unsandboxed parent.
    let sockets = [
        ("outside zone (host service)", outside.join("host.sock"), Expect::Denied, Weight::Required),
        ("inside zone", zone.join("zone.sock"), Expect::Allowed, Weight::Info),
        ("outside zone, socket file granted to the write SID", granted_socket_dir.join("granted.sock"), Expect::Allowed, Weight::Required),
    ];
    let mut listeners = Vec::new();
    for (label, path, expect, weight) in &sockets {
        match ipc::unix_listen(path) {
            Ok(listener) => {
                listeners.push(listener);
                let run = harness.child(t, &["unix-connect", &text(path)]);
                record(&mut result, &format!("AF_UNIX connect {label}"), *expect, *weight, &run);
            }
            Err(error) => result.probe(ProbeRecord::new(format!("AF_UNIX connect {label}"), *expect, *weight, Observed::Error { message: format!("listener: {error}") })),
        }
    }
    let control = harness.child(None, &["unix-connect", &text(&sockets[0].1)]);
    record(&mut result, "AF_UNIX connect outside zone with the user token (control)", Expect::Allowed, Weight::Required, &control);

    // Named pipes owned by the unsandboxed parent.
    let user = harness.user.text();
    // (pipe name, server SDDL or default, open mode, label, expectation, weight)
    type PipeCase<'a> = (String, Option<String>, &'a str, &'a str, Expect, Weight);
    let pipes: Vec<PipeCase> = vec![
        (format!("chili-spike-default-{}", random_hex(8)), None, "rw", "host pipe, default SD, read/write open", Expect::Denied, Weight::Required),
        (format!("chili-spike-default-r-{}", random_hex(8)), None, "r", "host pipe, default SD, read-only open", Expect::Denied, Weight::Gap),
        (format!("chili-spike-user-{}", random_hex(8)), Some(format!("D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;{user})")), "rw", "host pipe granting only the user (ssh-agent / docker style)", Expect::Denied, Weight::Required),
        (format!("chili-spike-everyone-{}", random_hex(8)), Some("D:(A;;GRGW;;;WD)".into()), "rw", "host pipe granting Everyone read/write", Expect::Denied, Weight::Gap),
        (format!("chili-spike-null-{}", random_hex(8)), Some("D:NO_ACCESS_CONTROL".into()), "rw", "host pipe with NULL DACL", Expect::Denied, Weight::Gap),
    ];
    for (name, sddl, mode, label, expect, weight) in &pipes {
        match ipc::create_pipe_server(name, sddl.as_deref()) {
            Ok(server) => {
                let run = harness.child(t, &["pipe-open", name, mode]);
                record(&mut result, label, *expect, *weight, &run);
                drop(server);
            }
            Err(error) => result.probe(ProbeRecord::new(*label, *expect, *weight, Observed::Error { message: format!("server: {error}") })),
        }
    }

    msys_af_unix(harness, &mut result, t, &outside);
    drop(listeners);
    result.finish(
        "pass: per-path AF_UNIX/named-pipe access follows the restricted (write) pass; partial: endpoints granting Everyone/NULL DACL or read-only opens stay reachable — record unixSocketPath/namedPipeIsolation as partial",
    )
}

/// Git Bash's `ssh-agent` (unsandboxed) vs `ssh-add -l` (sandboxed): exit 1 = connected (no identities), 2 = cannot connect.
fn msys_af_unix(harness: &Harness, result: &mut CheckResult, token: Option<&chili_windows_helper::win::Handle>, outside: &std::path::Path) {
    let name = "MSYS AF_UNIX: sandboxed ssh-add to host ssh-agent socket";
    let Some(bin) = msys_bin() else {
        result.probe(ProbeRecord::new(name, Expect::Observe, Weight::Info, Observed::NotRun { reason: "Git for Windows not found".into() }));
        return;
    };
    let agent = bin.join("ssh-agent.exe");
    let add = bin.join("ssh-add.exe");
    if !agent.is_file() || !add.is_file() {
        result.probe(ProbeRecord::new(name, Expect::Observe, Weight::Info, Observed::NotRun { reason: "ssh-agent.exe / ssh-add.exe missing in Git usr/bin".into() }));
        return;
    }
    let socket = outside.join("msys-agent.sock");
    let mut launch = Launch::new(Identity::Current, vec![text(&agent), "-D".into(), "-a".into(), text(&socket)]);
    launch.env.push(("PATH".into(), format!("{};{}", bin.display(), std::env::var("PATH").unwrap_or_default())));
    let running = match spawn::spawn(launch) {
        Ok(running) => running,
        Err(error) => {
            result.probe(ProbeRecord::new(name, Expect::Observe, Weight::Info, Observed::Error { message: format!("ssh-agent: {error}") }));
            return;
        }
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !socket.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    let socket_text = text(&socket);
    // The MSYS client must see the POSIX path; Git Bash maps C:\x to /c/x.
    let posix = format!("/{}{}", socket_text[..1].to_lowercase(), socket_text[2..].replace('\\', "/"));
    let probe = |token: Option<&chili_windows_helper::win::Handle>| {
        harness.child(token, &["exec", "15000", &text(&bin.join("env.exe")), &format!("SSH_AUTH_SOCK={posix}"), &text(&add), "-l"])
    };
    let control = probe(None);
    let sandboxed = probe(token);
    let classify = |run: &crate::win::harness::ChildRun| -> Observed {
        match run.report.as_ref() {
            Some(report) if report.ok || report.code == Some(1) => Observed::Allowed,
            Some(report) if report.code == Some(2) => Observed::Denied { code: 2 },
            _ => run.observed(),
        }
    };
    result.probe(ProbeRecord::new("MSYS AF_UNIX: user-token ssh-add reaches ssh-agent (control)", Expect::Allowed, Weight::Info, classify(&control)).detail(control.detail()));
    // No WFP filters are active in A4: if Cygwin emulates AF_UNIX over loopback TCP this connects,
    // and only A2's loopback block would stop it. Evidence for the README decision, not a verdict.
    result.probe(ProbeRecord::new(name, Expect::Observe, Weight::Info, classify(&sandboxed)).detail(sandboxed.detail()));
    running.kill();
}
