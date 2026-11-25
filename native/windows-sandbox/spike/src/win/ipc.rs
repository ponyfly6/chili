//! Named pipes, AF_UNIX (native Winsock), DPAPI and Credential Manager helpers.

use std::path::Path;

use chili_windows_helper::win::{wide, Handle, LocalBox, WinError, WinResult};
use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE};
use windows_sys::Win32::Networking::WinSock::{
    bind, closesocket, connect, listen, socket, WSAGetLastError, WSAStartup, AF_UNIX, INVALID_SOCKET, SOCKADDR, SOCKADDR_UN, SOCKET,
    SOCKET_ERROR, SOCK_STREAM, WSADATA,
};
use windows_sys::Win32::Security::Credentials::{CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_SESSION, CRED_TYPE_GENERIC};
use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, OPEN_EXISTING, PIPE_ACCESS_DUPLEX};
use windows_sys::Win32::System::Pipes::{CreateNamedPipeW, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT};

use super::acl::SecurityDescriptor;

pub fn pipe_path(name: &str) -> String {
    format!(r"\\.\pipe\{name}")
}

/// Create a named pipe server instance. `sddl = None` uses the default pipe security
/// (SYSTEM/Administrators/creator owner full, Everyone read — not the token default DACL).
pub fn create_pipe_server(name: &str, sddl: Option<&str>) -> WinResult<Handle> {
    let descriptor = sddl.map(SecurityDescriptor::from_sddl).transpose()?;
    let attributes = descriptor.as_ref().map(|sd| SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.ptr(),
        bInheritHandle: 0,
    });
    let path = wide(&pipe_path(name));
    let handle = unsafe {
        CreateNamedPipeW(
            path.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_WAIT,
            PIPE_UNLIMITED_INSTANCES,
            4096,
            4096,
            0,
            attributes.as_ref().map_or(std::ptr::null(), |sa| sa as *const SECURITY_ATTRIBUTES),
        )
    };
    let handle = unsafe { Handle::from_raw(handle) };
    if !handle.is_valid() {
        return Err(WinError::last("CreateNamedPipeW").with(name.to_string()));
    }
    Ok(handle)
}

/// Open the client end; `write` adds GENERIC_WRITE (what libuv and Rust std request).
pub fn open_pipe_client(name: &str, write: bool) -> WinResult<Handle> {
    let path = wide(&pipe_path(name));
    let access = if write { GENERIC_READ | GENERIC_WRITE } else { GENERIC_READ };
    let handle = unsafe { CreateFileW(path.as_ptr(), access, 0, std::ptr::null(), OPEN_EXISTING, 0, std::ptr::null_mut()) };
    let handle = unsafe { Handle::from_raw(handle) };
    if !handle.is_valid() {
        return Err(WinError::last("CreateFileW(pipe client)").with(name.to_string()));
    }
    Ok(handle)
}

fn winsock_start() -> WinResult<()> {
    let mut data: WSADATA = unsafe { std::mem::zeroed() };
    let status = unsafe { WSAStartup(0x0202, &mut data) };
    if status != 0 {
        return Err(WinError::code("WSAStartup", status as u32));
    }
    Ok(())
}

pub struct UnixSocket(SOCKET);

impl Drop for UnixSocket {
    fn drop(&mut self) {
        unsafe { closesocket(self.0) };
    }
}

fn unix_address(path: &Path) -> WinResult<SOCKADDR_UN> {
    let text = path.display().to_string();
    let bytes = text.as_bytes();
    let mut address: SOCKADDR_UN = unsafe { std::mem::zeroed() };
    if bytes.len() >= address.sun_path.len() {
        return Err(WinError::code("AF_UNIX path too long", 206).with(text));
    }
    address.sun_family = AF_UNIX;
    for (slot, byte) in address.sun_path.iter_mut().zip(bytes) {
        *slot = *byte as i8;
    }
    Ok(address)
}

