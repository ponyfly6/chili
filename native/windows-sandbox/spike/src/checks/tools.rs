//! Helpers shared by the checks: environment facts, tool lookup, token presets.

use std::path::{Path, PathBuf};

use chili_windows_helper::win::{from_wide, wide, Handle, WinResult};
use serde_json::{Map, Value};
use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};

use crate::report::{CheckResult, Expect, ProbeRecord, Weight};
use crate::win::harness::{ChildRun, Harness};
use crate::win::sid::Sid;
use crate::win::token::{self, RestrictSpec};

pub fn registry_sz(key: &str, name: &str) -> Option<String> {
    let key = wide(key);
    let name = wide(name);
    let mut buffer = vec![0u16; 512];
    let mut size = (buffer.len() * 2) as u32;
    let status = unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, key.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buffer.as_mut_ptr() as *mut core::ffi::c_void, &mut size)
    };
    (status == 0).then(|| from_wide(&buffer))
}

fn registry_dword(key: &str, name: &str) -> Option<u32> {
    let key = wide(key);
    let name = wide(name);
    let mut value = 0u32;
    let mut size = 4u32;
    let status = unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, key.as_ptr(), name.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), &mut value as *mut u32 as *mut core::ffi::c_void, &mut size)
    };
    (status == 0).then_some(value)
}

pub fn environment() -> Map<String, Value> {
    const NT: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let mut map = Map::new();
    map.insert("windows".into(), Value::from(true));
    map.insert("arch".into(), Value::from(std::env::consts::ARCH));
    map.insert("product".into(), Value::from(registry_sz(NT, "ProductName")));
    map.insert("display_version".into(), Value::from(registry_sz(NT, "DisplayVersion")));
    map.insert("build".into(), Value::from(registry_sz(NT, "CurrentBuildNumber")));
    map.insert("ubr".into(), Value::from(registry_dword(NT, "UBR")));
    map.insert("github_actions".into(), Value::from(std::env::var("GITHUB_ACTIONS").is_ok()));
    if let Ok(token) = token::current_token() {
        map.insert("elevated".into(), Value::from(token::elevated(token.raw()).ok()));
        map.insert("integrity_rid".into(), Value::from(token::integrity_rid(token.raw()).ok()));
        if let Ok(user) = token::user(token.raw()) {
            map.insert("user_sid".into(), Value::from(user.text()));
        }
        if let Ok(groups) = token::groups(token.raw()) {
            let list: Vec<Value> = groups
                .iter()
                .map(|group| {
                    serde_json::json!({
                        "sid": group.sid.text(),
                        "enabled": group.enabled(),
                        "deny_only": group.deny_only(),
                        "logon": group.logon(),
                        "attributes": group.attributes,
                    })
                })
                .collect();
            map.insert("token_groups".into(), Value::from(list));
        }
    }
    map.insert("git_bash".into(), Value::from(git_bash().map(|path| path.display().to_string())));
    map.insert("node".into(), Value::from(find_on_path("node.exe").map(|path| path.display().to_string())));
    map.insert("openssh".into(), Value::from(openssh_dir().map(|path| path.display().to_string())));
    map.insert("wsl_exe".into(), Value::from(system32().join("wsl.exe").exists()));
    map
}

pub fn system32() -> PathBuf {
    PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into())).join("System32")
}

pub fn find_on_path(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|paths| std::env::split_paths(&paths).map(|dir| dir.join(name)).find(|candidate| candidate.is_file()))
}

/// Git for Windows' `bin\bash.exe` (never System32\bash.exe, which is WSL).
pub fn git_bash() -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    for key in [r"SOFTWARE\GitForWindows", r"SOFTWARE\WOW6432Node\GitForWindows"] {
        if let Some(root) = registry_sz(key, "InstallPath") {
            roots.push(PathBuf::from(root));
        }
    }
    for var in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Ok(value) = std::env::var(var) {
            roots.push(PathBuf::from(value).join("Git"));
        }
    }
    roots.into_iter().map(|root| root.join("bin").join("bash.exe")).find(|candidate| candidate.is_file())
}

/// `<git root>\usr\bin`, where MSYS tools such as ssh-agent live.
pub fn msys_bin() -> Option<PathBuf> {
    git_bash().and_then(|bash| bash.parent()?.parent().map(|root| root.join("usr").join("bin"))).filter(|dir| dir.is_dir())
}

pub fn openssh_dir() -> Option<PathBuf> {
    let dir = system32().join("OpenSSH");
    dir.join("ssh-keygen.exe").is_file().then_some(dir)
}

/// The option A token: write-restricted, restricting SIDs = caps…, logon, Everyone.
pub fn option_a_token(harness: &Harness, capabilities: &[Sid]) -> WinResult<Handle> {
    token::create_restricted(harness.token.raw(), &token::option_a_spec(capabilities, &harness.logon, &harness.everyone))
}

pub fn token_from(harness: &Harness, spec: &RestrictSpec) -> WinResult<Handle> {
    token::create_restricted(harness.token.raw(), spec)
}

/// Record a probe from a child run.
pub fn record(result: &mut CheckResult, name: &str, expect: Expect, weight: Weight, run: &ChildRun) {
    result.probe(ProbeRecord::new(name, expect, weight, run.observed()).detail(run.detail()));
}

pub fn text(path: &Path) -> String {
    path.display().to_string()
}
