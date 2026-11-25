//! A private desktop for restricted children.
//!
//! Restricted tokens often cannot open the inherited desktop and die in DLL
//! initialization (0xC0000142). Codex creates a private desktop granting the
//! logon SID full access (`Codex/windows-sandbox-rs/src/desktop.rs`); the spike
//! does the same so failures are about the boundary under test, not the desktop.

use chili_windows_helper::win::{from_wide, wide, LocalBox, WinError, WinResult};
use windows_sys::Win32::Foundation::{ERROR_SUCCESS, HANDLE};
use windows_sys::Win32::Security::Authorization::{
    SetEntriesInAclW, SetSecurityInfo, EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, SE_WINDOW_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN,
    TRUSTEE_W,
};
use windows_sys::Win32::Security::{ACL, DACL_SECURITY_INFORMATION};
use windows_sys::Win32::System::StationsAndDesktops::{CloseDesktop, CreateDesktopW, GetProcessWindowStation, GetUserObjectInformationW, HDESK, UOI_NAME};

use super::sid::{random_hex, Sid};

const DESKTOP_ALL_ACCESS: u32 = 0x000F_01FF;

pub struct PrivateDesktop {
    handle: HDESK,
    /// `WindowStation\Desktop`, as STARTUPINFOW.lpDesktop expects.
    pub startup_name: String,
}

impl PrivateDesktop {
    pub fn create(grantee: &Sid) -> WinResult<Self> {
        let station = window_station_name()?;
        let name = format!("ChiliSpike-{}", random_hex(16));
        let wide_name = wide(&name);
        let handle = unsafe { CreateDesktopW(wide_name.as_ptr(), std::ptr::null(), std::ptr::null(), 0, DESKTOP_ALL_ACCESS, std::ptr::null()) };
        if handle.is_null() {
            return Err(WinError::last("CreateDesktopW"));
        }
        let desktop = Self { handle, startup_name: format!(r"{station}\{name}") };
        let entry = EXPLICIT_ACCESS_W {
            grfAccessPermissions: DESKTOP_ALL_ACCESS,
            grfAccessMode: GRANT_ACCESS,
            grfInheritance: 0,
            Trustee: TRUSTEE_W {
                pMultipleTrustee: std::ptr::null_mut(),
                MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_UNKNOWN,
                ptstrName: grantee.psid() as *mut u16,
            },
        };
        let mut acl: *mut ACL = std::ptr::null_mut();
        let status = unsafe { SetEntriesInAclW(1, &entry, std::ptr::null(), &mut acl) };
        if status != ERROR_SUCCESS {
            return Err(WinError::code("SetEntriesInAclW(desktop)", status));
        }
        let _acl = LocalBox(acl as *mut core::ffi::c_void);
        let status = unsafe {
            SetSecurityInfo(desktop.handle as HANDLE, SE_WINDOW_OBJECT, DACL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), acl, std::ptr::null())
        };
        if status != ERROR_SUCCESS {
            return Err(WinError::code("SetSecurityInfo(desktop)", status));
        }
        Ok(desktop)
    }
}

impl Drop for PrivateDesktop {
    fn drop(&mut self) {
        unsafe {
            CloseDesktop(self.handle);
        }
    }
}

pub fn window_station_name() -> WinResult<String> {
    let station = unsafe { GetProcessWindowStation() };
    if station.is_null() {
        return Err(WinError::last("GetProcessWindowStation"));
    }
    let mut buffer = vec![0u16; 256];
    let mut needed = 0u32;
    if unsafe {
        GetUserObjectInformationW(station as HANDLE, UOI_NAME, buffer.as_mut_ptr() as *mut core::ffi::c_void, (buffer.len() * 2) as u32, &mut needed)
    } == 0
    {
        return Err(WinError::last("GetUserObjectInformationW(UOI_NAME)"));
    }
    Ok(from_wide(&buffer))
}
