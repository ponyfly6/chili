//! Dynamic WFP session for A2. Everything added here disappears when the
//! engine handle closes (FWPM_SESSION_FLAG_DYNAMIC), so a crashed spike leaves
//! no filters behind. All filters are scoped to the spike executable's App ID.

use chili_windows_helper::win::{wide, WinError, WinResult};
use windows_sys::core::GUID;
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::NetworkManagement::WindowsFilteringPlatform::{
    FwpmEngineClose0, FwpmEngineOpen0, FwpmFilterAdd0, FwpmFreeMemory0, FwpmGetAppIdFromFileName0, FwpmSubLayerAdd0, FWPM_ACTION0,
    FWPM_ACTION0_0, FWPM_CONDITION_ALE_APP_ID, FWPM_CONDITION_ALE_USER_ID, FWPM_CONDITION_IP_LOCAL_PORT, FWPM_CONDITION_IP_PROTOCOL,
    FWPM_CONDITION_IP_REMOTE_ADDRESS, FWPM_CONDITION_IP_REMOTE_PORT, FWPM_DISPLAY_DATA0, FWPM_FILTER0, FWPM_FILTER0_0,
    FWPM_FILTER_CONDITION0, FWPM_FILTER_FLAG_CLEAR_ACTION_RIGHT, FWPM_SESSION0, FWPM_SESSION_FLAG_DYNAMIC, FWPM_SUBLAYER0, FWP_ACTION_BLOCK,
    FWP_ACTION_PERMIT, FWP_BYTE_ARRAY16, FWP_BYTE_ARRAY16_TYPE, FWP_BYTE_BLOB, FWP_BYTE_BLOB_TYPE, FWP_CONDITION_VALUE0,
    FWP_CONDITION_VALUE0_0, FWP_EMPTY, FWP_MATCH_EQUAL, FWP_SECURITY_DESCRIPTOR_TYPE, FWP_UINT16, FWP_UINT8, FWP_V4_ADDR_AND_MASK,
    FWP_V4_ADDR_MASK, FWP_VALUE0, FWP_VALUE0_0,
};

use super::acl::SecurityDescriptor;
use super::sid::random_u64;

const RPC_C_AUTHN_DEFAULT: u32 = 0xFFFF_FFFF;

pub fn random_guid() -> GUID {
    GUID::from_u128(((random_u64() as u128) << 64) | random_u64() as u128)
}

pub struct AppId(*mut FWP_BYTE_BLOB);

impl AppId {
    pub fn for_file(path: &str) -> WinResult<Self> {
        let wide_path = wide(path);
        let mut blob: *mut FWP_BYTE_BLOB = std::ptr::null_mut();
        let status = unsafe { FwpmGetAppIdFromFileName0(wide_path.as_ptr(), &mut blob) };
        if status != 0 {
            return Err(WinError::code("FwpmGetAppIdFromFileName0", status).with(path.to_string()));
        }
        Ok(Self(blob))
    }
}

impl Drop for AppId {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { FwpmFreeMemory0(&mut self.0 as *mut *mut FWP_BYTE_BLOB as *mut *mut core::ffi::c_void) };
        }
    }
}

/// `O:LSD:(A;;CC;;;<sid>)` — CC is FWP_ACTRL_MATCH_FILTER; the token must be granted it to match.
pub fn user_match_sddl(sid_text: &str) -> String {
    format!("O:LSD:(A;;CC;;;{sid_text})")
}

#[derive(Clone, Copy, Debug)]
pub enum Action {
    Permit,
    Block,
}

pub struct FilterSpec<'a> {
    pub name: &'a str,
    pub layer: GUID,
    pub action: Action,
    /// 0–15; higher is evaluated first inside the sublayer.
    pub weight: u8,
    pub app_id: Option<&'a AppId>,
    pub user: Option<&'a SecurityDescriptor>,
    pub protocol: Option<u8>,
    pub remote_port: Option<u16>,
    pub local_port: Option<u16>,
    /// (address, mask) in host byte order, V4 layers only.
    pub remote_v4: Option<(u32, u32)>,
    /// Exact remote address, V6 layers only.
    pub remote_v6: Option<[u8; 16]>,
}

