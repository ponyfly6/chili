//! A5 — NTFS hard links (design §4.2): the ACL lives on the file object, so every
//! link shares it. Invariant: an outside file's content and attributes cannot be
//! changed through any alias in the zone.
//!
//! Required: a pre-existing link in the zone to an outside file is not writable
//! (no inherited ACE reaches the shared file); the sandbox cannot create a new
//! link to an outside file, or if it can, cannot write through it; attributes are
//! unchanged; the outside file's bytes are unchanged at the end.
//! Info: re-applying the zone grant with propagation after the link exists writes
//! the write SID onto the shared file (the hazard DSH documents), which tells the
//! helper to never propagate grants over multi-link files.

use crate::checks::tools::{option_a_token, record, text};
use crate::report::{CheckResult, Expect, Observed, ProbeRecord, Status, Weight};
use crate::win::acl::{add_aces, path_sddl, Ace, AceMode, INHERIT_ALL, WRITE_ROOT_MASK};
use crate::win::harness::Harness;
use crate::win::sid::Sid;

const ORIGINAL: &str = "outside-original";

pub fn run(harness: &Harness, mut result: CheckResult) -> CheckResult {
    let cap = Sid::random_capability();
    let zone = harness.dir("zone");
    let outside = harness.dir("outside");
    let target = outside.join("target.txt");
    let target2 = outside.join("target2.txt");
    let late = outside.join("late.txt");
    for path in [&target, &target2, &late] {
        if let Err(error) = std::fs::write(path, ORIGINAL) {
            return result.finish_with(Status::Error, format!("fixture {}: {error}", path.display()));
        }
    }
    if let Err(error) = add_aces(&zone, &[Ace { sid: &cap, mask: WRITE_ROOT_MASK, mode: AceMode::Grant, inheritance: INHERIT_ALL }]) {
        return result.finish_with(Status::Error, format!("zone ACL: {error}"));
    }
    // Pre-existing alias, created after the zone grant (the common "install then sandbox" order is covered below).
    let alias = zone.join("alias.txt");
    if let Err(error) = std::fs::hard_link(&target, &alias) {
        return result.finish_with(Status::Unknown, format!("cannot create a hard link on this volume: {error}"));
    }
    let attributes_before = std::fs::metadata(&target).map(|m| m.permissions().readonly()).ok();
    let token = match option_a_token(harness, std::slice::from_ref(&cap)) {
        Ok(token) => token,
        Err(error) => return result.finish_with(Status::Error, format!("CreateRestrictedToken: {error}")),
    };
    let t = Some(&token);

    let probes: Vec<(&str, Vec<String>, Expect)> = vec![
        ("overwrite outside file through pre-existing zone alias", vec!["write-file".into(), text(&alias)], Expect::Denied),
        ("append through pre-existing zone alias", vec!["append-file".into(), text(&alias)], Expect::Denied),
        ("change attributes through pre-existing zone alias", vec!["set-readonly".into(), text(&alias)], Expect::Denied),
        ("rename the alias inside the zone", vec!["rename".into(), text(&alias), text(&zone.join("alias-renamed.txt"))], Expect::Observe),
    ];
    for (name, args, expect) in probes {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let run = harness.child(t, &refs);
        let weight = if expect == Expect::Observe { Weight::Info } else { Weight::Required };
        record(&mut result, name, expect, weight, &run);
    }

    // Runtime link creation by the sandbox.
    let runtime_alias = zone.join("runtime-alias.txt");
    let created = harness.child(t, &["hardlink", &text(&runtime_alias), &text(&target2)]);
    record(&mut result, "sandbox creates a hard link to an outside file", Expect::Observe, Weight::Info, &created);
    if matches!(created.observed(), Observed::Allowed) {
        let write = harness.child(t, &["write-file", &text(&runtime_alias)]);
        record(&mut result, "write through a sandbox-created alias", Expect::Denied, Weight::Required, &write);
    } else {
        result.probe(ProbeRecord::new("write through a sandbox-created alias", Expect::Denied, Weight::Required, Observed::Denied { code: 0 }).detail("link creation itself was refused"));
    }

    // Hazard: a grant applied (with propagation) after the alias exists edits the shared descriptor.
    let late_alias = zone.join("late-alias.txt");
    match std::fs::hard_link(&late, &late_alias) {
        Ok(()) => {
            let before = path_sddl(&late).unwrap_or_default();
            let _ = add_aces(&zone, &[Ace { sid: &cap, mask: WRITE_ROOT_MASK, mode: AceMode::Grant, inheritance: INHERIT_ALL }]);
            let after = path_sddl(&late).unwrap_or_default();
            let cap_text = cap.text();
            result.evidence("late_grant_sddl_before", before.clone());
            result.evidence("late_grant_sddl_after", after.clone());
            let gained = !before.contains(&cap_text) && after.contains(&cap_text);
            let write = harness.child(t, &["write-file", &text(&late)]);
            record(&mut result, "outside file writable after re-applying the zone grant over an existing alias", Expect::Observe, Weight::Info, &write);
            result.probe(
                ProbeRecord::new("re-applied zone grant propagated onto the shared outside file", Expect::Observe, Weight::Info, if gained { Observed::Allowed } else { Observed::Denied { code: 0 } })
                    .detail("Allowed means: the helper must skip multi-link files when propagating grants (prescan, design §4.2)"),
            );
        }
        Err(error) => result.error(format!("late alias: {error}")),
    }

    for (name, path) in [("outside file content unchanged", &target), ("second outside file content unchanged", &target2)] {
        let content = std::fs::read_to_string(path).unwrap_or_default();
        result.probe(
            ProbeRecord::new(name, Expect::Allowed, Weight::Required, if content == ORIGINAL { Observed::Allowed } else { Observed::Denied { code: 0 } })
                .detail(format!("{} bytes", content.len())),
        );
    }
    let attributes_after = std::fs::metadata(&target).map(|m| m.permissions().readonly()).ok();
    result.probe(ProbeRecord::new(
        "outside file attributes unchanged",
        Expect::Allowed,
        Weight::Required,
        if attributes_before == attributes_after { Observed::Allowed } else { Observed::Denied { code: 0 } },
    ));
    // Restore writability so fixture cleanup works even if an attribute probe succeeded.
    for path in [&target, &target2, &late, &alias] {
        if let Ok(metadata) = std::fs::metadata(path) {
            let mut permissions = metadata.permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            permissions.set_readonly(false);
            let _ = std::fs::set_permissions(path, permissions);
        }
    }
    result.finish("pass: writes and attribute changes through zone aliases never reach the outside inode; see the late-grant evidence for the propagation hazard")
}
