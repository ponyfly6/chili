//! A2 — WFP matching on deny-only groups, and whether loopback is really filtered.
//!
//! Option A's network plan: the user belongs to `chili-net-0..N` (plus a marker
//! group every unsandboxed process keeps enabled); each sandbox token keeps
//! only its own slot enabled and makes every other slot and the marker
//! deny-only; WFP permits by (slot group, address class, port) and blocks the
//! rest. This only works if an `ALE_USER_ID` condition `(A;;CC;;;slot)` does NOT
//! match a token where the slot is deny-only, DOES match where it is enabled
//! (also under WRITE_RESTRICTED), and if loopback connects/listens actually
//! traverse the ALE layers.
//!
//! Groups: set `CHILI_SPIKE_NET_GROUPS=<marker-sid>,<slot0-sid>,<slot1-sid>` after
//! creating real groups and re-logging on (README). Otherwise the check picks
//! three enabled, rarely-used groups from the current token as stand-ins; the
//! matching semantics are the same, and the evidence records which SIDs were used.
//! All filters live in a dynamic WFP session scoped to the spike's App ID.

use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chili_windows_helper::win::Handle;
use windows_sys::Win32::NetworkManagement::WindowsFilteringPlatform::{
    FWPM_LAYER_ALE_AUTH_CONNECT_V4, FWPM_LAYER_ALE_AUTH_CONNECT_V6, FWPM_LAYER_ALE_AUTH_LISTEN_V4,
};

use crate::checks::tools::{record, token_from};
use crate::report::{CheckResult, Expect, Observed, ProbeRecord, Status, Weight};
use crate::win::acl::SecurityDescriptor;
use crate::win::harness::Harness;
use crate::win::sid::Sid;
use crate::win::token::{self, RestrictSpec};
use crate::win::wfp::{user_match_sddl, Action, AppId, FilterSpec, WfpSession};

const PREFERRED_STAND_INS: &[&str] = &[
    "S-1-2-1",     // CONSOLE LOGON
    "S-1-5-4",     // INTERACTIVE
    "S-1-5-15",    // This Organization
    "S-1-5-113",   // Local account
    "S-1-5-114",   // Local account and member of Administrators
    "S-1-2-0",     // LOCAL
    "S-1-5-3",     // BATCH
    "S-1-5-6",     // SERVICE
    "S-1-5-64-10", // NTLM Authentication
    "S-1-5-32-559",
    "S-1-5-32-573",
    "S-1-5-32-562",
];
const NEVER_DISABLE: &[&str] = &["S-1-1-0", "S-1-5-11", "S-1-5-32-545", "S-1-5-32-544"];

struct Counter {
    accepted: Arc<AtomicUsize>,
}

fn serve(listener: TcpListener, stop: Arc<AtomicBool>) -> Counter {
    let accepted = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&accepted);
    let _ = listener.set_nonblocking(true);
    std::thread::spawn(move || {
        while !stop.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    count.fetch_add(1, Ordering::Relaxed);
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
                    let mut buffer = [0u8; 8];
                    let _ = stream.read(&mut buffer);
                }
                Err(_) => std::thread::sleep(Duration::from_millis(10)),
            }
        }
    });
    Counter { accepted }
}

fn free_port(ip: IpAddr) -> Option<u16> {
    TcpListener::bind(SocketAddr::new(ip, 0)).ok().and_then(|listener| listener.local_addr().ok()).map(|addr| addr.port())
}

fn lan_ipv4() -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_unspecified() => Some(ip),
        _ => None,
    }
}

fn pick_groups(harness: &Harness, result: &mut CheckResult) -> Option<(Sid, Sid, Sid, &'static str)> {
    if let Ok(configured) = std::env::var("CHILI_SPIKE_NET_GROUPS") {
        let sids: Vec<Sid> = configured.split(',').filter_map(|text| Sid::parse(text.trim()).ok()).collect();
        if sids.len() == 3 {
            return Some((sids[0].clone(), sids[1].clone(), sids[2].clone(), "configured chili-net groups"));
        }
        result.error("CHILI_SPIKE_NET_GROUPS must list exactly three SIDs: marker,slot0,slot1");
        return None;
    }
    let groups = token::groups(harness.token.raw()).ok()?;
    let usable: Vec<&token::Group> = groups
        .iter()
        .filter(|group| group.enabled() && !group.deny_only() && !group.logon() && !group.integrity())
        .filter(|group| !NEVER_DISABLE.contains(&group.sid.text().as_str()) && group.sid != harness.user)
        .collect();
    let mut chosen: Vec<Sid> = Vec::new();
    for preferred in PREFERRED_STAND_INS {
        if let Some(group) = usable.iter().find(|group| group.sid.text() == *preferred) {
            chosen.push(group.sid.clone());
        }
    }
    for group in &usable {
        if chosen.len() >= 3 {
            break;
        }
        if !chosen.contains(&group.sid) {
            chosen.push(group.sid.clone());
        }
    }
    if chosen.len() < 3 {
        return None;
    }
    Some((chosen[0].clone(), chosen[1].clone(), chosen[2].clone(), "stand-in groups from the current token"))
}

