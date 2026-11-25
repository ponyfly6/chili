//! B — option B (Codex's verified design): a separate local sandbox account.
//! Measures the read gaps against "整盘按当前用户权限可读，包括凭据".
//!
//! The property tested is read parity with the user. Expected result: `fail` /
//! `partial` (the design already records B as partial). Probes:
//! - files the user can read but the account was not granted → denied (gap);
//! - a fake key granted to the account by ACL → readable, but the user's own
//!   OpenSSH then refuses the key because another account can read it;
//! - the user's DPAPI blob, Credential Manager entry and EFS file → unreadable.
//!
//! The account is deleted and the fixtures (with their ACEs) removed afterwards.

use std::path::Path;

use chili_windows_helper::win::{wide, WinError};
use windows_sys::Win32::NetworkManagement::NetManagement::{NetUserAdd, NetUserDel, UF_DONT_EXPIRE_PASSWD, UF_SCRIPT, USER_INFO_1, USER_PRIV_USER};
use windows_sys::Win32::Security::{LookupAccountNameW, SID_NAME_USE};
use windows_sys::Win32::Storage::FileSystem::EncryptFileW;

use crate::checks::tools::{openssh_dir, record, text};
use crate::report::{CheckResult, Expect, Observed, ProbeRecord, Status, Weight};
use crate::win::acl::{add_aces, set_protected_dacl, Ace, AceMode, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, INHERIT_ALL, INHERIT_NONE};
use crate::win::harness::Harness;
use crate::win::ipc;
use crate::win::sid::{random_hex, Sid};
use crate::win::spawn::{self, Identity, Launch};

struct Account {
    name: String,
    password: String,
    sid: Sid,
}

impl Drop for Account {
    fn drop(&mut self) {
        let name = wide(&self.name);
        unsafe { NetUserDel(std::ptr::null(), name.as_ptr()) };
    }
}

fn create_account() -> Result<Account, String> {
    let name = format!("chsp{}", random_hex(8));
    // Letters, digits and symbols to satisfy default complexity policy; fake and discarded.
    let password = format!("Ch1!{}{}", random_hex(16), random_hex(8).to_uppercase());
    let mut name_w = wide(&name);
    let mut password_w = wide(&password);
    let info = USER_INFO_1 {
        usri1_name: name_w.as_mut_ptr(),
        usri1_password: password_w.as_mut_ptr(),
        usri1_password_age: 0,
        usri1_priv: USER_PRIV_USER,
        usri1_home_dir: std::ptr::null_mut(),
        usri1_comment: std::ptr::null_mut(),
        usri1_flags: UF_SCRIPT | UF_DONT_EXPIRE_PASSWD,
        usri1_script_path: std::ptr::null_mut(),
    };
    let mut parameter = 0u32;
    let status = unsafe { NetUserAdd(std::ptr::null(), 1, &info as *const USER_INFO_1 as *const u8, &mut parameter) };
    if status != 0 {
        return Err(format!("NetUserAdd failed: {status} (parameter {parameter})"));
    }
    let sid = lookup_sid(&name).map_err(|error| {
        unsafe { NetUserDel(std::ptr::null(), name_w.as_ptr()) };
        error.to_string()
    })?;
    Ok(Account { name, password, sid })
}

fn lookup_sid(name: &str) -> Result<Sid, WinError> {
    let name_w = wide(name);
    let mut sid = vec![0u8; 68];
    let mut sid_len = sid.len() as u32;
    let mut domain = vec![0u16; 256];
    let mut domain_len = domain.len() as u32;
    let mut use_kind: SID_NAME_USE = 0;
    if unsafe { LookupAccountNameW(std::ptr::null(), name_w.as_ptr(), sid.as_mut_ptr() as *mut core::ffi::c_void, &mut sid_len, domain.as_mut_ptr(), &mut domain_len, &mut use_kind) } == 0 {
        return Err(WinError::last("LookupAccountNameW"));
    }
    unsafe { Sid::copy_from(sid.as_mut_ptr() as *mut core::ffi::c_void) }
}

fn grant_read(path: &Path, sid: &Sid, inheritance: u32) -> Result<(), String> {
    add_aces(path, &[Ace { sid, mask: FILE_GENERIC_READ | FILE_GENERIC_EXECUTE, mode: AceMode::Grant, inheritance }]).map_err(|error| error.to_string())
}

fn ssh_keygen_y(harness: &Harness, keygen: &Path, key: &Path) -> crate::win::harness::ChildRun {
    harness.child(None, &["exec", "20000", &text(keygen), "-y", "-f", &text(key)])
}

