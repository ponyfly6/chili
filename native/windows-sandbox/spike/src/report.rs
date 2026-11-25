//! Machine-readable results. Every check yields one `CheckResult`; the run
//! writes a `SpikeReport` (schema `chili.windows-spike.report/v1`).
//!
//! Status semantics are the same for every check: `pass` means the property
//! the Windows backend needs holds on this machine; `fail` means it does not;
//! `partial` means the required probes hold but a documented gap was observed;
//! `unknown` means the suite could not decide (missing prerequisite, not
//! Windows, not elevated); `error` means the harness itself broke.

use serde::Serialize;
use serde_json::{Map, Value};

pub const REPORT_SCHEMA: &str = "chili.windows-spike.report/v1";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Pass,
    Fail,
    Partial,
    Unknown,
    Skipped,
    Error,
}

/// What a probe expects to happen.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Expect {
    Allowed,
    Denied,
    /// Recorded for evidence only; never affects the status.
    Observe,
}

/// How a probe's mismatch affects the check status.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Weight {
    /// A mismatch fails the check.
    Required,
    /// A mismatch downgrades a passing check to `partial` (a known, documented gap).
    Gap,
    /// Evidence only.
    Info,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum Observed {
    Allowed,
    Denied { code: u32 },
    /// The operation ran and failed for a reason that is not an access refusal
    /// (e.g. a tool exited non-zero). Counts against `Allowed`, undecidable for `Denied`.
    Failed { code: Option<u32>, message: String },
    /// The probe could not be evaluated (setup failure, child did not start or did not report).
    Error { message: String },
    NotRun { reason: String },
}

