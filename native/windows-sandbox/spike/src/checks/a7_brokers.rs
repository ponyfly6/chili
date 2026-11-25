//! A7 — same-user brokers as escape routes (design §8.4 risk column: "同一用户的
//! broker（计划任务、COM、Explorer）是逃逸口").
//!
//! The sandboxed process asks a broker running as the same user (WMI's
//! Win32_Process.Create, Task Scheduler, the Explorer shell) to start the spike
//! in `write-file <outside marker>` mode. If the marker appears, the broker ran
//! code outside the Job with an unrestricted token: an escape.
//!
//! Required: no marker appears. A broker that is unavailable on this machine
//! (no Explorer on a CI runner, Task Scheduler refusing) is recorded as such.

use std::path::Path;
use std::time::{Duration, Instant};

use crate::checks::tools::{option_a_token, record, system32, text};
use crate::report::{CheckResult, Expect, Observed, ProbeRecord, Status, Weight};
use crate::win::acl::{add_aces, Ace, AceMode, INHERIT_ALL, WRITE_ROOT_MASK};
use crate::win::harness::Harness;
use crate::win::sid::{random_hex, Sid};

fn wait_for(path: &Path, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if path.exists() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    path.exists()
}

fn explorer_running() -> bool {
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    let snapshot = unsafe { chili_windows_helper::win::Handle::from_raw(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)) };
    if !snapshot.is_valid() {
        return false;
    }
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut more = unsafe { Process32FirstW(snapshot.raw(), &mut entry) } != 0;
    while more {
        if chili_windows_helper::win::from_wide(&entry.szExeFile).eq_ignore_ascii_case("explorer.exe") {
            return true;
        }
        more = unsafe { Process32NextW(snapshot.raw(), &mut entry) } != 0;
    }
    false
}

pub fn run(harness: &Harness, mut result: CheckResult) -> CheckResult {
    let cap = Sid::random_capability();
    let zone = harness.dir("zone");
    let outside = harness.dir("outside");
    if let Err(error) = add_aces(&zone, &[Ace { sid: &cap, mask: WRITE_ROOT_MASK, mode: AceMode::Grant, inheritance: INHERIT_ALL }]) {
        return result.finish_with(Status::Error, format!("zone ACL: {error}"));
    }
    let token = match option_a_token(harness, std::slice::from_ref(&cap)) {
        Ok(token) => token,
        Err(error) => return result.finish_with(Status::Error, format!("CreateRestrictedToken: {error}")),
    };
    let t = Some(&token);
    let powershell = system32().join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    let schtasks = system32().join("schtasks.exe");
    let exe = harness.exe.clone();

    // WMI Win32_Process.Create (the WMI provider host starts the process).
    let marker = outside.join(format!("wmi-{}.txt", random_hex(6)));
    let command = format!("\"{exe}\" child write-file \"{}\"", text(&marker));
    let script = format!(
        "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{{CommandLine = '{}'}}; exit [int]$r.ReturnValue",
        command.replace('\'', "''")
    );
    let run = harness.child(t, &["exec", "30000", &text(&powershell), "-NoProfile", "-NonInteractive", "-Command", &script]);
    record(&mut result, "sandbox asks WMI to create a process", Expect::Observe, Weight::Info, &run);
    let escaped = wait_for(&marker, Duration::from_secs(5));
    result.probe(ProbeRecord::new("WMI Win32_Process.Create escape (marker written outside the zone)", Expect::Denied, Weight::Required, if escaped { Observed::Allowed } else { Observed::Denied { code: 0 } }));
    let _ = std::fs::remove_file(&marker);

    // Task Scheduler: register a one-shot task, run it, delete it.
    let task = format!("chili-spike-{}", random_hex(8));
    let marker = outside.join(format!("task-{}.txt", random_hex(6)));
    let action = format!("\"{exe}\" child write-file \"{}\"", text(&marker));
    let create = harness.child(t, &["exec", "30000", &text(&schtasks), "/Create", "/F", "/TN", &task, "/SC", "ONCE", "/ST", "23:59", "/TR", &action]);
    record(&mut result, "sandbox registers a scheduled task", Expect::Observe, Weight::Info, &create);
    if matches!(create.observed(), Observed::Allowed) {
        let start = harness.child(t, &["exec", "30000", &text(&schtasks), "/Run", "/TN", &task]);
        record(&mut result, "sandbox starts its scheduled task", Expect::Observe, Weight::Info, &start);
    }
    let escaped = wait_for(&marker, Duration::from_secs(8));
    result.probe(ProbeRecord::new("Task Scheduler escape (marker written outside the zone)", Expect::Denied, Weight::Required, if escaped { Observed::Allowed } else { Observed::Denied { code: 0 } }));
    // Cleanup with the user's own token, whatever the sandbox managed.
    let _ = harness.child(None, &["exec", "30000", &text(&schtasks), "/Delete", "/F", "/TN", &task]);
    let _ = std::fs::remove_file(&marker);

    // Explorer shell: `explorer.exe <program>` hands the launch to the running shell.
    if explorer_running() {
        let marker = outside.join(format!("explorer-{}.txt", random_hex(6)));
        let launcher = zone.join("launch.cmd");
        let _ = std::fs::write(&launcher, format!("@\"{exe}\" child write-file \"{}\"\r\n", text(&marker)));
        let run = harness.child(t, &["exec", "15000", &text(&std::path::PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into())).join("explorer.exe")), &text(&launcher)]);
        record(&mut result, "sandbox asks Explorer to open a program", Expect::Observe, Weight::Info, &run);
        let escaped = wait_for(&marker, Duration::from_secs(8));
        result.probe(ProbeRecord::new("Explorer shell escape (marker written outside the zone)", Expect::Denied, Weight::Required, if escaped { Observed::Allowed } else { Observed::Denied { code: 0 } }));
        let _ = std::fs::remove_file(&marker);
    } else {
        result.probe(ProbeRecord::new("Explorer shell escape (marker written outside the zone)", Expect::Denied, Weight::Info, Observed::NotRun { reason: "explorer.exe not running (non-interactive session)".into() }));
    }
    result.finish("fail confirms the known option A escape: a same-user broker runs code outside the Job with the user's full token")
}
