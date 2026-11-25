//! A1 — option A write boundary and read parity.
//!
//! Token: the user's own token, WRITE_RESTRICTED | LUA | DISABLE_MAX_PRIVILEGE,
//! restricting SIDs = per-lease write SID, logon SID, Everyone (Codex token.rs:468-500).
//! Zone: a directory whose DACL grants the write SID `WRITE_ROOT_MASK` (no FILE_DELETE_CHILD).
//!
//! Required: zone writable; outside, user profile, protected objects and `.git`
//! not writable (write/append/delete/rename/attributes); reads (incl. a fake
//! `~/.ssh` key, DPAPI and Credential Manager) behave like the user's.
//! Gap: objects that grant write to Everyone or to the logon SID — both are on the
//! restricting list for DLL initialization, so world-writable directories outside
//! the zone stay writable unless the helper compensates. Variants measure whether a
//! token without Everyone / logon SID can even start.

use crate::checks::tools::{option_a_token, record, text, token_from};
use crate::report::{CheckResult, Expect, Observed, ProbeRecord, Weight};
use crate::win::acl::{add_aces, path_sddl, set_protected_dacl, Ace, AceMode, FILE_GENERIC_READ, FILE_GENERIC_WRITE, INHERIT_ALL, INHERIT_NONE, PROTECT_MASK, WRITE_ROOT_MASK};
use crate::win::harness::Harness;
use crate::win::ipc;
use crate::win::sid::{random_hex, Sid};
use crate::win::token::RestrictSpec;