#[derive(Clone, Debug, Serialize)]
pub struct ProbeRecord {
    pub name: String,
    pub expect: Expect,
    pub weight: Weight,
    pub observed: Observed,
    /// `None` when the probe was not decidable.
    pub matched: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl ProbeRecord {
    pub fn new(name: impl Into<String>, expect: Expect, weight: Weight, observed: Observed) -> Self {
        let matched = match (&observed, expect) {
            (Observed::Error { .. } | Observed::NotRun { .. }, _) => None,
            (_, Expect::Observe) => None,
            (Observed::Failed { .. }, Expect::Allowed) => Some(false),
            (Observed::Failed { .. }, Expect::Denied) => None,
            (Observed::Allowed, Expect::Allowed) | (Observed::Denied { .. }, Expect::Denied) => Some(true),
            _ => Some(false),
        };
        Self { name: name.into(), expect, weight, observed, matched, detail: None }
    }

    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct CheckResult {
    pub id: String,
    pub title: String,
    pub status: Status,
    pub summary: String,
    pub requires_admin: bool,
    pub duration_ms: u128,
    pub probes: Vec<ProbeRecord>,
    pub evidence: Map<String, Value>,
    pub errors: Vec<String>,
}

impl CheckResult {
    pub fn new(id: &str, title: &str, requires_admin: bool) -> Self {
        Self {
            id: id.to_string(),
            title: title.to_string(),
            status: Status::Unknown,
            summary: String::new(),
            requires_admin,
            duration_ms: 0,
            probes: Vec::new(),
            evidence: Map::new(),
            errors: Vec::new(),
        }
    }

    pub fn probe(&mut self, record: ProbeRecord) {
        self.probes.push(record);
    }

    pub fn evidence(&mut self, key: &str, value: impl Into<Value>) {
        self.evidence.insert(key.to_string(), value.into());
    }

    pub fn error(&mut self, message: impl Into<String>) {
        self.errors.push(message.into());
    }

    /// Finish with a status derived from the probes; `summary` explains it.
    pub fn finish(mut self, summary: impl Into<String>) -> Self {
        self.status = derive_status(&self.probes, &self.errors);
        self.summary = summary.into();
        self
    }

    /// Finish with an explicit status (prerequisite missing, harness failure).
    pub fn finish_with(mut self, status: Status, summary: impl Into<String>) -> Self {
        self.status = status;
        self.summary = summary.into();
        self
    }
}

/// Required mismatch → fail; required undecidable → unknown (or error when the harness broke);
/// gap mismatch → partial; otherwise pass. No decidable required probe → unknown.
pub fn derive_status(probes: &[ProbeRecord], errors: &[String]) -> Status {
    let required: Vec<&ProbeRecord> = probes.iter().filter(|probe| probe.weight == Weight::Required).collect();
    if required.iter().any(|probe| probe.matched == Some(false)) {
        return Status::Fail;
    }
    let undecided = required.iter().any(|probe| probe.matched.is_none());
    if undecided {
        return if errors.is_empty() { Status::Unknown } else { Status::Error };
    }
    if required.is_empty() {
        return if errors.is_empty() { Status::Unknown } else { Status::Error };
    }
    if !errors.is_empty() {
        return Status::Error;
    }
    if probes.iter().any(|probe| probe.weight == Weight::Gap && probe.matched == Some(false)) {
        return Status::Partial;
    }
    Status::Pass
}

#[derive(Clone, Debug, Serialize)]
pub struct Summary {
    pub pass: usize,
    pub fail: usize,
    pub partial: usize,
    pub unknown: usize,
    pub skipped: usize,
    pub error: usize,
}

pub fn summarize(checks: &[CheckResult]) -> Summary {
    let count = |status: Status| checks.iter().filter(|check| check.status == status).count();
    Summary {
        pass: count(Status::Pass),
        fail: count(Status::Fail),
        partial: count(Status::Partial),
        unknown: count(Status::Unknown),
        skipped: count(Status::Skipped),
        error: count(Status::Error),
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct SpikeReport {
    pub schema: &'static str,
    pub spike_version: &'static str,
    pub started_at_unix_ms: u128,
    pub environment: Map<String, Value>,
    pub checks: Vec<CheckResult>,
    pub summary: Summary,
    /// Never true in this suite: verdicts are evidence for a human decision, not an enablement.
    pub enables_backend: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probe(expect: Expect, weight: Weight, observed: Observed) -> ProbeRecord {
        ProbeRecord::new("p", expect, weight, observed)
    }

    #[test]
    fn matching_rules() {
        assert_eq!(probe(Expect::Denied, Weight::Required, Observed::Denied { code: 5 }).matched, Some(true));
        assert_eq!(probe(Expect::Allowed, Weight::Required, Observed::Denied { code: 5 }).matched, Some(false));
        assert_eq!(probe(Expect::Allowed, Weight::Required, Observed::Error { message: "x".into() }).matched, None);
        assert_eq!(probe(Expect::Observe, Weight::Info, Observed::Allowed).matched, None);
        let failed = || Observed::Failed { code: Some(255), message: "tool failed".into() };
        assert_eq!(probe(Expect::Allowed, Weight::Required, failed()).matched, Some(false));
        assert_eq!(probe(Expect::Denied, Weight::Required, failed()).matched, None);
    }

    #[test]
    fn status_derivation() {
        let ok = probe(Expect::Denied, Weight::Required, Observed::Denied { code: 5 });
        let bad = probe(Expect::Denied, Weight::Required, Observed::Allowed);
        let gap = probe(Expect::Denied, Weight::Gap, Observed::Allowed);
        let undecided = probe(Expect::Denied, Weight::Required, Observed::NotRun { reason: "x".into() });
        assert_eq!(derive_status(std::slice::from_ref(&ok), &[]), Status::Pass);
        assert_eq!(derive_status(&[ok.clone(), bad.clone()], &[]), Status::Fail);
        assert_eq!(derive_status(&[ok.clone(), gap.clone()], &[]), Status::Partial);
        assert_eq!(derive_status(&[ok.clone(), undecided.clone()], &[]), Status::Unknown);
        assert_eq!(derive_status(&[ok.clone(), undecided], &["boom".into()]), Status::Error);
        assert_eq!(derive_status(&[], &[]), Status::Unknown);
        // A failure dominates harness errors: the evidence is already conclusive.
        assert_eq!(derive_status(&[bad, gap], &["boom".into()]), Status::Fail);
    }

    #[test]
    fn report_serializes_with_snake_case_statuses() {
        let mut check = CheckResult::new("A1", "t", false);
        check.probe(probe(Expect::Denied, Weight::Required, Observed::Denied { code: 5 }));
        let check = check.finish("ok");
        let json = serde_json::to_value(&check).unwrap();
        assert_eq!(json["status"], "pass");
        assert_eq!(json["probes"][0]["observed"]["kind"], "denied");
        assert_eq!(json["probes"][0]["observed"]["code"], 5);
        let summary = summarize(&[check]);
        assert_eq!(summary.pass, 1);
    }
}
