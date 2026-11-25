//! The one-line JSON a `child <op>` invocation prints, and how the parent reads it.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChildReport {
    pub op: String,
    pub ok: bool,
    /// Win32 / Winsock error code when `ok` is false.
    pub code: Option<u32>,
    pub detail: String,
}

pub const CHILD_PREFIX: &str = "CHILI-SPIKE-CHILD ";

impl ChildReport {
    pub fn ok(op: &str, detail: impl Into<String>) -> Self {
        Self { op: op.into(), ok: true, code: None, detail: detail.into() }
    }

    pub fn failed(op: &str, code: Option<u32>, detail: impl Into<String>) -> Self {
        Self { op: op.into(), ok: false, code, detail: detail.into() }
    }

    pub fn line(&self) -> String {
        format!("{CHILD_PREFIX}{}", serde_json::to_string(self).unwrap_or_else(|_| "{}".into()))
    }

    /// The last prefixed line wins; tools the child ran may print anything before it.
    pub fn parse(stdout: &str) -> Option<Self> {
        stdout
            .lines()
            .rev()
            .find_map(|line| line.trim().strip_prefix(CHILD_PREFIX.trim_end()))
            .and_then(|json| serde_json::from_str(json.trim()).ok())
    }
}

/// Error codes that mean "the OS refused" rather than "the probe is broken".
pub fn is_denial_code(code: u32) -> bool {
    matches!(
        code,
        5        // ERROR_ACCESS_DENIED
        | 19     // ERROR_WRITE_PROTECT
        | 32     // ERROR_SHARING_VIOLATION (locked by the boundary's own handle)
        | 1314   // ERROR_PRIVILEGE_NOT_HELD
        | 1307   // ERROR_INVALID_OWNER
        | 10013  // WSAEACCES (WFP block)
        | 10060  // WSAETIMEDOUT (silently dropped)
        | 10061  // WSAECONNREFUSED (no listener reachable)
        | 10065  // WSAEHOSTUNREACH
        | 1168   // ERROR_NOT_FOUND (credential not visible to this identity)
        | 0x8009_0005 // NTE_BAD_DATA (DPAPI: wrong master key)
        | 13     // ERROR_INVALID_DATA (DPAPI for another user)
        | 6007   // ERROR_FILE_ENCRYPTED / EFS key not available (approximate)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_through_noisy_stdout() {
        let report = ChildReport::failed("write-file", Some(5), "C:\\x");
        let stdout = format!("noise\n{}\ntrailing noise\n", report.line());
        assert_eq!(ChildReport::parse(&stdout), Some(report));
    }

    #[test]
    fn last_report_wins_and_garbage_is_none() {
        let first = ChildReport::ok("a", "");
        let second = ChildReport::ok("b", "");
        assert_eq!(ChildReport::parse(&format!("{}\n{}", first.line(), second.line())).unwrap().op, "b");
        assert_eq!(ChildReport::parse("nothing here"), None);
        assert_eq!(ChildReport::parse("CHILI-SPIKE-CHILD {not json"), None);
    }

    #[test]
    fn denial_codes() {
        assert!(is_denial_code(5));
        assert!(is_denial_code(10013));
        assert!(!is_denial_code(2));
        assert!(!is_denial_code(3));
    }
}
