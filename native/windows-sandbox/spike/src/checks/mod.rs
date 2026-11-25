//! The check registry. Each check is independent; on non-Windows hosts every
//! check reports `unknown` so the binary still builds, lists and tests.

use serde_json::{Map, Value};

use crate::report::{CheckResult, Status};
use crate::Options;

#[cfg(windows)]
mod a1_write_token;
#[cfg(windows)]
mod a2_wfp_groups;
#[cfg(windows)]
mod a3_named_pipe_stdio;
#[cfg(windows)]
mod a4_ipc_isolation;
#[cfg(windows)]
mod a5_hardlinks;
#[cfg(windows)]
mod a6_job_object;
#[cfg(windows)]
mod a7_brokers;
#[cfg(windows)]
mod b_sandbox_account;
#[cfg(windows)]
mod w1_wsl_guard;
#[cfg(windows)]
mod tools;

pub struct CheckSpec {
    pub id: &'static str,
    pub title: &'static str,
    pub requires_admin: bool,
}

pub fn all() -> Vec<CheckSpec> {
    vec![
        CheckSpec { id: "A1", title: "write-restricted token + per-lease write SID: zone writable, outside not, reads match the user", requires_admin: false },
        CheckSpec { id: "A2", title: "WFP ALE_USER_ID matching on deny-only slot groups; loopback really filtered", requires_admin: true },
        CheckSpec { id: "A3", title: "named-pipe stdio under the restricted token (libuv / Rust std / Git Bash)", requires_admin: false },
        CheckSpec { id: "A4", title: "AF_UNIX (native Winsock + MSYS) and named-pipe isolation without WFP", requires_admin: false },
        CheckSpec { id: "A5", title: "NTFS hard links share the file ACL: writes through an alias of an outside file", requires_admin: false },
        CheckSpec { id: "A6", title: "Job Object: suspended create, no breakaway, kill-on-close, empty before release", requires_admin: false },
        CheckSpec { id: "A7", title: "same-user brokers (WMI, Task Scheduler, Explorer) as escape routes", requires_admin: false },
        CheckSpec { id: "B", title: "sandbox account (option B) read gaps: DPAPI, Credential Manager, EFS, OpenSSH key ACLs", requires_admin: true },
        CheckSpec { id: "W1", title: "WSL launch guard: wsl.exe / System32 bash.exe / wslhost.exe cannot start from the tree", requires_admin: false },
    ]
}

fn title_of(id: &str) -> (&'static str, bool) {
    all().into_iter().find(|spec| spec.id == id).map(|spec| (spec.title, spec.requires_admin)).unwrap_or(("unknown check", false))
}

#[cfg(not(windows))]
pub fn run(id: &str, _options: &Options) -> CheckResult {
    let (title, admin) = title_of(id);
    CheckResult::new(id, title, admin).finish_with(Status::Unknown, "not running on Windows; nothing was verified")
}

#[cfg(windows)]
pub fn run(id: &str, options: &Options) -> CheckResult {
    let (title, admin) = title_of(id);
    let result = CheckResult::new(id, title, admin);
    let harness = match crate::win::harness::Harness::new(options.clone()) {
        Ok(harness) => harness,
        Err(error) => return result.finish_with(Status::Error, format!("harness setup failed: {error}")),
    };
    if admin && !harness.elevated {
        return result.finish_with(Status::Unknown, "requires an elevated (Administrator) run; see README");
    }
    let mut result = result;
    if let Some(error) = &harness.desktop_error {
        result.evidence("private_desktop_error", error.clone());
    }
    match id {
        "A1" => a1_write_token::run(&harness, result),
        "A2" => a2_wfp_groups::run(&harness, result),
        "A3" => a3_named_pipe_stdio::run(&harness, result),
        "A4" => a4_ipc_isolation::run(&harness, result),
        "A5" => a5_hardlinks::run(&harness, result),
        "A6" => a6_job_object::run(&harness, result),
        "A7" => a7_brokers::run(&harness, result),
        "B" => b_sandbox_account::run(&harness, result),
        "W1" => w1_wsl_guard::run(&harness, result),
        _ => result.finish_with(Status::Error, "no such check"),
    }
}

#[cfg(not(windows))]
pub fn environment() -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("os".into(), Value::from(std::env::consts::OS));
    map.insert("arch".into(), Value::from(std::env::consts::ARCH));
    map.insert("windows".into(), Value::from(false));
    map
}

#[cfg(windows)]
pub fn environment() -> Map<String, Value> {
    tools::environment()
}
