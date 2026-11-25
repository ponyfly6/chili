//! Small Win32 helpers shared by the helper prototype and the spike suite.

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, LocalFree, HANDLE, HLOCAL, INVALID_HANDLE_VALUE};

/// NUL-terminated UTF-16.
pub fn wide(value: &str) -> Vec<u16> {
    OsStr::new(value).encode_wide().chain(std::iter::once(0)).collect()
}

pub fn wide_path(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

/// Read UTF-16 up to the first NUL.
pub fn from_wide(buffer: &[u16]) -> String {
    let end = buffer.iter().position(|&unit| unit == 0).unwrap_or(buffer.len());
    String::from_utf16_lossy(&buffer[..end])
}

/// # Safety
/// `ptr` must be NULL or point to a NUL-terminated UTF-16 string.
pub unsafe fn from_wide_ptr(ptr: *const u16) -> String {
    if ptr.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    while *ptr.add(len) != 0 {
        len += 1;
    }
    String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
}

pub fn last_error() -> u32 {
    unsafe { GetLastError() }
}

/// A Win32 error with the API that produced it.
#[derive(Clone, Debug)]
pub struct WinError {
    pub api: &'static str,
    pub code: u32,
    pub context: String,
}

impl WinError {
    pub fn last(api: &'static str) -> Self {
        Self { api, code: last_error(), context: String::new() }
    }

    pub fn code(api: &'static str, code: u32) -> Self {
        Self { api, code, context: String::new() }
    }

    pub fn with(mut self, context: impl Into<String>) -> Self {
        self.context = context.into();
        self
    }
}

impl std::fmt::Display for WinError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.context.is_empty() {
            write!(f, "{} failed: {}", self.api, self.code)
        } else {
            write!(f, "{} failed: {} ({})", self.api, self.code, self.context)
        }
    }
}

impl std::error::Error for WinError {}

pub type WinResult<T> = Result<T, WinError>;

/// Closes the handle on drop. NULL and INVALID_HANDLE_VALUE are never closed.
#[derive(Debug)]
pub struct Handle(HANDLE);

impl Handle {
    /// # Safety
    /// `raw` must be an owned handle (or NULL / INVALID_HANDLE_VALUE).
    pub unsafe fn from_raw(raw: HANDLE) -> Self {
        Self(raw)
    }

    pub fn raw(&self) -> HANDLE {
        self.0
    }

    pub fn is_valid(&self) -> bool {
        !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE
    }

    pub fn into_raw(self) -> HANDLE {
        let raw = self.0;
        std::mem::forget(self);
        raw
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        if self.is_valid() {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

// Kernel handles may be used from any thread.
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}

/// Owns memory returned by APIs that allocate with LocalAlloc.
pub struct LocalBox(pub *mut core::ffi::c_void);

impl Drop for LocalBox {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0 as HLOCAL);
            }
        }
    }
}
