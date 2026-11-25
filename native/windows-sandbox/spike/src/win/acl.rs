//! DACL edits on fixtures and SDDL helpers.

use std::path::Path;

use chili_windows_helper::win::{from_wide_ptr, wide, wide_path, LocalBox, WinError, WinResult};
use windows_sys::Win32::Foundation::ERROR_SUCCESS;
use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW,
    SetEntriesInAclW, SetNamedSecurityInfoW, ACCESS_MODE, DENY_ACCESS, EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE,
    SDDL_REVISION_1, SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    GetSecurityDescriptorLength, ACE_FLAGS, ACL, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION, NO_INHERITANCE, OBJECT_INHERIT_ACE,
    OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
};

use super::sid::Sid;

// File access masks (winnt.h).
pub const FILE_WRITE_DATA: u32 = 0x0002;
pub const FILE_APPEND_DATA: u32 = 0x0004;
pub const FILE_WRITE_EA: u32 = 0x0010;
pub const FILE_DELETE_CHILD: u32 = 0x0040;
pub const FILE_WRITE_ATTRIBUTES: u32 = 0x0100;
pub const DELETE: u32 = 0x0001_0000;
pub const WRITE_DAC: u32 = 0x0004_0000;
pub const WRITE_OWNER: u32 = 0x0008_0000;
pub const FILE_GENERIC_READ: u32 = 0x0012_0089;
pub const FILE_GENERIC_WRITE: u32 = 0x0012_0116;
pub const FILE_GENERIC_EXECUTE: u32 = 0x0012_00a0;

/// Codex's write-root grant: read, write, execute and DELETE on the object, but never FILE_DELETE_CHILD
/// (`Codex/windows-sandbox-rs/src/setup_provisioning.rs:100`; design §8.1 "不授予 DELETE_CHILD").
pub const WRITE_ROOT_MASK: u32 = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE;

/// What a protected object denies to the write capability (design §8.1 "文件级 deny").
pub const PROTECT_MASK: u32 = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES | DELETE | WRITE_DAC | WRITE_OWNER | FILE_DELETE_CHILD;

pub const INHERIT_ALL: ACE_FLAGS = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
pub const INHERIT_NONE: ACE_FLAGS = NO_INHERITANCE;

pub struct Ace<'a> {
    pub sid: &'a Sid,
    pub mask: u32,
    pub mode: AceMode,
    pub inheritance: ACE_FLAGS,
}

#[derive(Clone, Copy)]
pub enum AceMode {
    Grant,
    Deny,
}

impl AceMode {
    fn access_mode(self) -> ACCESS_MODE {
        match self {
            AceMode::Grant => GRANT_ACCESS,
            AceMode::Deny => DENY_ACCESS,
        }
    }
}

/// Merge explicit ACEs into the existing DACL of a file or directory (SetEntriesInAclW keeps canonical order).
/// Directories propagate inheritable ACEs to existing children, like a real grant would.
pub fn add_aces(path: &Path, aces: &[Ace<'_>]) -> WinResult<()> {
    let wide = wide_path(path);
    let mut dacl: *mut ACL = std::ptr::null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    let status = unsafe {
        GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut dacl,
            std::ptr::null_mut(),
            &mut descriptor,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(WinError::code("GetNamedSecurityInfoW", status).with(path.display().to_string()));
    }
    let _descriptor = LocalBox(descriptor);
    let entries: Vec<EXPLICIT_ACCESS_W> = aces
        .iter()
        .map(|ace| EXPLICIT_ACCESS_W {
            grfAccessPermissions: ace.mask,
            grfAccessMode: ace.mode.access_mode(),
            grfInheritance: ace.inheritance,
            Trustee: TRUSTEE_W {
                pMultipleTrustee: std::ptr::null_mut(),
                MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_UNKNOWN,
                ptstrName: ace.sid.psid() as *mut u16,
            },
        })
        .collect();
    let mut updated: *mut ACL = std::ptr::null_mut();
    let status = unsafe { SetEntriesInAclW(entries.len() as u32, entries.as_ptr(), dacl, &mut updated) };
    if status != ERROR_SUCCESS {
        return Err(WinError::code("SetEntriesInAclW", status).with(path.display().to_string()));
    }
    let _updated = LocalBox(updated as *mut core::ffi::c_void);
    let status = unsafe {
        SetNamedSecurityInfoW(wide.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), updated, std::ptr::null())
    };
    if status != ERROR_SUCCESS {
        return Err(WinError::code("SetNamedSecurityInfoW", status).with(path.display().to_string()));
    }
    Ok(())
}

/// Replace a path's DACL with a protected (non-inheriting) DACL from SDDL, e.g. `D:P(A;OICI;FA;;;SY)…`.
pub fn set_protected_dacl(path: &Path, sddl: &str) -> WinResult<()> {
    let descriptor = SecurityDescriptor::from_sddl(sddl)?;
    let mut present = 0;
    let mut defaulted = 0;
    let mut dacl: *mut ACL = std::ptr::null_mut();
    if unsafe { windows_sys::Win32::Security::GetSecurityDescriptorDacl(descriptor.ptr(), &mut present, &mut dacl, &mut defaulted) } == 0 {
        return Err(WinError::last("GetSecurityDescriptorDacl"));
    }
    let wide = wide_path(path);
    let status = unsafe {
        SetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            dacl,
            std::ptr::null(),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(WinError::code("SetNamedSecurityInfoW(protected)", status).with(path.display().to_string()));
    }
    Ok(())
}

/// SDDL of a path's owner + DACL, for evidence.
pub fn path_sddl(path: &Path) -> WinResult<String> {
    let wide = wide_path(path);
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    let info = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    let status = unsafe {
        GetNamedSecurityInfoW(wide.as_ptr(), SE_FILE_OBJECT, info, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), &mut descriptor)
    };
    if status != ERROR_SUCCESS {
        return Err(WinError::code("GetNamedSecurityInfoW", status).with(path.display().to_string()));
    }
    let _descriptor = LocalBox(descriptor);
    let mut text: *mut u16 = std::ptr::null_mut();
    if unsafe { ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, SDDL_REVISION_1, info, &mut text, std::ptr::null_mut()) } == 0 {
        return Err(WinError::last("ConvertSecurityDescriptorToStringSecurityDescriptorW"));
    }
    let _text = LocalBox(text as *mut core::ffi::c_void);
    Ok(unsafe { from_wide_ptr(text) })
}

/// A self-relative security descriptor built from SDDL.
pub struct SecurityDescriptor {
    owner: LocalBox,
    len: u32,
}

impl SecurityDescriptor {
    pub fn from_sddl(sddl: &str) -> WinResult<Self> {
        let text = wide(sddl);
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        let mut len = 0u32;
        if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(text.as_ptr(), SDDL_REVISION_1, &mut descriptor, &mut len) } == 0 {
            return Err(WinError::last("ConvertStringSecurityDescriptorToSecurityDescriptorW").with(sddl.to_string()));
        }
        if len == 0 {
            len = unsafe { GetSecurityDescriptorLength(descriptor) };
        }
        Ok(Self { owner: LocalBox(descriptor), len })
    }

    pub fn ptr(&self) -> PSECURITY_DESCRIPTOR {
        self.owner.0
    }

    pub fn len(&self) -> u32 {
        self.len
    }
}