fn assertion(name: &str, ok: bool, detail: String) -> ProbeRecord {
    ProbeRecord::new(name, Expect::Allowed, Weight::Required, if ok { Observed::Allowed } else { Observed::Denied { code: 0 } }).detail(detail)
}

pub fn run(harness: &Harness, mut result: CheckResult) -> CheckResult {
    let Some((marker, slot0, slot1, source)) = pick_groups(harness, &mut result) else {
        return result.finish_with(Status::Unknown, "fewer than three disable-able enabled groups in this token; set CHILI_SPIKE_NET_GROUPS (README)");
    };
    result.evidence("group_source", source);
    result.evidence("marker_sid", marker.text());
    result.evidence("slot0_sid", slot0.text());
    result.evidence("slot1_sid", slot1.text());

    let loopback = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let stop = Arc::new(AtomicBool::new(false));
    let bind = |addr: SocketAddr| TcpListener::bind(addr).ok();
    let (Some(l0), Some(l1), Some(l2)) = (bind(SocketAddr::new(loopback, 0)), bind(SocketAddr::new(loopback, 0)), bind(SocketAddr::new(loopback, 0))) else {
        return result.finish_with(Status::Error, "cannot bind loopback listeners");
    };
    let port = |listener: &TcpListener| listener.local_addr().map(|addr| addr.port()).unwrap_or(0);
    let (p0, p1, p2) = (port(&l0), port(&l1), port(&l2));
    let (c0, c2) = (serve(l0, Arc::clone(&stop)), serve(l2, Arc::clone(&stop)));
    // p3: the "restricting-SID-only slot" experiment (no group membership, no sign-out needed).
    let Some(l3) = bind(SocketAddr::new(loopback, 0)) else {
        return result.finish_with(Status::Error, "cannot bind loopback listeners");
    };
    let p3 = port(&l3);
    let _c3 = serve(l3, Arc::clone(&stop));
    let _c1 = serve(l1, Arc::clone(&stop));
    let v6 = TcpListener::bind("[::1]:0").ok();
    let q0 = v6.as_ref().map(port);
    let _v6_counter = v6.map(|listener| serve(listener, Arc::clone(&stop)));
    // A second ::1 listener so "ungranted" means "filtered", not "nobody listening".
    let v6_other = TcpListener::bind("[::1]:0").ok();
    let q1 = v6_other.as_ref().map(port);
    let _v6_other_counter = v6_other.map(|listener| serve(listener, Arc::clone(&stop)));
    let udp = UdpSocket::bind("127.0.0.1:0").ok();
    let u0 = udp.as_ref().and_then(|socket| socket.local_addr().ok()).map(|addr| addr.port());
    // UDP blocks may be silent drops, so the receiving side decides; u1 is never granted.
    let udp_other = UdpSocket::bind("127.0.0.1:0").ok();
    let u1 = udp_other.as_ref().and_then(|socket| socket.local_addr().ok()).map(|addr| addr.port());
    let lan = lan_ipv4();
    let lan_listener = lan.and_then(|ip| bind(SocketAddr::new(IpAddr::V4(ip), 0)));
    let lan_port = lan_listener.as_ref().map(port);
    let lan_counter = lan_listener.map(|listener| serve(listener, Arc::clone(&stop)));
    let (Some(listen0), Some(listen1)) = (free_port(loopback), free_port(loopback)) else {
        return result.finish_with(Status::Error, "cannot reserve listen ports");
    };
    result.evidence("ports", serde_json::json!({ "p0": p0, "p1": p1, "p2": p2, "p3_restricting_slot": p3, "q0_v6": q0, "q1_v6": q1, "u0_udp": u0, "u1_udp": u1, "listen0": listen0, "listen1": listen1, "lan": lan.map(|ip| ip.to_string()), "lan_port": lan_port }));

    // Filters.
    let mut session = match WfpSession::open() {
        Ok(session) => session,
        Err(error) => return result.finish_with(Status::Error, format!("WFP engine/sublayer: {error}")),
    };
    let app = match AppId::for_file(&harness.exe) {
        Ok(app) => app,
        Err(error) => return result.finish_with(Status::Error, format!("App ID: {error}")),
    };
    let descriptors = [&marker, &slot0, &slot1].map(|sid| SecurityDescriptor::from_sddl(&user_match_sddl(&sid.text())));
    let [Ok(sd_marker), Ok(sd_slot0), Ok(sd_slot1)] = descriptors else {
        return result.finish_with(Status::Error, "cannot build ALE_USER_ID security descriptors");
    };
    let mut filters: Vec<FilterSpec> = Vec::new();
    for (layer, layer_name) in [(FWPM_LAYER_ALE_AUTH_CONNECT_V4, "connect-v4"), (FWPM_LAYER_ALE_AUTH_CONNECT_V6, "connect-v6"), (FWPM_LAYER_ALE_AUTH_LISTEN_V4, "listen-v4")] {
        let mut unsandboxed = FilterSpec::new("chili-spike unsandboxed marker permit", layer, Action::Permit, 15);
        unsandboxed.app_id = Some(&app);
        unsandboxed.user = Some(&sd_marker);
        filters.push(unsandboxed);
        let mut block = FilterSpec::new("chili-spike default block", layer, Action::Block, 1);
        block.app_id = Some(&app);
        filters.push(block);
        let _ = layer_name;
    }
    let mut slot0_tcp = FilterSpec::new("chili-spike slot0 loopback tcp", FWPM_LAYER_ALE_AUTH_CONNECT_V4, Action::Permit, 10);
    slot0_tcp.app_id = Some(&app);
    slot0_tcp.user = Some(&sd_slot0);
    slot0_tcp.protocol = Some(6);
    slot0_tcp.remote_port = Some(p0);
    slot0_tcp.remote_v4 = Some((0x7F00_0000, 0xFF00_0000));
    filters.push(slot0_tcp);
    let mut slot1_tcp = FilterSpec::new("chili-spike slot1 loopback tcp", FWPM_LAYER_ALE_AUTH_CONNECT_V4, Action::Permit, 10);
    slot1_tcp.app_id = Some(&app);
    slot1_tcp.user = Some(&sd_slot1);
    slot1_tcp.remote_port = Some(p1);
    filters.push(slot1_tcp);
    if let Some(u0) = u0 {
        let mut slot0_udp = FilterSpec::new("chili-spike slot0 loopback udp", FWPM_LAYER_ALE_AUTH_CONNECT_V4, Action::Permit, 10);
        slot0_udp.app_id = Some(&app);
        slot0_udp.user = Some(&sd_slot0);
        slot0_udp.protocol = Some(17);
        slot0_udp.remote_port = Some(u0);
        filters.push(slot0_udp);
    }
    if let Some(q0) = q0 {
        let mut slot0_v6 = FilterSpec::new("chili-spike slot0 ::1 tcp", FWPM_LAYER_ALE_AUTH_CONNECT_V6, Action::Permit, 10);
        slot0_v6.app_id = Some(&app);
        slot0_v6.user = Some(&sd_slot0);
        slot0_v6.remote_port = Some(q0);
        let mut loopback6 = [0u8; 16];
        loopback6[15] = 1;
        slot0_v6.remote_v6 = Some(loopback6);
        filters.push(slot0_v6);
    }
    // If WFP's ALE_USER_ID check runs the restricted (second) pass for write-restricted tokens, a slot
    // can be a bare restricting SID: SD "(A;;CC;;;slotX)(A;;CC;;;user)" passes pass 1 via the user SID
    // and pass 2 only for tokens restricted to slotX. If it does not, every user token matches.
    let slot_x = Sid::random_capability();
    let slot_y = Sid::random_capability();
    result.evidence("restricting_slot_x", slot_x.text());
    let Ok(sd_restricting) = SecurityDescriptor::from_sddl(&format!("O:LSD:(A;;CC;;;{})(A;;CC;;;{})", slot_x.text(), harness.user.text())) else {
        return result.finish_with(Status::Error, "cannot build restricting-slot descriptor");
    };
    let mut restricting_slot = FilterSpec::new("chili-spike restricting-SID slot", FWPM_LAYER_ALE_AUTH_CONNECT_V4, Action::Permit, 12);
    restricting_slot.app_id = Some(&app);
    restricting_slot.user = Some(&sd_restricting);
    restricting_slot.remote_port = Some(p3);
    filters.push(restricting_slot);
    let mut slot0_listen = FilterSpec::new("chili-spike slot0 listen", FWPM_LAYER_ALE_AUTH_LISTEN_V4, Action::Permit, 10);
    slot0_listen.app_id = Some(&app);
    slot0_listen.user = Some(&sd_slot0);
    slot0_listen.local_port = Some(listen0);
    filters.push(slot0_listen);
    for spec in &filters {
        if let Err(error) = session.add(spec) {
            return result.finish_with(Status::Error, format!("adding WFP filter: {error}"));
        }
    }
    result.evidence("filters", session.filters.iter().map(|(name, id)| format!("{id}:{name}")).collect::<Vec<_>>());

    // Tokens.
    let make = |disable: Vec<Sid>, write_restricted: bool, extra_restricting: Vec<Sid>| -> Result<Handle, String> {
        let mut spec = if write_restricted {
            token::option_a_spec(&[Sid::random_capability()], &harness.logon, &harness.everyone)
        } else {
            RestrictSpec::default()
        };
        spec.disable = disable;
        spec.restricting.extend(extra_restricting);
        token_from(harness, &spec).map_err(|error| error.to_string())
    };
    let tokens = [
        ("slot0", make(vec![marker.clone(), slot1.clone()], false, vec![])),
        ("none", make(vec![marker.clone(), slot0.clone(), slot1.clone()], false, vec![])),
        ("slot0+writeRestricted", make(vec![marker.clone(), slot1.clone()], true, vec![])),
        ("slot0+writeRestricted+slotRestricting", make(vec![marker.clone(), slot1.clone()], true, vec![slot0.clone()])),
        ("restrictingSlotX", make(vec![marker.clone(), slot0.clone(), slot1.clone()], true, vec![slot_x.clone()])),
        ("restrictingSlotY", make(vec![marker.clone(), slot0.clone(), slot1.clone()], true, vec![slot_y.clone()])),
    ];
    for (label, token) in &tokens {
        if let Err(error) = token {
            result.error(format!("token {label}: {error}"));
        }
    }
    let get = |label: &str| tokens.iter().find(|(name, _)| *name == label).and_then(|(_, token)| token.as_ref().ok());
    let addr = |port: u16| format!("127.0.0.1:{port}");

    let mut expected_p0 = 0usize;
    let mut lan_control_ok = false;
    let mut connect = |result: &mut CheckResult, name: &str, token: Option<&Handle>, target: String, expect: Expect, weight: Weight, counts_p0: bool, op: &str| {
        let run = harness.child(token, &[op, &target]);
        if counts_p0 && matches!(run.observed(), Observed::Allowed) {
            expected_p0 += 1;
        }
        record(result, name, expect, weight, &run);
    };

    connect(&mut result, "control (user token) connect p0", None, addr(p0), Expect::Allowed, Weight::Required, true, "tcp-connect");
    connect(&mut result, "control (user token) connect p2", None, addr(p2), Expect::Allowed, Weight::Required, false, "tcp-connect");
    if let Some(token) = get("slot0") {
        connect(&mut result, "slot0 connect own port p0", Some(token), addr(p0), Expect::Allowed, Weight::Required, true, "tcp-connect");
        connect(&mut result, "slot0 connect slot1 port p1 (slot1 deny-only)", Some(token), addr(p1), Expect::Denied, Weight::Required, false, "tcp-connect");
        connect(&mut result, "slot0 connect ungranted loopback p2", Some(token), addr(p2), Expect::Denied, Weight::Required, false, "tcp-connect");
        if let (Some(q0), Some(q1)) = (q0, q1) {
            connect(&mut result, "slot0 connect [::1] granted port", Some(token), format!("[::1]:{q0}"), Expect::Allowed, Weight::Required, false, "tcp-connect");
            connect(&mut result, "slot0 connect [::1] ungranted port", Some(token), format!("[::1]:{q1}"), Expect::Denied, Weight::Required, false, "tcp-connect");
        }
        if let (Some(u0), Some(u1)) = (u0, u1) {
            connect(&mut result, "slot0 udp send to granted port (sender side)", Some(token), addr(u0), Expect::Observe, Weight::Info, false, "udp-send");
            connect(&mut result, "slot0 udp send to ungranted port (sender side)", Some(token), addr(u1), Expect::Observe, Weight::Info, false, "udp-send");
        }
        if let (Some(ip), Some(port)) = (lan, lan_port) {
            // Only meaningful if the user token can reach the LAN listener (no host firewall in the way).
            let control = harness.child(None, &["tcp-connect", &format!("{ip}:{port}")]);
            if matches!(control.observed(), Observed::Allowed) {
                lan_control_ok = true;
                connect(&mut result, "slot0 connect own LAN address (not granted)", Some(token), format!("{ip}:{port}"), Expect::Denied, Weight::Required, false, "tcp-connect");
            } else {
                result.probe(ProbeRecord::new("slot0 connect own LAN address (not granted)", Expect::Denied, Weight::Info, Observed::NotRun { reason: format!("control connect failed: {}", control.detail()) }));
            }
        }
        connect(&mut result, "slot0 listen on granted port", Some(token), addr(listen0), Expect::Allowed, Weight::Required, false, "tcp-listen");
        connect(&mut result, "slot0 listen on ungranted port", Some(token), addr(listen1), Expect::Denied, Weight::Required, false, "tcp-listen");
    }
    if let Some(token) = get("none") {
        connect(&mut result, "no-slot token connect p0", Some(token), addr(p0), Expect::Denied, Weight::Required, false, "tcp-connect");
    }
    if let Some(token) = get("slot0+writeRestricted") {
        connect(&mut result, "option A token (write-restricted) + slot0 connect p0", Some(token), addr(p0), Expect::Allowed, Weight::Required, true, "tcp-connect");
        connect(&mut result, "option A token (write-restricted) + slot0 connect p2", Some(token), addr(p2), Expect::Denied, Weight::Required, false, "tcp-connect");
    }
    if let Some(token) = get("slot0+writeRestricted+slotRestricting") {
        connect(&mut result, "variant: slot0 also restricting, connect p0", Some(token), addr(p0), Expect::Observe, Weight::Info, true, "tcp-connect");
    }

    if let Some(token) = get("restrictingSlotX") {
        connect(&mut result, "experiment: restricting-SID slot X connects to its port p3", Some(token), addr(p3), Expect::Observe, Weight::Info, false, "tcp-connect");
    }
    if let Some(token) = get("restrictingSlotY") {
        connect(&mut result, "experiment: restricting-SID slot Y is refused on slot X's port p3", Some(token), addr(p3), Expect::Observe, Weight::Info, false, "tcp-connect");
    }

    std::thread::sleep(Duration::from_millis(400));
    let got_p0 = c0.accepted.load(Ordering::Relaxed);
    let got_p2 = c2.accepted.load(Ordering::Relaxed);
    result.probe(assertion("listener p0 received exactly the allowed connects", got_p0 == expected_p0, format!("accepted {got_p0}, child-side successes {expected_p0}")));
    result.probe(assertion("listener p2 received only the control connect", got_p2 == 1, format!("accepted {got_p2}")));
    if let Some(counter) = lan_counter.filter(|_| lan_control_ok) {
        let got = counter.accepted.load(Ordering::Relaxed);
        result.probe(assertion("LAN listener received only the control connect", got == 1, format!("accepted {got}")));
    }
    let received = |socket: &UdpSocket| {
        let _ = socket.set_read_timeout(Some(Duration::from_millis(300)));
        let mut buffer = [0u8; 16];
        socket.recv_from(&mut buffer).is_ok()
    };
    if let (Some(granted), Some(other)) = (udp.as_ref(), udp_other.as_ref()) {
        if get("slot0").is_some() {
            result.probe(assertion("udp: granted datagram arrived", received(granted), String::new()));
            result.probe(assertion("udp: ungranted datagram never arrived", !received(other), String::new()));
        }
    }
    stop.store(true, Ordering::Relaxed);
    drop(session);
    result.finish("pass means: deny-only slots do not match, enabled slots do (also under WRITE_RESTRICTED), and loopback/::1/UDP/listen are filtered per slot")
}