impl<'a> FilterSpec<'a> {
    pub fn new(name: &'a str, layer: GUID, action: Action, weight: u8) -> Self {
        Self { name, layer, action, weight, app_id: None, user: None, protocol: None, remote_port: None, local_port: None, remote_v4: None, remote_v6: None }
    }
}

pub struct WfpSession {
    engine: HANDLE,
    sublayer: GUID,
    pub filters: Vec<(String, u64)>,
}

impl WfpSession {
    pub fn open() -> WinResult<Self> {
        let name = wide("chili-windows-spike");
        let mut session: FWPM_SESSION0 = unsafe { std::mem::zeroed() };
        session.displayData = FWPM_DISPLAY_DATA0 { name: name.as_ptr() as *mut u16, description: std::ptr::null_mut() };
        session.flags = FWPM_SESSION_FLAG_DYNAMIC;
        let mut engine: HANDLE = std::ptr::null_mut();
        let status = unsafe { FwpmEngineOpen0(std::ptr::null(), RPC_C_AUTHN_DEFAULT, std::ptr::null(), &session, &mut engine) };
        if status != 0 {
            return Err(WinError::code("FwpmEngineOpen0", status));
        }
        let sublayer_key = random_guid();
        let sublayer_name = wide("chili-windows-spike sublayer");
        let mut sublayer: FWPM_SUBLAYER0 = unsafe { std::mem::zeroed() };
        sublayer.subLayerKey = sublayer_key;
        sublayer.displayData = FWPM_DISPLAY_DATA0 { name: sublayer_name.as_ptr() as *mut u16, description: std::ptr::null_mut() };
        sublayer.weight = 0xFFFF;
        let status = unsafe { FwpmSubLayerAdd0(engine, &sublayer, std::ptr::null_mut()) };
        if status != 0 {
            unsafe { FwpmEngineClose0(engine) };
            return Err(WinError::code("FwpmSubLayerAdd0", status));
        }
        Ok(Self { engine, sublayer: sublayer_key, filters: Vec::new() })
    }

