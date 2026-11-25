//! Token inspection and restricted-token construction (option A, design §8.4).

use chili_windows_helper::win::{Handle, LocalBox, WinError, WinResult};
use windows_sys::Win32::Foundation::{ERROR_SUCCESS, HANDLE, LUID};
use windows_sys::Win32::Security::Authorization::{SetEntriesInAclW, EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W};
use windows_sys::Win32::Security::{
    AdjustTokenPrivileges, CreateRestrictedToken, GetTokenInformation, LookupPrivilegeValueW, SetTokenInformation,
    ACL, DISABLE_MAX_PRIVILEGE, LUA_TOKEN, SID_AND_ATTRIBUTES, TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_PRIVILEGES,
    TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY, TOKEN_DEFAULT_DACL, TOKEN_DUPLICATE, TOKEN_ELEVATION, TOKEN_GROUPS,
    TOKEN_INFORMATION_CLASS, TOKEN_MANDATORY_LABEL, TOKEN_OWNER, TOKEN_PRIVILEGES, TOKEN_QUERY, TOKEN_USER,
    TokenDefaultDacl, TokenElevation, TokenGroups, TokenIntegrityLevel, TokenOwner, TokenUser, WRITE_RESTRICTED,
};
use windows_sys::Win32::System::SystemServices::{SE_GROUP_ENABLED, SE_GROUP_INTEGRITY, SE_GROUP_LOGON_ID, SE_GROUP_USE_FOR_DENY_ONLY};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use super::sid::Sid;
use chili_windows_helper::win::wide;

pub const GROUP_ENABLED: u32 = SE_GROUP_ENABLED as u32;
pub const GROUP_DENY_ONLY: u32 = SE_GROUP_USE_FOR_DENY_ONLY as u32;
pub const GROUP_LOGON_ID: u32 = SE_GROUP_LOGON_ID as u32;
const GENERIC_ALL: u32 = 0x1000_0000;
const SE_PRIVILEGE_ENABLED: u32 = 0x2;

pub fn current_token() -> WinResult<Handle> {
    let access = TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID | TOKEN_ADJUST_PRIVILEGES;
    let mut token: HANDLE = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut token) } == 0 {
        return Err(WinError::last("OpenProcessToken"));
    }
    Ok(unsafe { Handle::from_raw(token) })
}

fn token_info(token: HANDLE, class: TOKEN_INFORMATION_CLASS, api: &'static str) -> WinResult<Vec<usize>> {
    let mut needed = 0u32;
    unsafe { GetTokenInformation(token, class, std::ptr::null_mut(), 0, &mut needed) };
    if needed == 0 {
        return Err(WinError::last(api));
    }
    // usize storage keeps the buffer pointer-aligned for the SID_AND_ATTRIBUTES arrays inside.
    let mut buffer = vec![0usize; (needed as usize).div_ceil(std::mem::size_of::<usize>())];
    if unsafe { GetTokenInformation(token, class, buffer.as_mut_ptr() as *mut core::ffi::c_void, needed, &mut needed) } == 0 {
        return Err(WinError::last(api));
    }
    Ok(buffer)
}

#[derive(Clone, Debug)]
pub struct Group {
    pub sid: Sid,
    pub attributes: u32,
}

impl Group {
    pub fn enabled(&self) -> bool {
        self.attributes & GROUP_ENABLED != 0
    }
    pub fn deny_only(&self) -> bool {
        self.attributes & GROUP_DENY_ONLY != 0
    }
    pub fn logon(&self) -> bool {
        self.attributes & GROUP_LOGON_ID == GROUP_LOGON_ID
    }
    pub fn integrity(&self) -> bool {
        self.attributes & SE_GROUP_INTEGRITY as u32 != 0
    }
}

