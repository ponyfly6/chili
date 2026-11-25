//! A3 — does stdio through named pipes break under the option A token?
//!
//! DSH (`sandbox-windows-acl/README.md`, "Piped stdio capture is impossible for
//! confined grandchildren") observed EPERM: libuv's pipes are named pipes with the
//! default pipe security (creator owner / SYSTEM / Administrators full, Everyone
//! read), and opening the client end for write needs a restricting SID that the
//! default DACL never grants. Rust std pipes are named pipes too. Anonymous
//! pipes (CreatePipe) are expected to work.
//!
//! Required (the property option A needs): Bun/Node/Rust-style piped child
//! processes work inside the sandbox. A variant tries TokenOwner = logon SID,
//! which would make the "creator owner" ACE of new pipes match a restricting SID.

use crate::checks::tools::{find_on_path, git_bash, option_a_token, record, token_from};
use crate::report::{CheckResult, Expect, Observed, ProbeRecord, Status, Weight};
use crate::win::harness::Harness;
use crate::win::sid::Sid;
use crate::win::token;

pub fn run(harness: &Harness, mut result: CheckResult) -> CheckResult {
    let cap = Sid::random_capability();
    let token = match option_a_token(harness, std::slice::from_ref(&cap)) {
        Ok(token) => token,
        Err(error) => return result.finish_with(Status::Error, format!("CreateRestrictedToken: {error}")),
    };
    let t = Some(&token);
    let start = harness.child(t, &["noop"]);
    record(&mut result, "restricted child starts (anonymous-pipe stdio from the parent)", Expect::Allowed, Weight::Required, &start);
    if !matches!(start.observed(), Observed::Allowed) {
        return result.finish("the option A token could not start a process");
    }

    let anon = harness.child(t, &["anon-pipe-spawn"]);
    record(&mut result, "grandchild with CreatePipe stdio", Expect::Allowed, Weight::Required, &anon);
    let own = harness.child(t, &["named-pipe-selftest"]);
    record(&mut result, "open client end of own default-SD named pipe (libuv / Rust std pattern)", Expect::Allowed, Weight::Required, &own);
    let grandchild = harness.child(t, &["named-pipe-grandchild"]);
    record(&mut result, "grandchild opens a default-SD named pipe created inside the sandbox", Expect::Allowed, Weight::Required, &grandchild);
    let std_piped = harness.child(t, &["std-piped-spawn"]);
    record(&mut result, "Rust std Command with piped stdio", Expect::Allowed, Weight::Required, &std_piped);

    match find_on_path("node.exe") {
        Some(node) => {
            let script = "const r=require('child_process').spawnSync(process.execPath,['-e','process.stdout.write(\"piped-ok\")'],{encoding:'utf8'});if(r.error){console.error(String(r.error));process.exit(3)}process.stdout.write(r.stdout)";
            let node_text = node.display().to_string();
            let run = harness.child(t, &["exec", "20000", &node_text, "-e", script]);
            let piped = run.report.as_ref().is_some_and(|report| report.ok && report.detail.contains("piped-ok"));
            let mut probe = ProbeRecord::new(
                "node child_process.spawnSync with piped stdio (libuv named pipes)",
                Expect::Allowed,
                Weight::Required,
                if piped { Observed::Allowed } else { run.observed_or_denied() },
            );
            probe.detail = Some(run.detail());
            result.probe(probe);
        }
        None => result.probe(ProbeRecord::new("node child_process.spawnSync with piped stdio (libuv named pipes)", Expect::Allowed, Weight::Required, Observed::NotRun { reason: "node.exe not on PATH".into() })),
    }

    match git_bash() {
        Some(bash) => {
            let bash_text = bash.display().to_string();
            let run = harness.child(t, &["exec", "30000", &bash_text, "--noprofile", "--norc", "-c", "echo pipe-$(echo sub) | cat; printf 'x\\n' | tr x y"]);
            let ok = run.report.as_ref().is_some_and(|report| report.ok && report.detail.contains("pipe-sub") && report.detail.contains('y'));
            let mut probe = ProbeRecord::new(
                "Git Bash pipeline and command substitution (MSYS pipes)",
                Expect::Allowed,
                Weight::Required,
                if ok { Observed::Allowed } else { run.observed_or_denied() },
            );
            probe.detail = Some(run.detail());
            result.probe(probe);
        }
        None => result.probe(ProbeRecord::new("Git Bash pipeline and command substitution (MSYS pipes)", Expect::Allowed, Weight::Required, Observed::NotRun { reason: "Git for Windows not found".into() })),
    }

    // Mitigation variant: token owner = logon SID (present in both the normal and the restricting list).
    let mut spec = token::option_a_spec(&[cap], &harness.logon, &harness.everyone);
    spec.owner = Some(harness.logon.clone());
    match token_from(harness, &spec) {
        Ok(variant) => {
            let run = harness.child(Some(&variant), &["named-pipe-grandchild"]);
            record(&mut result, "variant TokenOwner=logon SID: grandchild opens default-SD pipe", Expect::Observe, Weight::Info, &run);
            let run = harness.child(Some(&variant), &["std-piped-spawn"]);
            record(&mut result, "variant TokenOwner=logon SID: Rust std piped stdio", Expect::Observe, Weight::Info, &run);
        }
        Err(error) => result.probe(ProbeRecord::new("variant TokenOwner=logon SID", Expect::Observe, Weight::Info, Observed::Error { message: error.to_string() })),
    }

    result.finish("fail reproduces DSH's EPERM: piped stdio inside the sandbox is broken, which breaks Bun/Node tooling; see the TokenOwner variant for a candidate fix")
}

trait ObservedOrDenied {
    fn observed_or_denied(&self) -> Observed;
}

impl ObservedOrDenied for crate::win::harness::ChildRun {
    /// A tool that ran but did not complete its pipe work counts against the property
    /// (denied), not as a harness error; a child that never reported stays an error.
    fn observed_or_denied(&self) -> Observed {
        match (&self.report, self.observed()) {
            (Some(report), _) => Observed::Denied { code: report.code.unwrap_or(0) },
            (None, other) => other,
        }
    }
}
