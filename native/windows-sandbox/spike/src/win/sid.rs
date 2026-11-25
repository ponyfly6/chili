//! Owned SIDs.

use std::hash::{BuildHasher, Hasher};

use chili_windows_helper::win::{from_wide_ptr, wide, LocalBox, WinError, WinResult};
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSidToSidW};
use windows_sys::Win32::Security::{CreateWellKnownSid, GetLengthSid, IsValidSid, PSID, WELL_KNOWN_SID_TYPE};

#[derive(Clone, PartialEq, Eq)]
pub struct Sid(Vec<u8>);

impl Sid {
    /// # Safety
    /// `psid` must point to a valid SID.
    pub unsafe fn copy_from(psid: PSID) -> WinResult<Self> {
        if psid.is_null() || IsValidSid(psid) == 0 {
            return Err(WinError::code("IsValidSid", 1337));
        }
        let len = GetLengthSid(psid) as usize;
        Ok(Self(std::slice::from_raw_parts(psid as *const u8, len).to_vec()))
    }

    pub fn parse(text: &str) -> WinResult<Self> {
        let mut psid: PSID = std::ptr::null_mut();
        let wide_text = wide(text);
        if unsafe { ConvertStringSidToSidW(wide_text.as_ptr(), &mut psid) } == 0 {
            return Err(WinError::last("ConvertStringSidToSidW").with(text.to_string()));
        }
        let _owner = LocalBox(psid);
        unsafe { Self::copy_from(psid) }
    }

    pub fn well_known(kind: WELL_KNOWN_SID_TYPE) -> WinResult<Self> {
        let mut size = 68u32;
        let mut buffer = vec![0u8; size as usize];
        if unsafe { CreateWellKnownSid(kind, std::ptr::null_mut(), buffer.as_mut_ptr() as PSID, &mut size) } == 0 {
            return Err(WinError::last("CreateWellKnownSid"));
        }
        buffer.truncate(size as usize);
        Ok(Self(buffer))
    }

    /// A random SID in the `S-1-5-21-a-b-c-d` shape Codex uses for capability SIDs.
    pub fn random_capability() -> Self {
        let parts: Vec<String> = (0..4).map(|_| (random_u64() as u32).to_string()).collect();
        Self::parse(&format!("S-1-5-21-{}", parts.join("-"))).expect("well-formed random SID")
    }

    pub fn psid(&self) -> PSID {
        self.0.as_ptr() as PSID
    }

    pub fn text(&self) -> String {
        let mut out: *mut u16 = std::ptr::null_mut();
        if unsafe { ConvertSidToStringSidW(self.psid(), &mut out) } == 0 {
            return "<invalid SID>".into();
        }
        let _owner = LocalBox(out as *mut core::ffi::c_void);
        unsafe { from_wide_ptr(out) }
    }
}

impl std::fmt::Debug for Sid {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.text())
    }
}

/// Process-local randomness without extra crates; uniqueness, not secrecy, is what fixtures need.
pub fn random_u64() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    hasher.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    hasher.write_u32(std::process::id());
    hasher.finish()
}

pub fn random_hex(len: usize) -> String {
    let mut out = String::new();
    while out.len() < len {
        out.push_str(&format!("{:016x}", random_u64()));
    }
    out.truncate(len);
    out
}
