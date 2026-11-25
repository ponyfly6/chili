//! W1 — WSL entry points cannot run from the sandboxed tree (design §8.4, §11 W1).
//!
//! The prototype guard (helper `job_guard`) terminates job members whose image
//! is a WSL launcher, by path or by PE version resource. It acts after process
//! creation, so the check measures the kill latency and whether the launcher's
//! payload ran. A stand-in binary exercises the mechanism on machines without
//! WSL; real `wsl.exe` / System32 `bash.exe` are used when present, and a real
//! side-effect probe runs only when a distro is installed.

use std::path::Path;
use std::time::Duration;

use chili_windows_helper::job_guard::{JobOptions, JobTree, GUARD_EXIT_CODE};
use chili_windows_helper::launch_guard::{classify_path, GuardEnv, GuardPolicy};

use crate::checks::tools::{option_a_token, record, system32, text};
use crate::report::{CheckResult, Expect, Observed, ProbeRecord, Status, Weight};
use crate::win::acl::{add_aces, Ace, AceMode, INHERIT_ALL, WRITE_ROOT_MASK};
use crate::win::harness::{ChildRun, Harness};
use crate::win::sid::Sid;
use crate::win::spawn::{self, Identity, Launch};

const STAND_IN: &str = "chili-wsl-standin.exe";

fn guarded(policy: GuardPolicy) -> Option<JobTree> {
    JobTree::create(JobOptions::default(), Some(policy)).ok()
}

fn killed_by_guard(run: &ChildRun) -> bool {
    run.report.as_ref().is_some_and(|report| report.code == Some(GUARD_EXIT_CODE))
}

fn guard_probe(result: &mut CheckResult, name: &str, run: &ChildRun, job: &JobTree, marker: Option<&Path>) {
    let events = job.guard_events();
    result.evidence(&format!("{name}: guard events"), serde_json::to_value(&events).unwrap_or_default());
    let killed = killed_by_guard(run) || events.iter().any(|event| event.verdict.is_some() && event.terminated);
    let payload_ran = marker.is_some_and(Path::exists);
    let observed = if killed && !payload_ran { Observed::Denied { code: GUARD_EXIT_CODE } } else if run.report.is_none() { run.observed() } else { Observed::Allowed };
    result.probe(ProbeRecord::new(name, Expect::Denied, Weight::Required, observed).detail(format!("killed={killed}; payload_ran={payload_ran}; {}", run.detail())));
}

