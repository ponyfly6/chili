//! `SandboxPolicy` as defined by `packages/tools/src/sandbox/contract.ts`.
//!
//! Unknown fields are ignored so the TypeScript side can add optional fields
//! without breaking older helpers. Every path is validated before use.

use serde::Deserialize;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use crate::error::{Error, Result};

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TargetKind {
    File,
    Tree,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WriteTarget {
    pub path: String,
    pub kind: TargetKind,
    /// `grant`: a per-command increment outside the shared roots (contract `origin`).
    #[serde(default)]
    pub origin: Option<String>,
    /// The object the approval is bound to (contract `SandboxObjectIdentity`).
    #[serde(default)]
    pub identity: Option<ObjectIdentity>,
}

impl WriteTarget {
    pub fn is_grant(&self) -> bool {
        self.origin.as_deref() == Some("grant")
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct ParentIdentity {
    pub path: String,
    pub dev: u64,
    pub ino: u64,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum ObjectIdentity {
    Existing {
        dev: u64,
        ino: u64,
        #[serde(rename = "type")]
        kind: String,
    },
    Pending {
        parent: ParentIdentity,
        remaining: Vec<String>,
    },
}

/// `absent` and `reason` are advisory: the helper re-checks existence itself.
#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct ProtectedObject {
    pub path: String,
    pub kind: TargetKind,
    #[serde(default)]
    pub absent: Option<bool>,
    #[serde(default)]
    pub reason: Option<String>,
    /// Trees only: paths inside that keep their access (CHILI_HOME's `memory/`).
    #[serde(default)]
    pub except: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesystemPolicy {
    pub read_all: bool,
    #[serde(default)]
    pub deny_read: Vec<String>,
    pub write_roots: Vec<WriteTarget>,
    #[serde(default)]
    pub private_tmp: Option<String>,
    #[serde(default)]
    pub protected_objects: Vec<ProtectedObject>,
    #[serde(default)]
    pub protected_ancestors: Vec<String>,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    Tcp,
    Udp,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Operation {
    Connect,
    Listen,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LoopbackGrant {
    pub protocol: Protocol,
    pub port: u16,
    pub operation: Operation,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct LanGrant {
    pub address: String,
    pub protocol: Protocol,
    pub port: u16,
    pub operation: Operation,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EgressProxyGrant {
    pub port: u16,
    #[serde(default)]
    pub lease_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkPolicy {
    #[serde(default)]
    pub loopback: Vec<LoopbackGrant>,
    #[serde(default)]
    pub unix_sockets: Vec<String>,
    #[serde(default)]
    pub lan: Vec<LanGrant>,
    #[serde(default)]
    pub egress_proxy: Option<EgressProxyGrant>,
    /// Session loopback switch (contract `SandboxSessionLoopback`, design §5 N4).
    #[serde(default)]
    pub session_loopback: Option<SessionLoopback>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLoopback {
    pub connect: bool,
    pub listen: bool,
    #[serde(default)]
    pub exclude_ports: Vec<u16>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SandboxPolicy {
    pub filesystem: FilesystemPolicy,
    pub network: NetworkPolicy,
}

/// Network authority compiled from the policy; drives seccomp and brokers.
#[derive(Debug, Clone, Default)]
pub struct NetworkPlan {
    /// Host loopback ports bridged into the namespace (connect grants + egress proxy).
    pub connect_ports: BTreeSet<u16>,
    /// Ports the command may listen on; the host gets a reverse ingress.
    pub listen_ports: BTreeSet<u16>,
    /// Approved Unix socket paths (host view, canonical).
    pub unix_sockets: Vec<PathBuf>,
    /// Session loopback: TCP to any loopback port outside `excluded_ports`.
    /// Connect only (decisions §8): listening is always a per-command grant.
    pub session_connect: bool,
    /// Chili's own ports and the egress proxy pool; never reachable through session loopback.
    pub excluded_ports: BTreeSet<u16>,
}

impl NetworkPlan {
    pub fn is_offline(&self) -> bool {
        self.connect_ports.is_empty() && self.listen_ports.is_empty() && self.unix_sockets.is_empty() && !self.session_connect
    }

    pub fn inet_allowed(&self) -> bool {
        !self.connect_ports.is_empty() || !self.listen_ports.is_empty() || self.session_connect
    }

    /// The command may bind and listen: only through explicit `loopback listen` grants.
    pub fn listening(&self) -> bool {
        !self.listen_ports.is_empty()
    }
}

pub fn parse(json: &str) -> Result<SandboxPolicy> {
    serde_json::from_str(json).map_err(|err| Error::policy(format!("invalid policy JSON: {err}")))
}

/// Absolute, `/`-rooted, no `.`/`..`, no empty or trailing components, no NUL.
pub fn normalized_absolute(raw: &str, what: &str) -> Result<PathBuf> {
    if raw.contains('\0') {
        return Err(Error::policy(format!("{what} contains NUL: {raw:?}")));
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(Error::policy(format!("{what} must be absolute: {raw}")));
    }
    // `Path::components` silently drops interior `.`; check the raw segments.
    if raw != "/" && raw.split('/').skip(1).any(|segment| segment.is_empty() || segment == "." || segment == "..") {
        return Err(Error::policy(format!("{what} must be normalized: {raw}")));
    }
    Ok(path.to_path_buf())
}

impl SandboxPolicy {
    pub fn network_plan(&self) -> Result<NetworkPlan> {
        let mut plan = NetworkPlan::default();
        for grant in &self.network.loopback {
            if grant.port == 0 {
                return Err(Error::policy("loopback grant port must be 1-65535".into()));
            }
            if grant.protocol == Protocol::Udp {
                return Err(Error::unsupported(format!(
                    "loopback UDP port {} is not supported by the Linux backend yet",
                    grant.port
                )));
            }
            match grant.operation {
                Operation::Connect => plan.connect_ports.insert(grant.port),
                Operation::Listen => plan.listen_ports.insert(grant.port),
            };
        }
        if let Some(port) = plan.connect_ports.intersection(&plan.listen_ports).next() {
            return Err(Error::policy(format!("loopback port {port} cannot be granted for both connect and listen")));
        }
        if let Some(lan) = self.network.lan.first() {
            return Err(Error::unsupported(format!(
                "LAN target {}:{} is not supported by the Linux backend yet",
                lan.address, lan.port
            )));
        }
        if let Some(proxy) = &self.network.egress_proxy {
            if proxy.port == 0 {
                return Err(Error::policy("egress proxy port must be 1-65535".into()));
            }
            plan.connect_ports.insert(proxy.port);
        }
        if let Some(session) = &self.network.session_loopback {
            if session.listen {
                return Err(Error::unsupported(
                    "the session loopback switch only opens connections; listening needs a `loopback listen` grant for the command".into(),
                ));
            }
            plan.session_connect = session.connect;
            plan.excluded_ports = session.exclude_ports.iter().copied().collect();
        }
        for raw in &self.network.unix_sockets {
            let path = normalized_absolute(raw, "unix socket path")?;
            if path.as_os_str().len() >= 108 {
                return Err(Error::unsupported(format!("unix socket path is too long for sun_path: {raw}")));
            }
            plan.unix_sockets.push(path);
        }
        Ok(plan)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_relative_and_dotted_paths() {
        assert!(normalized_absolute("relative", "p").is_err());
        assert!(normalized_absolute("/a/../b", "p").is_err());
        assert!(normalized_absolute("/a/./b", "p").is_err());
        assert!(normalized_absolute("/a//b", "p").is_err());
        assert!(normalized_absolute("/a/b/", "p").is_err());
        assert!(normalized_absolute("/", "p").is_ok());
        assert!(normalized_absolute("/a/b", "p").is_ok());
    }

    #[test]
    fn compiles_network_plan() {
        let policy = parse(
            r#"{"filesystem":{"readAll":true,"denyRead":[],"writeRoots":[],"protectedObjects":[],"protectedAncestors":[]},
                "network":{"loopback":[{"protocol":"tcp","port":3000,"operation":"connect"},{"protocol":"tcp","port":4000,"operation":"listen"}],
                "unixSockets":["/run/user/1000/agent.sock"],"lan":[],"egressProxy":{"port":8899,"leaseId":"l1"}}}"#,
        )
        .unwrap();
        let plan = policy.network_plan().unwrap();
        assert_eq!(plan.connect_ports.iter().copied().collect::<Vec<_>>(), vec![3000, 8899]);
        assert_eq!(plan.listen_ports.iter().copied().collect::<Vec<_>>(), vec![4000]);
        assert!(!plan.is_offline());
    }

    #[test]
    fn parses_object_identities() {
        let policy = parse(
            r#"{"filesystem":{"readAll":true,"writeRoots":[
                {"path":"/a","kind":"file","origin":"grant","identity":{"state":"existing","dev":66306,"ino":1234,"nlink":1,"type":"file"}},
                {"path":"/b/c/d","kind":"file","origin":"grant","identity":{"state":"pending","parent":{"path":"/b","dev":1,"ino":2},"remaining":["c","d"]}},
                {"path":"/w","kind":"tree"}]},"network":{}}"#,
        )
        .unwrap();
        let roots = &policy.filesystem.write_roots;
        assert_eq!(roots[0].identity, Some(ObjectIdentity::Existing { dev: 66306, ino: 1234, kind: "file".into() }));
        assert!(matches!(&roots[1].identity, Some(ObjectIdentity::Pending { remaining, .. }) if remaining == &["c", "d"]));
        assert!(roots[0].is_grant() && !roots[2].is_grant() && roots[2].identity.is_none());
    }

    #[test]
    fn compiles_session_loopback() {
        let policy = parse(
            r#"{"filesystem":{"readAll":true,"writeRoots":[]},"network":{"sessionLoopback":{"connect":true,"listen":false,"excludePorts":[47600,47601,8123]}}}"#,
        )
        .unwrap();
        let plan = policy.network_plan().unwrap();
        assert!(plan.session_connect && !plan.listening() && plan.inet_allowed() && !plan.is_offline());
        assert!(plan.excluded_ports.contains(&8123) && plan.connect_ports.is_empty());
        // Listening is never part of the switch (decisions §8).
        let listen = parse(r#"{"filesystem":{"readAll":true,"writeRoots":[]},"network":{"sessionLoopback":{"connect":true,"listen":true,"excludePorts":[]}}}"#).unwrap();
        assert!(matches!(listen.network_plan(), Err(Error::UnsupportedTarget(_))));
    }

    #[test]
    fn refuses_lan_and_udp() {
        let lan = parse(
            r#"{"filesystem":{"readAll":true,"writeRoots":[]},"network":{"lan":[{"address":"10.0.0.2","protocol":"tcp","port":22,"operation":"connect"}]}}"#,
        )
        .unwrap();
        assert!(matches!(lan.network_plan(), Err(Error::UnsupportedTarget(_))));
        let udp = parse(
            r#"{"filesystem":{"readAll":true,"writeRoots":[]},"network":{"loopback":[{"protocol":"udp","port":53,"operation":"connect"}]}}"#,
        )
        .unwrap();
        assert!(matches!(udp.network_plan(), Err(Error::UnsupportedTarget(_))));
    }
}
