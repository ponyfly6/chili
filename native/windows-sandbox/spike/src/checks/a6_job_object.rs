//! A6 — Job Object ownership of the process tree (design §5.2, §8.4).
//!
//! Root created suspended → assigned to a Job without BREAKAWAY_OK and with
//! KILL_ON_JOB_CLOSE → resumed. The root starts a long-sleeping grandchild,
//! attempts a CREATE_BREAKAWAY_FROM_JOB grandchild, then exits early (like a
//! shell that returns while its children live on).
//!
//! Required: breakaway refused; the grandchild is a job member after the root
//! exits (active count ≥ 1, so the lease is not released); terminating the job
//! brings the active count to 0 and the grandchild is gone; closing the last job
//! handle (KILL_ON_JOB_CLOSE) also kills a second tree.

use std::time::Duration;

use chili_windows_helper::job_guard::{JobOptions, JobTree};
use chili_windows_helper::win::Handle;
use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION};

use crate::checks::tools::{option_a_token, record};
use crate::report::{CheckResult, Expect, Observed, ProbeRecord, Status, Weight};
use crate::win::harness::Harness;
use crate::win::sid::Sid;

const SYNCHRONIZE: u32 = 0x0010_0000;

fn check(name: &str, ok: bool, detail: String) -> ProbeRecord {
    ProbeRecord::new(name, Expect::Allowed, Weight::Required, if ok { Observed::Allowed } else { Observed::Denied { code: 0 } }).detail(detail)
}

fn open(pid: u32) -> Option<Handle> {
    let handle = unsafe { Handle::from_raw(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid)) };
    handle.is_valid().then_some(handle)
}

fn exited(handle: &Handle, wait: Duration) -> bool {
    unsafe { WaitForSingleObject(handle.raw(), wait.as_millis() as u32) == WAIT_OBJECT_0 }
}

fn parse_pid(detail: &str, key: &str) -> Option<u32> {
    detail.split(';').find_map(|part| part.strip_prefix(&format!("{key}="))).and_then(|pid| pid.parse().ok())
}

pub fn run(harness: &Harness, mut result: CheckResult) -> CheckResult {
    let cap = Sid::random_capability();
    let token = match option_a_token(harness, std::slice::from_ref(&cap)) {
        Ok(token) => token,
        Err(error) => return result.finish_with(Status::Error, format!("CreateRestrictedToken: {error}")),
    };
    let job = match JobTree::create(JobOptions::default(), None) {
        Ok(job) => job,
        Err(error) => return result.finish_with(Status::Error, format!("job: {error}")),
    };
    let run = harness.child_with(Some(&token), &["spawn-tree", "60000"], Some(&job), Duration::from_secs(20));
    record(&mut result, "sandboxed root runs and exits early", Expect::Allowed, Weight::Required, &run);
    let Some(report) = run.report.clone() else {
        return result.finish("root produced no report");
    };
    result.evidence("root_report", report.detail.clone());
    let refused = report.detail.split(';').any(|part| part == "breakaway=refused:5");
    result.probe(check("CREATE_BREAKAWAY_FROM_JOB refused (ERROR_ACCESS_DENIED)", refused, report.detail.clone()));
    // Only a "breakaway=created:<pid>" entry names a process; never parse an error code as a PID.
    let escaped_pid = report.detail.split(';').find_map(|part| part.strip_prefix("breakaway=created:")).and_then(|pid| pid.parse::<u32>().ok());
    if let Some(pid) = escaped_pid {
        // A breakaway process escaped: record and kill it.
        if let Some(handle) = open(pid) {
            unsafe { windows_sys::Win32::System::Threading::TerminateProcess(handle.raw(), 1) };
        }
    }
    let sleeper = parse_pid(&report.detail, "sleeper").and_then(open);
    let active = job.active_processes().unwrap_or(u32::MAX);
    let ids = job.process_ids().unwrap_or_default();
    result.evidence("active_after_root_exit", active);
    result.evidence("job_pids_after_root_exit", ids.clone());
    result.probe(check("grandchild still counted after the root exited (lease must stay held)", active >= 1 && active != u32::MAX, format!("active={active}")));
    if let Some(sleeper) = &sleeper {
        let member = job.contains(sleeper).unwrap_or(false);
        result.probe(check("grandchild is a member of the job", member, String::new()));
        result.probe(check("grandchild is still running before revoke", !exited(sleeper, Duration::from_millis(0)), String::new()));
    } else {
        result.probe(ProbeRecord::new("grandchild is a member of the job", Expect::Allowed, Weight::Required, Observed::Error { message: "cannot open grandchild".into() }));
    }

    let terminated = job.terminate(1).is_ok();
    let empty = job.wait_until_empty(Duration::from_secs(10)).unwrap_or(false);
    result.probe(check("TerminateJobObject empties the job (active = 0)", terminated && empty, format!("terminated={terminated}")));
    if let Some(sleeper) = &sleeper {
        result.probe(check("grandchild is gone after revoke", exited(sleeper, Duration::from_secs(5)), String::new()));
    }

    // KILL_ON_JOB_CLOSE: a second tree, then drop the only job handle.
    let second = match JobTree::create(JobOptions::default(), None) {
        Ok(job) => job,
        Err(error) => return result.finish_with(Status::Error, format!("second job: {error}")),
    };
    let run = harness.child_with(Some(&token), &["spawn-tree", "60000"], Some(&second), Duration::from_secs(20));
    let sleeper = run.report.as_ref().and_then(|report| parse_pid(&report.detail, "sleeper")).and_then(open);
    drop(second);
    match sleeper {
        Some(sleeper) => result.probe(check("closing the last job handle kills the tree (KILL_ON_JOB_CLOSE)", exited(&sleeper, Duration::from_secs(5)), String::new())),
        None => result.probe(ProbeRecord::new("closing the last job handle kills the tree (KILL_ON_JOB_CLOSE)", Expect::Allowed, Weight::Required, Observed::Error { message: "second tree did not report a sleeper".into() })),
    }
    result.evidence("note", "same-user broker escapes (WMI, Task Scheduler, Explorer) are measured separately in A7");
    result.finish("pass: the Job owns the whole tree, refuses breakaway, and only reports empty after every member is gone")
}
