//! Probe report consumed by `packages/tools/src/sandbox/windows/probe-report.ts`.
//!
//! The TypeScript backend enables restricted Bash only when `available` is true
//! AND every mandatory feature is `supported`. `partial`, `unknown`, a missing
//! key, a non-zero exit, invalid JSON or a timeout all keep Bash disabled
//! (design §8.4, §11 "启用要过两道门").

use serde::Serialize;

pub const PROBE_SCHEMA: &str = "chili.windows-helper.probe/v1";
pub const LAUNCH_SCHEMA: &str = "chili.windows-helper.launch/v1";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FeatureStatus {
    Supported,
    Partial,
    Unsupported,
    Unknown,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeFeatures {
    pub read_all: FeatureStatus,
    pub write_roots: FeatureStatus,
    pub protected_objects: FeatureStatus,
    pub hardlink_prescan: FeatureStatus,
    pub runtime_hardlink_block: FeatureStatus,
    pub offline_by_default: FeatureStatus,
    pub loopback_connect: FeatureStatus,
    pub loopback_listen: FeatureStatus,
    pub unix_socket_path: FeatureStatus,
    pub lan: FeatureStatus,
    pub internet_via_proxy: FeatureStatus,
    pub process_tree: FeatureStatus,
    /// Windows-only: WSL entry points cannot be started from the sandboxed tree.
    pub wsl_launch_block: FeatureStatus,
    /// Windows-only: host named pipes / AF_UNIX endpoints are isolated from the tree.
    pub named_pipe_isolation: FeatureStatus,
}

impl ProbeFeatures {
    pub fn all(status: FeatureStatus) -> Self {
        Self {
            read_all: status,
            write_roots: status,
            protected_objects: status,
            hardlink_prescan: status,
            runtime_hardlink_block: status,
            offline_by_default: status,
            loopback_connect: status,
            loopback_listen: status,
            unix_socket_path: status,
            lan: status,
            internet_via_proxy: status,
            process_tree: status,
            wsl_launch_block: status,
            named_pipe_isolation: status,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct ProbeCheck {
    pub id: String,
    pub status: String,
    pub summary: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeReport {
    pub schema: &'static str,
    pub helper_version: &'static str,
    pub os_build: String,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disabled_reason: Option<String>,
    pub features: ProbeFeatures,
    pub checks: Vec<ProbeCheck>,
}

pub const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// The prototype implements no boundary yet, so it must report itself as unusable.
pub fn prototype_report(os_build: String) -> ProbeReport {
    let on_windows = cfg!(windows);
    ProbeReport {
        schema: PROBE_SCHEMA,
        helper_version: HELPER_VERSION,
        os_build,
        available: false,
        disabled_reason: Some(if on_windows {
            "prototype helper: token, ACL, WFP and Job boundaries are not implemented; qualify a design with native/windows-sandbox/spike first".to_string()
        } else {
            "chili-windows-helper only runs on Windows".to_string()
        }),
        features: ProbeFeatures::all(FeatureStatus::Unknown),
        checks: vec![ProbeCheck {
            id: "launch-guard".into(),
            status: if on_windows { "partial" } else { "unknown" }.into(),
            summary: "WSL launcher classification and Job-based termination are prototyped; termination is post-creation and therefore racy".into(),
        }],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prototype_report_is_fail_closed_and_camel_cased() {
        let report = prototype_report("10.0.0".into());
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["schema"], PROBE_SCHEMA);
        assert_eq!(json["available"], false);
        assert!(json["disabledReason"].as_str().unwrap().len() > 10);
        for key in [
            "readAll",
            "writeRoots",
            "protectedObjects",
            "hardlinkPrescan",
            "runtimeHardlinkBlock",
            "offlineByDefault",
            "loopbackConnect",
            "loopbackListen",
            "unixSocketPath",
            "lan",
            "internetViaProxy",
            "processTree",
            "wslLaunchBlock",
            "namedPipeIsolation",
        ] {
            assert_eq!(json["features"][key], "unknown", "{key}");
        }
    }
}