pub fn groups(token: HANDLE) -> WinResult<Vec<Group>> {
    let buffer = token_info(token, TokenGroups, "GetTokenInformation(TokenGroups)")?;
    let header = unsafe { &*(buffer.as_ptr() as *const TOKEN_GROUPS) };
    let entries = unsafe { std::slice::from_raw_parts(header.Groups.as_ptr(), header.GroupCount as usize) };
    entries
        .iter()
        .map(|entry| Ok(Group { sid: unsafe { Sid::copy_from(entry.Sid)? }, attributes: entry.Attributes }))
        .collect()
}

pub fn user(token: HANDLE) -> WinResult<Sid> {
    let buffer = token_info(token, TokenUser, "GetTokenInformation(TokenUser)")?;
    let info = unsafe { &*(buffer.as_ptr() as *const TOKEN_USER) };
    unsafe { Sid::copy_from(info.User.Sid) }
}

pub fn logon_sid(token: HANDLE) -> WinResult<Sid> {
    groups(token)?
        .into_iter()
        .find(Group::logon)
        .map(|group| group.sid)
        .ok_or_else(|| WinError::code("logon SID lookup", 1168))
}

pub fn elevated(token: HANDLE) -> WinResult<bool> {
    let buffer = token_info(token, TokenElevation, "GetTokenInformation(TokenElevation)")?;
    let info = unsafe { &*(buffer.as_ptr() as *const TOKEN_ELEVATION) };
    Ok(info.TokenIsElevated != 0)
}

pub fn integrity_rid(token: HANDLE) -> WinResult<u32> {
    let buffer = token_info(token, TokenIntegrityLevel, "GetTokenInformation(TokenIntegrityLevel)")?;
    let label = unsafe { &*(buffer.as_ptr() as *const TOKEN_MANDATORY_LABEL) };
    let sid = unsafe { Sid::copy_from(label.Label.Sid)? };
    let text = sid.text();
    Ok(text.rsplit('-').next().and_then(|rid| rid.parse().ok()).unwrap_or(0))
}

/// How the sandbox token differs from the user's token.
#[derive(Clone, Debug, Default)]
pub struct RestrictSpec {
    pub write_restricted: bool,
    /// DISABLE_MAX_PRIVILEGE | LUA_TOKEN, as Codex does.
    pub lua: bool,
    /// Groups made deny-only (SidsToDisable).
    pub disable: Vec<Sid>,
    /// Restricting SIDs (for WRITE_RESTRICTED: only consulted for write-class access).
    pub restricting: Vec<Sid>,
    /// Replace the default DACL with `logon SID: GENERIC_ALL, OWNER RIGHTS: READ_CONTROL` (Codex).
    pub default_dacl_logon_only: bool,
    /// Try to make this SID the token owner (A3: named pipe default SD "creator owner").
    pub owner: Option<Sid>,
}

pub fn create_restricted(base: HANDLE, spec: &RestrictSpec) -> WinResult<Handle> {
    let mut flags = 0;
    if spec.write_restricted {
        flags |= WRITE_RESTRICTED;
    }
    if spec.lua {
        flags |= DISABLE_MAX_PRIVILEGE | LUA_TOKEN;
    }
    let disable: Vec<SID_AND_ATTRIBUTES> = spec.disable.iter().map(|sid| SID_AND_ATTRIBUTES { Sid: sid.psid(), Attributes: 0 }).collect();
    let restricting: Vec<SID_AND_ATTRIBUTES> =
        spec.restricting.iter().map(|sid| SID_AND_ATTRIBUTES { Sid: sid.psid(), Attributes: 0 }).collect();
    let mut token: HANDLE = std::ptr::null_mut();
    let ok = unsafe {
        CreateRestrictedToken(
            base,
            flags,
            disable.len() as u32,
            if disable.is_empty() { std::ptr::null() } else { disable.as_ptr() },
            0,
            std::ptr::null(),
            restricting.len() as u32,
            if restricting.is_empty() { std::ptr::null() } else { restricting.as_ptr() },
            &mut token,
        )
    };
    if ok == 0 {
        return Err(WinError::last("CreateRestrictedToken"));
    }
    let token = unsafe { Handle::from_raw(token) };
    if spec.default_dacl_logon_only {
        set_default_dacl_logon_only(token.raw(), &logon_sid(base)?)?;
    }
    if let Some(owner) = &spec.owner {
        let info = TOKEN_OWNER { Owner: owner.psid() };
        if unsafe {
            SetTokenInformation(token.raw(), TokenOwner, &info as *const _ as *const core::ffi::c_void, std::mem::size_of::<TOKEN_OWNER>() as u32)
        } == 0
        {
            return Err(WinError::last("SetTokenInformation(TokenOwner)").with(owner.text()));
        }
    }
    // Restricted tokens lose SeChangeNotifyPrivilege's enabled bit under LUA; traversal needs it.
    let _ = enable_privilege(token.raw(), "SeChangeNotifyPrivilege");
    Ok(token)
}