    pub fn add(&mut self, spec: &FilterSpec<'_>) -> WinResult<u64> {
        // Every value referenced by a condition must stay alive until FwpmFilterAdd0 returns.
        let mut user_blob = spec.user.map(|sd| FWP_BYTE_BLOB { size: sd.len(), data: sd.ptr() as *mut u8 });
        let mut v4 = spec.remote_v4.map(|(addr, mask)| FWP_V4_ADDR_AND_MASK { addr, mask });
        let mut v6 = spec.remote_v6.map(|bytes| FWP_BYTE_ARRAY16 { byteArray16: bytes });
        let mut conditions: Vec<FWPM_FILTER_CONDITION0> = Vec::new();
        let condition = |field: GUID, value: FWP_CONDITION_VALUE0| FWPM_FILTER_CONDITION0 { fieldKey: field, matchType: FWP_MATCH_EQUAL, conditionValue: value };
        if let Some(app) = spec.app_id {
            conditions.push(condition(
                FWPM_CONDITION_ALE_APP_ID,
                FWP_CONDITION_VALUE0 { r#type: FWP_BYTE_BLOB_TYPE, Anonymous: FWP_CONDITION_VALUE0_0 { byteBlob: app.0 } },
            ));
        }
        if let Some(blob) = user_blob.as_mut() {
            conditions.push(condition(
                FWPM_CONDITION_ALE_USER_ID,
                FWP_CONDITION_VALUE0 { r#type: FWP_SECURITY_DESCRIPTOR_TYPE, Anonymous: FWP_CONDITION_VALUE0_0 { sd: blob as *mut FWP_BYTE_BLOB } },
            ));
        }
        if let Some(protocol) = spec.protocol {
            conditions.push(condition(FWPM_CONDITION_IP_PROTOCOL, FWP_CONDITION_VALUE0 { r#type: FWP_UINT8, Anonymous: FWP_CONDITION_VALUE0_0 { uint8: protocol } }));
        }
        if let Some(port) = spec.remote_port {
            conditions.push(condition(FWPM_CONDITION_IP_REMOTE_PORT, FWP_CONDITION_VALUE0 { r#type: FWP_UINT16, Anonymous: FWP_CONDITION_VALUE0_0 { uint16: port } }));
        }
        if let Some(port) = spec.local_port {
            conditions.push(condition(FWPM_CONDITION_IP_LOCAL_PORT, FWP_CONDITION_VALUE0 { r#type: FWP_UINT16, Anonymous: FWP_CONDITION_VALUE0_0 { uint16: port } }));
        }
        if let Some(mask) = v4.as_mut() {
            conditions.push(condition(
                FWPM_CONDITION_IP_REMOTE_ADDRESS,
                FWP_CONDITION_VALUE0 { r#type: FWP_V4_ADDR_MASK, Anonymous: FWP_CONDITION_VALUE0_0 { v4AddrMask: mask as *mut FWP_V4_ADDR_AND_MASK } },
            ));
        }
        if let Some(address) = v6.as_mut() {
            conditions.push(condition(
                FWPM_CONDITION_IP_REMOTE_ADDRESS,
                FWP_CONDITION_VALUE0 { r#type: FWP_BYTE_ARRAY16_TYPE, Anonymous: FWP_CONDITION_VALUE0_0 { byteArray16: address as *mut FWP_BYTE_ARRAY16 } },
            ));
        }
        let name = wide(spec.name);
        let mut filter: FWPM_FILTER0 = unsafe { std::mem::zeroed() };
        filter.displayData = FWPM_DISPLAY_DATA0 { name: name.as_ptr() as *mut u16, description: std::ptr::null_mut() };
        filter.flags = match spec.action {
            // A hard block: lower-priority sublayers (Windows Firewall's loopback permits) cannot override it.
            Action::Block => FWPM_FILTER_FLAG_CLEAR_ACTION_RIGHT,
            Action::Permit => 0,
        };
        filter.layerKey = spec.layer;
        filter.subLayerKey = self.sublayer;
        filter.weight = FWP_VALUE0 { r#type: FWP_UINT8, Anonymous: FWP_VALUE0_0 { uint8: spec.weight.min(15) } };
        filter.numFilterConditions = conditions.len() as u32;
        filter.filterCondition = if conditions.is_empty() { std::ptr::null_mut() } else { conditions.as_mut_ptr() };
        filter.action = FWPM_ACTION0 {
            r#type: match spec.action {
                Action::Permit => FWP_ACTION_PERMIT,
                Action::Block => FWP_ACTION_BLOCK,
            },
            Anonymous: FWPM_ACTION0_0 { filterType: GUID::from_u128(0) },
        };
        filter.Anonymous = FWPM_FILTER0_0 { rawContext: 0 };
        filter.effectiveWeight = FWP_VALUE0 { r#type: FWP_EMPTY, Anonymous: unsafe { std::mem::zeroed() } };
        let mut id = 0u64;
        let status = unsafe { FwpmFilterAdd0(self.engine, &filter, std::ptr::null_mut(), &mut id) };
        let _keep_alive = (&user_blob, &v4, &v6, &name);
        if status != 0 {
            return Err(WinError::code("FwpmFilterAdd0", status).with(spec.name.to_string()));
        }
        self.filters.push((spec.name.to_string(), id));
        Ok(id)
    }
}

impl Drop for WfpSession {
    fn drop(&mut self) {
        unsafe { FwpmEngineClose0(self.engine) };
    }
}