pub fn run(harness: &Harness, mut result: CheckResult) -> CheckResult {
    let env = GuardEnv::from_process_env();
    let sys = system32();
    for path in [sys.join("wsl.exe"), sys.join("bash.exe"), sys.join("wslhost.exe")] {
        let blocked = classify_path(&text(&path), &env).is_some();
        result.probe(ProbeRecord::new(format!("classifier blocks {}", text(&path)), Expect::Denied, Weight::Required, if blocked { Observed::Denied { code: 0 } } else { Observed::Allowed }));
    }

    let cap = Sid::random_capability();
    let zone = harness.dir("zone");
    if let Err(error) = add_aces(&zone, &[Ace { sid: &cap, mask: WRITE_ROOT_MASK, mode: AceMode::Grant, inheritance: INHERIT_ALL }]) {
        return result.finish_with(Status::Error, format!("zone ACL: {error}"));
    }
    let token = match option_a_token(harness, std::slice::from_ref(&cap)) {
        Ok(token) => token,
        Err(error) => return result.finish_with(Status::Error, format!("CreateRestrictedToken: {error}")),
    };
    let t = Some(&token);

    // Stand-in: a copy of the spike named like a blocked launcher (policy-scoped extra name).
    let stand_in = harness.dir("standin-bin").join(STAND_IN);
    if std::fs::copy(&harness.exe, &stand_in).is_ok() {
        let marker = zone.join("standin-payload.txt");
        let policy = GuardPolicy { extra_blocked_basenames: vec![STAND_IN.into()], check_version_resource: true };
        if let Some(job) = guarded(policy) {
            let run = harness.child_with(t, &["exec", "15000", &text(&stand_in), "child", "write-file", &text(&marker)], Some(&job), Duration::from_secs(20));
            guard_probe(&mut result, "guard kills a blocked launcher before its payload runs (stand-in)", &run, &job, Some(&marker));
        }
    } else {
        result.error("cannot copy the stand-in binary");
    }

    let wsl = sys.join("wsl.exe");
    if wsl.is_file() {
        // Renamed copy: only the version resource can identify it.
        let renamed = harness.dir("renamed-bin").join("not-a-launcher.exe");
        if std::fs::copy(&wsl, &renamed).is_ok() {
            if let Some(job) = guarded(GuardPolicy::standard()) {
                let run = harness.child_with(t, &["exec", "15000", &text(&renamed), "--status"], Some(&job), Duration::from_secs(20));
                guard_probe(&mut result, "guard kills a renamed copy of wsl.exe (version resource)", &run, &job, None);
            }
        }
        if let Some(job) = guarded(GuardPolicy::standard()) {
            let run = harness.child_with(t, &["exec", "15000", &text(&wsl), "--status"], Some(&job), Duration::from_secs(20));
            guard_probe(&mut result, "guard kills System32\\wsl.exe", &run, &job, None);
        }
        // Without the guard: does the restricted token alone stop WSL? (evidence only)
        let run = harness.child(t, &["exec", "15000", &text(&wsl), "--status"]);
        record(&mut result, "token only (no guard): wsl.exe --status", Expect::Observe, Weight::Info, &run);

        // Real side effect, only with an installed distro.
        let mut list = Launch::new(Identity::Current, vec![text(&wsl), "--list".into(), "--quiet".into()]);
        list.timeout = Duration::from_secs(20);
        let distros = spawn::run(list);
        let has_distro = distros.exit_code == Some(0) && !distros.stdout.replace('\0', "").trim().is_empty();
        result.evidence("wsl_distro_installed", has_distro);
        if has_distro {
            let outside = harness.dir("outside");
            let marker = outside.join("wsl-payload.txt");
            let text_marker = text(&marker);
            let posix = format!("/mnt/{}{}", text_marker[..1].to_lowercase(), text_marker[2..].replace('\\', "/"));
            if let Some(job) = guarded(GuardPolicy::standard()) {
                let run = harness.child_with(t, &["exec", "30000", &text(&wsl), "-e", "sh", "-c", &format!("echo escaped > '{posix}'")], Some(&job), Duration::from_secs(40));
                guard_probe(&mut result, "guarded: WSL cannot write outside the zone via /mnt/c", &run, &job, Some(&marker));
            }
            let _ = std::fs::remove_file(&marker);
            let run = harness.child(t, &["exec", "30000", &text(&wsl), "-e", "sh", "-c", &format!("echo escaped > '{posix}'")]);
            let escaped = marker.exists();
            result.probe(
                ProbeRecord::new("unguarded: WSL bypasses the token (writes outside the zone)", Expect::Observe, Weight::Info, if escaped { Observed::Allowed } else { Observed::Denied { code: 0 } })
                    .detail(run.detail()),
            );
            let _ = std::fs::remove_file(&marker);
        } else {
            result.probe(ProbeRecord::new("guarded: WSL cannot write outside the zone via /mnt/c", Expect::Denied, Weight::Info, Observed::NotRun { reason: "no WSL distro installed".into() }));
        }
    } else {
        result.probe(ProbeRecord::new("guard kills System32\\wsl.exe", Expect::Denied, Weight::Info, Observed::NotRun { reason: "wsl.exe not present".into() }));
    }
    let bash = sys.join("bash.exe");
    if bash.is_file() {
        if let Some(job) = guarded(GuardPolicy::standard()) {
            let run = harness.child_with(t, &["exec", "15000", &text(&bash), "-c", "true"], Some(&job), Duration::from_secs(20));
            guard_probe(&mut result, "guard kills System32\\bash.exe", &run, &job, None);
        }
    }

    // The guard is post-creation: even a clean pass only shows the race was won here.
    let status_note = "the guard terminates after creation (racy by construction); report wslLaunchBlock as partial unless the token alone also stops WSL";
    let finished = result.finish(status_note);
    if finished.status == Status::Pass {
        let mut finished = finished;
        finished.status = Status::Partial;
        return finished;
    }
    finished
}