fn set_default_dacl_logon_only(token: HANDLE, logon: &Sid) -> WinResult<()> {
    let owner_rights = Sid::parse("S-1-3-4")?;
    let entries = [(logon, GENERIC_ALL), (&owner_rights, 0x0002_0000 /* READ_CONTROL */)].map(|(sid, access)| EXPLICIT_ACCESS_W {
        grfAccessPermissions: access,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: 0,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid.psid() as *mut u16,
        },
    });
    let mut acl: *mut ACL = std::ptr::null_mut();
    let status = unsafe { SetEntriesInAclW(entries.len() as u32, entries.as_ptr(), std::ptr::null(), &mut acl) };
    if status != ERROR_SUCCESS {
        return Err(WinError::code("SetEntriesInAclW(default DACL)", status));
    }
    let _owner = LocalBox(acl as *mut core::ffi::c_void);
    let info = TOKEN_DEFAULT_DACL { DefaultDacl: acl };
    if unsafe {
        SetTokenInformation(token, TokenDefaultDacl, &info as *const _ as *const core::ffi::c_void, std::mem::size_of::<TOKEN_DEFAULT_DACL>() as u32)
    } == 0
    {
        return Err(WinError::last("SetTokenInformation(TokenDefaultDacl)"));
    }
    Ok(())
}

pub fn enable_privilege(token: HANDLE, name: &str) -> WinResult<()> {
    let mut luid = LUID { LowPart: 0, HighPart: 0 };
    let wide_name = wide(name);
    if unsafe { LookupPrivilegeValueW(std::ptr::null(), wide_name.as_ptr(), &mut luid) } == 0 {
        return Err(WinError::last("LookupPrivilegeValueW"));
    }
    let mut privileges: TOKEN_PRIVILEGES = unsafe { std::mem::zeroed() };
    privileges.PrivilegeCount = 1;
    privileges.Privileges[0].Luid = luid;
    privileges.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
    if unsafe { AdjustTokenPrivileges(token, 0, &privileges, 0, std::ptr::null_mut(), std::ptr::null_mut()) } == 0 {
        return Err(WinError::last("AdjustTokenPrivileges"));
    }
    let error = chili_windows_helper::win::last_error();
    if error != 0 {
        return Err(WinError::code("AdjustTokenPrivileges", error));
    }
    Ok(())
}

/// Option A's sandbox token as Codex builds it (`Codex/windows-sandbox-rs/src/token.rs:468-500`):
/// WRITE_RESTRICTED | LUA | DISABLE_MAX_PRIVILEGE, restricting SIDs = capabilities…, logon, Everyone.
pub fn option_a_spec(capabilities: &[Sid], logon: &Sid, everyone: &Sid) -> RestrictSpec {
    let mut restricting: Vec<Sid> = capabilities.to_vec();
    restricting.push(logon.clone());
    restricting.push(everyone.clone());
    RestrictSpec {
        write_restricted: true,
        lua: true,
        restricting,
        default_dacl_logon_only: true,
        ..RestrictSpec::default()
    }
}