fn unix_socket() -> WinResult<UnixSocket> {
    winsock_start()?;
    let raw = unsafe { socket(AF_UNIX as i32, SOCK_STREAM, 0) };
    if raw == INVALID_SOCKET {
        return Err(WinError::code("socket(AF_UNIX)", unsafe { WSAGetLastError() } as u32));
    }
    Ok(UnixSocket(raw))
}

/// Bind + listen an AF_UNIX socket at `path` (the socket file is created by bind).
pub fn unix_listen(path: &Path) -> WinResult<UnixSocket> {
    let socket = unix_socket()?;
    let address = unix_address(path)?;
    if unsafe { bind(socket.0, &address as *const SOCKADDR_UN as *const SOCKADDR, std::mem::size_of::<SOCKADDR_UN>() as i32) } == SOCKET_ERROR {
        return Err(WinError::code("bind(AF_UNIX)", unsafe { WSAGetLastError() } as u32).with(path.display().to_string()));
    }
    if unsafe { listen(socket.0, 8) } == SOCKET_ERROR {
        return Err(WinError::code("listen(AF_UNIX)", unsafe { WSAGetLastError() } as u32));
    }
    Ok(socket)
}

pub fn unix_connect(path: &Path) -> WinResult<UnixSocket> {
    let socket = unix_socket()?;
    let address = unix_address(path)?;
    if unsafe { connect(socket.0, &address as *const SOCKADDR_UN as *const SOCKADDR, std::mem::size_of::<SOCKADDR_UN>() as i32) } == SOCKET_ERROR {
        return Err(WinError::code("connect(AF_UNIX)", unsafe { WSAGetLastError() } as u32).with(path.display().to_string()));
    }
    Ok(socket)
}

pub fn dpapi_protect(plain: &[u8]) -> WinResult<Vec<u8>> {
    let input = CRYPT_INTEGER_BLOB { cbData: plain.len() as u32, pbData: plain.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    if unsafe { CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut output) } == 0 {
        return Err(WinError::last("CryptProtectData"));
    }
    let _owner = LocalBox(output.pbData as *mut core::ffi::c_void);
    Ok(unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec())
}

pub fn dpapi_unprotect(blob: &[u8]) -> WinResult<Vec<u8>> {
    let input = CRYPT_INTEGER_BLOB { cbData: blob.len() as u32, pbData: blob.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    if unsafe { CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut output) } == 0 {
        return Err(WinError::last("CryptUnprotectData"));
    }
    let _owner = LocalBox(output.pbData as *mut core::ffi::c_void);
    Ok(unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec())
}

/// Session-persisted generic credential with fake data; removed by `cred_delete`.
pub fn cred_write(target: &str, secret: &[u8]) -> WinResult<()> {
    let mut target_wide = wide(target);
    let mut user = wide("chili-spike");
    let mut credential: CREDENTIALW = unsafe { std::mem::zeroed() };
    credential.Type = CRED_TYPE_GENERIC;
    credential.TargetName = target_wide.as_mut_ptr();
    credential.UserName = user.as_mut_ptr();
    credential.CredentialBlobSize = secret.len() as u32;
    credential.CredentialBlob = secret.as_ptr() as *mut u8;
    credential.Persist = CRED_PERSIST_SESSION;
    if unsafe { CredWriteW(&credential, 0) } == 0 {
        return Err(WinError::last("CredWriteW"));
    }
    Ok(())
}

/// Returns the secret's length only; callers must never print the secret.
pub fn cred_read_len(target: &str) -> WinResult<u32> {
    let target_wide = wide(target);
    let mut credential: *mut CREDENTIALW = std::ptr::null_mut();
    if unsafe { CredReadW(target_wide.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) } == 0 {
        return Err(WinError::last("CredReadW"));
    }
    let len = unsafe { (*credential).CredentialBlobSize };
    unsafe { CredFree(credential as *const core::ffi::c_void) };
    Ok(len)
}

pub fn cred_delete(target: &str) {
    let target_wide = wide(target);
    unsafe { CredDeleteW(target_wide.as_ptr(), CRED_TYPE_GENERIC, 0) };
}