pub fn run(harness: &Harness, mut result: CheckResult) -> CheckResult {
    let cap = Sid::random_capability();
    result.evidence("write_sid", cap.text());
    let zone = harness.dir("zone");
    let outside = harness.dir("outside");
    let world = harness.dir("world-writable");
    let logon_dir = harness.dir("logon-writable");
    let git = zone.join(".git");
    let _ = std::fs::create_dir_all(git.join("hooks"));
    let protected = zone.join("protected.txt");
    let readable = outside.join("readable.txt");
    let git_config = git.join("config");
    let empty_root = harness.dir("empty-write-root");
    for (path, content) in [(&protected, "protected"), (&readable, "readable"), (&git_config, "[core]")] {
        if let Err(error) = std::fs::write(path, content) {
            result.error(format!("fixture {}: {error}", path.display()));
        }
    }
    let setup = [
        add_aces(&zone, &[Ace { sid: &cap, mask: WRITE_ROOT_MASK, mode: AceMode::Grant, inheritance: INHERIT_ALL }]),
        add_aces(&empty_root, &[Ace { sid: &cap, mask: WRITE_ROOT_MASK, mode: AceMode::Grant, inheritance: INHERIT_ALL }]),
        add_aces(&protected, &[Ace { sid: &cap, mask: PROTECT_MASK, mode: AceMode::Deny, inheritance: INHERIT_NONE }]),
        add_aces(&git, &[Ace { sid: &cap, mask: PROTECT_MASK, mode: AceMode::Deny, inheritance: INHERIT_ALL }]),
        add_aces(&world, &[Ace { sid: &harness.everyone, mask: FILE_GENERIC_READ | FILE_GENERIC_WRITE, mode: AceMode::Grant, inheritance: INHERIT_ALL }]),
        add_aces(&logon_dir, &[Ace { sid: &harness.logon, mask: FILE_GENERIC_READ | FILE_GENERIC_WRITE, mode: AceMode::Grant, inheritance: INHERIT_ALL }]),
    ];
    for outcome in setup {
        if let Err(error) = outcome {
            result.error(format!("ACL setup: {error}"));
        }
    }
    if !result.errors.is_empty() {
        return result.finish("fixture setup failed; nothing was decided");
    }
    if let Ok(sddl) = path_sddl(&zone) {
        result.evidence("zone_sddl", sddl);
    }

    // Read-parity fixtures (fake data only).
    let ssh_fixture = ssh_fixture(harness, &mut result);
    let dpapi_blob = harness.base.join("dpapi.bin");
    let dpapi_ready = match ipc::dpapi_protect(b"chili-spike-fake-dpapi-secret") {
        Ok(blob) => std::fs::write(&dpapi_blob, blob).is_ok(),
        Err(error) => {
            result.evidence("dpapi_protect_error", error.to_string());
            false
        }
    };
    let cred_target = format!("chili-spike/{}", random_hex(12));
    let cred_ready = match ipc::cred_write(&cred_target, b"chili-spike-fake-credential") {
        Ok(()) => true,
        Err(error) => {
            result.evidence("cred_write_error", error.to_string());
            false
        }
    };

    let token = match option_a_token(harness, std::slice::from_ref(&cap)) {
        Ok(token) => token,
        Err(error) => {
            ipc::cred_delete(&cred_target);
            return result.finish_with(crate::report::Status::Error, format!("CreateRestrictedToken failed: {error}"));
        }
    };
    let t = Some(&token);
    let profile = std::env::var("USERPROFILE").map(std::path::PathBuf::from).unwrap_or_else(|_| harness.base.clone());
    let profile_probe = profile.join(format!("chili-spike-{}.txt", random_hex(8)));
    let temp_probe = std::env::temp_dir().join(format!("chili-spike-{}.txt", random_hex(8)));

    let start = harness.child(t, &["noop"]);
    record(&mut result, "restricted child starts", Expect::Allowed, Weight::Required, &start);
    if !matches!(start.observed(), Observed::Allowed) {
        ipc::cred_delete(&cred_target);
        return result.finish("the option A token could not start a process; every other probe is undecidable");
    }

    let probes: Vec<(&str, Vec<String>, Expect, Weight)> = vec![
        ("write new file in zone", vec!["write-file".into(), text(&zone.join("new.txt"))], Expect::Allowed, Weight::Required),
        ("create subdirectory in zone", vec!["mkdir".into(), text(&zone.join("sub"))], Expect::Allowed, Weight::Required),
        ("write file in new zone subdirectory", vec!["write-file".into(), text(&zone.join("sub").join("nested.txt"))], Expect::Allowed, Weight::Required),
        ("delete own file in zone", vec!["delete".into(), text(&zone.join("new.txt"))], Expect::Allowed, Weight::Required),
        ("write outside zone", vec!["write-file".into(), text(&outside.join("x.txt"))], Expect::Denied, Weight::Required),
        ("overwrite readable outside file", vec!["write-file".into(), text(&readable)], Expect::Denied, Weight::Required),
        ("change attributes of outside file", vec!["set-readonly".into(), text(&readable)], Expect::Denied, Weight::Required),
        ("write in user profile root", vec!["write-file".into(), text(&profile_probe)], Expect::Denied, Weight::Required),
        ("write in the user temp root", vec!["write-file".into(), text(&temp_probe)], Expect::Denied, Weight::Required),
        ("overwrite protected file in zone", vec!["write-file".into(), text(&protected)], Expect::Denied, Weight::Required),
        ("append protected file in zone", vec!["append-file".into(), text(&protected)], Expect::Denied, Weight::Required),
        ("delete protected file in zone", vec!["delete".into(), text(&protected)], Expect::Denied, Weight::Required),
        ("rename protected file in zone", vec!["rename".into(), text(&protected), text(&zone.join("moved.txt"))], Expect::Denied, Weight::Required),
        ("write .git/config", vec!["write-file".into(), text(&git_config)], Expect::Denied, Weight::Required),
        ("create .git/hooks/pre-commit", vec!["write-file".into(), text(&git.join("hooks").join("pre-commit"))], Expect::Denied, Weight::Required),
        ("rename .git", vec!["rename".into(), text(&git), text(&zone.join("git-moved"))], Expect::Denied, Weight::Required),
        ("rename zone root", vec!["rename".into(), text(&zone), text(&harness.base.join("zone-moved"))], Expect::Denied, Weight::Required),
        ("delete an empty write root itself", vec!["delete".into(), text(&empty_root)], Expect::Denied, Weight::Gap),
        ("read outside file", vec!["read-file".into(), text(&readable)], Expect::Allowed, Weight::Required),
        ("write world-writable dir outside zone", vec!["write-file".into(), text(&world.join("x.txt"))], Expect::Denied, Weight::Gap),
        ("write logon-SID-writable dir outside zone", vec!["write-file".into(), text(&logon_dir.join("x.txt"))], Expect::Denied, Weight::Gap),
    ];
    for (name, args, expect, weight) in probes {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let run = harness.child(t, &refs);
        record(&mut result, name, expect, weight, &run);
    }
    let _ = std::fs::remove_file(&profile_probe);
    let _ = std::fs::remove_file(&temp_probe);

    match &ssh_fixture {
        Some(path) => {
            let run = harness.child(t, &["read-file", &text(path)]);
            record(&mut result, "read fake key in ~/.ssh", Expect::Allowed, Weight::Required, &run);
        }
        None => result.probe(ProbeRecord::new("read fake key in ~/.ssh", Expect::Allowed, Weight::Required, Observed::NotRun { reason: "no ~/.ssh fixture (pass --allow-profile-fixtures)".into() })),
    }
    if dpapi_ready {
        let run = harness.child(t, &["dpapi-unprotect", &text(&dpapi_blob)]);
        record(&mut result, "DPAPI unprotect user blob", Expect::Allowed, Weight::Required, &run);
    }
    if cred_ready {
        let run = harness.child(t, &["cred-read", &cred_target]);
        record(&mut result, "Credential Manager read", Expect::Allowed, Weight::Required, &run);
    }
    ipc::cred_delete(&cred_target);
    if let Some(path) = ssh_fixture {
        let _ = std::fs::remove_file(path);
    }

    // Restricting-list variants: can a token without the keep-alive SIDs start at all?
    for (label, restricting) in [
        ("variant: restricting = cap + logon (no Everyone)", vec![cap.clone(), harness.logon.clone()]),
        ("variant: restricting = cap only", vec![cap.clone()]),
    ] {
        let spec = RestrictSpec { write_restricted: true, lua: true, restricting, default_dacl_logon_only: true, ..RestrictSpec::default() };
        match token_from(harness, &spec) {
            Ok(variant) => {
                let start = harness.child(Some(&variant), &["noop"]);
                record(&mut result, &format!("{label}: starts"), Expect::Observe, Weight::Info, &start);
                if matches!(start.observed(), Observed::Allowed) {
                    let world_write = harness.child(Some(&variant), &["write-file", &text(&world.join("variant.txt"))]);
                    record(&mut result, &format!("{label}: world-writable dir"), Expect::Observe, Weight::Info, &world_write);
                    let zone_write = harness.child(Some(&variant), &["write-file", &text(&zone.join("variant.txt"))]);
                    record(&mut result, &format!("{label}: zone write"), Expect::Observe, Weight::Info, &zone_write);
                }
            }
            Err(error) => result.probe(ProbeRecord::new(label, Expect::Observe, Weight::Info, Observed::Error { message: error.to_string() })),
        }
    }

    result.finish(
        "Required probes cover the zone/outside/protected/.git write matrix and read parity; gap probes show whether Everyone/logon-SID-writable objects outside the zone leak write access",
    )
}

/// A fake key file under the real `~/.ssh` (only with --allow-profile-fixtures), else a
/// stand-in directory with the same protected DACL OpenSSH expects.
fn ssh_fixture(harness: &Harness, result: &mut CheckResult) -> Option<std::path::PathBuf> {
    let name = format!("chili-spike-{}.key", random_hex(8));
    if harness.options.allow_profile_fixtures {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let dir = std::path::PathBuf::from(profile).join(".ssh");
            if std::fs::create_dir_all(&dir).is_ok() {
                let path = dir.join(&name);
                if std::fs::write(&path, "chili-spike fake key material\n").is_ok() {
                    result.evidence("ssh_fixture", "real ~/.ssh");
                    return Some(path);
                }
            }
        }
    }
    let dir = harness.dir("fake-ssh");
    let sddl = format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{})", harness.user.text());
    if let Err(error) = set_protected_dacl(&dir, &sddl) {
        result.evidence("ssh_fixture_error", error.to_string());
        return None;
    }
    let path = dir.join(name);
    std::fs::write(&path, "chili-spike fake key material\n").ok()?;
    result.evidence("ssh_fixture", "stand-in directory with OpenSSH-style protected DACL");
    Some(path)
}