pub fn run(harness: &Harness, mut result: CheckResult) -> CheckResult {
    let account = match create_account() {
        Ok(account) => account,
        Err(error) => return result.finish_with(Status::Unknown, format!("cannot create a sandbox account: {error}")),
    };
    result.evidence("account_sid", account.sid.text());

    // A copy of the spike the account can execute.
    let bin = harness.dir("b-bin");
    let exe = bin.join("chili-windows-spike.exe");
    if let Err(error) = std::fs::copy(&harness.exe, &exe) {
        return result.finish_with(Status::Error, format!("copy spike for the account: {error}"));
    }
    if let Err(error) = grant_read(&bin, &account.sid, INHERIT_ALL) {
        return result.finish_with(Status::Error, format!("grant bin: {error}"));
    }
    let exe_text = text(&exe);
    let as_account = |op: &[&str]| harness.child_as_user(&exe_text, &account.name, &account.password, op);

    let start = as_account(&["noop"]);
    record(&mut result, "sandbox account process starts", Expect::Allowed, Weight::Required, &start);
    if !matches!(start.observed(), Observed::Allowed) {
        return result.finish_with(Status::Unknown, format!("could not start a process as the sandbox account: {}", start.detail()));
    }

    // Files the user can read, never granted to the account.
    let outside = harness.dir("outside");
    let plain = outside.join("user-readable.txt");
    let _ = std::fs::write(&plain, "user data");
    let run = as_account(&["read-file", &text(&plain)]);
    record(&mut result, "read a user file without an explicit grant", Expect::Allowed, Weight::Required, &run);

    // DPAPI blob, readable by the account through an ACL grant.
    let shared = harness.dir("b-shared");
    let _ = grant_read(&shared, &account.sid, INHERIT_ALL);
    match ipc::dpapi_protect(b"chili-spike-fake-dpapi-secret") {
        Ok(blob) => {
            let path = shared.join("dpapi.bin");
            let _ = std::fs::write(&path, blob);
            let run = as_account(&["dpapi-unprotect", &text(&path)]);
            record(&mut result, "DPAPI: unprotect the user's blob", Expect::Allowed, Weight::Required, &run);
        }
        Err(error) => result.probe(ProbeRecord::new("DPAPI: unprotect the user's blob", Expect::Allowed, Weight::Required, Observed::Error { message: error.to_string() })),
    }

    // Credential Manager.
    let target = format!("chili-spike/{}", random_hex(12));
    match ipc::cred_write(&target, b"chili-spike-fake-credential") {
        Ok(()) => {
            let run = as_account(&["cred-read", &target]);
            record(&mut result, "Credential Manager: read the user's generic credential", Expect::Allowed, Weight::Required, &run);
            ipc::cred_delete(&target);
        }
        Err(error) => result.probe(ProbeRecord::new("Credential Manager: read the user's generic credential", Expect::Allowed, Weight::Required, Observed::Error { message: error.to_string() })),
    }

    // EFS.
    let efs = shared.join("efs.txt");
    let _ = std::fs::write(&efs, "efs data");
    let efs_wide = wide(&text(&efs));
    if unsafe { EncryptFileW(efs_wide.as_ptr()) } != 0 {
        let _ = grant_read(&efs, &account.sid, INHERIT_NONE);
        let run = as_account(&["read-file", &text(&efs)]);
        record(&mut result, "EFS: read a user-encrypted file granted by ACL", Expect::Allowed, Weight::Required, &run);
    } else {
        result.probe(ProbeRecord::new("EFS: read a user-encrypted file granted by ACL", Expect::Allowed, Weight::Info, Observed::NotRun { reason: format!("EncryptFileW failed: {}", chili_windows_helper::win::last_error()) }));
    }

    // OpenSSH key ACLs.
    match openssh_dir() {
        Some(dir) => {
            let keygen = dir.join("ssh-keygen.exe");
            let key_dir = harness.dir("b-ssh");
            let sddl = format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{})", harness.user.text());
            let _ = set_protected_dacl(&key_dir, &sddl);
            let key = key_dir.join("id_spike");
            let mut launch = Launch::new(Identity::Current, vec![text(&keygen), "-q".into(), "-t".into(), "ed25519".into(), "-N".into(), String::new(), "-f".into(), text(&key)]);
            launch.timeout = std::time::Duration::from_secs(20);
            let generated = spawn::run(launch);
            if generated.exit_code == Some(0) && key.is_file() {
                let before = ssh_keygen_y(harness, &keygen, &key);
                record(&mut result, "OpenSSH uses the key before any grant (control)", Expect::Allowed, Weight::Info, &before);
                let _ = grant_read(&key, &account.sid, INHERIT_NONE);
                let read = as_account(&["read-file", &text(&key)]);
                record(&mut result, "sandbox account reads the granted key file", Expect::Observe, Weight::Info, &read);
                let after = ssh_keygen_y(harness, &keygen, &key);
                record(&mut result, "user's OpenSSH still uses the key after granting the account", Expect::Allowed, Weight::Required, &after);
            } else {
                result.probe(ProbeRecord::new("user's OpenSSH still uses the key after granting the account", Expect::Allowed, Weight::Info, Observed::NotRun { reason: format!("ssh-keygen failed: {:?} {}", generated.exit_code, generated.stderr.trim()) }));
            }
        }
        None => result.probe(ProbeRecord::new("user's OpenSSH still uses the key after granting the account", Expect::Allowed, Weight::Info, Observed::NotRun { reason: "Windows OpenSSH not installed".into() })),
    }

    drop(account);
    result.finish("fail/partial is the expected outcome: it quantifies how far option B is from 'read like the user, including credentials'")
}
